// 规则引擎：素材 → 工作块聚类 → 分类/挡位 → 草稿行
// 规则来源：规则卡.md（用户拍板，变更需同步该文档）
//  - 判定顺序：整车项目 → 技术工时 → 业务工时兜底
//  - agent/工具配置类工作不计入工时
//  - 0.5h 最小挡位，一天 8h，不足并入最大工作块
//  - 任务名称匹配不到时沿用前一天（默认「品牌及研发协同工作」），不新建

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { row } from './bpm-write.mjs';

const RULES_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'references', '规则卡.md');

/** 默认规则（规则卡.md 缺失或解析失败时兜底，勿在代码里私自改口径） */
export const DEFAULT_RULES = {
  categories: [
    { id: 'zcxm', cn: '整车项目', keywords: ['实车', '整车', '车型交付', '样车'] },
    { id: 'jsxm', cn: '技术工时', keywords: ['技术支持', '依托项目', '项目总结'] },
    { id: 'ywxm', cn: '业务工时', keywords: [] }, // 兜底类，无关键词即命中
  ],
  taskType: '中心运营',
  defaultTaskName: '品牌及研发协同工作',
  // 不计入工时的素材模式（agent/工具配置类）
  excludedPatterns: [
    /AGENTS/i, /技能安装|装这个|安装.*技能|skill/i, /工作区迁移|工作区搬运|会话搬运|会话迁移|会话数据排查/i,
    /DSH ?工具配置|DSH ?配置|DSH设置|dsh-config|配置大扫除|对账合并|清单快照|用户级|配置文件优化/i,
    /AI ?工具配置|AI ?办公工具|AI ?工具环境/i, /插件市场|插件安装|plugin/i,
    /会话列表|重启后|故障报告|备份可以回退|rewind-snapshot|session-trash/i,
    /GitHub 上传|提交到 ?GitHub|dsh-config 备份/i, /跨工作区记忆|记忆插件配置|记忆整理/i,
    /humanizer|grilling|find-skills|copilot|OpenClaw/i, /定时任务落地|cron/i, /打包.*技能|lark-overtime/i,
    /登录自检|DPoP|keysigner|whoi?ami/i, /工具配置与调试/i,
    /会话如何删除|DSH ?会话 ?session-|工作区 ?(和|与|改名|重命名)|文件夹改名|工作区改名为|会话存储|不在 Roaming/i,
    // 2026-12-10 补充：按意图排除（用户确认）——凡指向本机自动化/工具建设的，不管用什么业务词包装都算工具调试
    /先试下|试下给我|实测这条路|拿准命令格式|urgent_app|加急消息|消息加急/i,
    /技能版本跟进|技能升级|版本跟进.*技能|升级验证/i,
    /办公工具额度|飞书消息能力核查|额度.*核查|消息能力核查/i,
    /lark-im|lark-cli|scope im:|API（|messages\.urgent/i,
    // 2026-12-10 v1.1.0：个人生活/行政自助类不计工时（规则卡 v3.2）
    /班车|通勤路线|理发|剪发|工牌|挂绳|订餐|外卖|点餐|取快递|洗牙|体检预约/i,
  ],
  hoursPerDay: 8,
  slotHours: 0.5,
};

/** 简易读取 规则卡.md 中的规则要点（文档为主，代码内 DEFAULT_RULES 兜底） */
export function loadRules() {
  try {
    const md = fs.readFileSync(RULES_PATH, 'utf8');
    const rules = { ...DEFAULT_RULES };
    // 任务类型
    const tt = md.match(/任务类型[^\n]*?「([^」]+)」/);
    if (tt) rules.taskType = tt[1];
    // 默认任务名称
    const tn = md.match(/任务名称[^\n]*?「([^」]+)」/);
    if (tn) rules.defaultTaskName = tn[1];
    return rules;
  } catch {
    return { ...DEFAULT_RULES };
  }
}

/** 判断一条素材是否为 agent/工具配置类（不计工时） */
export function isExcluded(text, rules = DEFAULT_RULES) {
  return rules.excludedPatterns.some(p => p.test(text));
}

/**
 * 素材按日期聚合成工作块
 * @param {Array<{date,source,text}>} materials
 * @returns {Object<date, Array<{theme, sources, items}>>} 每天的工作块列表
 */
export function groupByDate(materials, rules = DEFAULT_RULES) {
  const byDate = {};
  for (const m of materials) {
    if (isExcluded(m.text, rules)) continue;
    (byDate[m.date] ||= []).push(m);
  }
  const blocksByDate = {};
  for (const [date, items] of Object.entries(byDate)) {
    const blocks = [];
    const events = items.filter(i => i.text.startsWith('[日程'));
    const convs = items.filter(i => !i.text.startsWith('[日程'));
    for (const ev of events) {
      const theme = cleanText(ev.text.replace(/^\[[^\]]+\]\s*/, '')).slice(0, 40);
      blocks.push({ theme, sources: ['feishu'], items: [theme], isEvent: true, hours: estimateEventHours(theme) });
    }
    if (convs.length) {
      // 主题聚类：抽每条素材的核心词（名词优先），词相交的并到同一块
      const groups = clusterByTheme(convs);
      for (const g of groups) {
        const theme = summarizeTheme(g.map(c => c.text));
        const items = g.map(c => c.text).map(cleanText).filter(Boolean);
        if (!items.length) continue; // 整块全是噪音 → 丢弃
        blocks.push({ theme, sources: [...new Set(g.map(c => c.source))], items });
      }
    }
    blocksByDate[date] = blocks;
  }
  return blocksByDate;
}

/** 清洗素材文本：去前缀标记、去系统噪音行 */
const NOISE_PATTERNS = [
  /^\d+ 个文件变更.*$/gm, /^\+\d+ ?−?\d*$/gm, /^-\d+$/gm,
  /http\S+/g, /^https?:.*$/gm,
  /^\(无用户输入\)$/gm, /^\[?图片\]?$/gm,
  /找到了关键目录|工作区会话没有回来|工作区为空|会话为空|这是 DeepSeek 的 DSH 桌面端|OpenClaw 刚完成授权|session-trash|rewind-snapshot/g,
];
function cleanText(t) {
  let s = t.replace(/^\[[^\]]+\]\s*/, '');
  for (const p of NOISE_PATTERNS) s = s.replace(p, '');
  // 去掉 markdown 加粗/列表符号，截到 40 字内一句话
  s = s.replace(/[*#`>\-]{1,}/g, ' ').replace(/\s{2,}/g, ' ').replace(/[；;、]+$/g, '').trim();
  if (!s) return '';
  if (/^(你说得对|我先|你再|你看看|我把|我把话说满|说明文档|可查到的|首轮检索|你这个|参考本机|重新梳理)/.test(s)) {
    // 对话式口吻 → 转中性短语：取宾语核心，简单截断
    s = s.replace(/^(你说得对，?|我先|你再|你看看|你这个|我把话说满[。.]?|说明文档读到了——?|可查到的内部资料里|首轮检索只确认了)/, '');
  }
  return s.length > 40 ? s.slice(0, 38) + '…' : s;
}

/** 从一组素材文本里抽主题词（高频名词短语），生成一句可读主题 */
function summarizeTheme(texts) {
  const STOP = /这个|那个|我们|你们|他们|可以|需要|一下|然后|但是|因为|所以|如果|还是|已经|没有|什么|怎么|就是|的话|问题|内容|文件|工作|继续|返回|检查|确认|看看|收到|谢谢|好的|帮我|给我|一个|两个|上次|最后|刚完成|正在/i;
  // 汉语词频：bigram + 现成术语短语优先
  const terms = [];
  for (const t of texts) {
    const s = t.length > 60 ? t.slice(0, 60) : t;
    // 优先抽括号/书名号内的专有名词
    for (const m of s.matchAll(/[《【「]([^》】」]{2,20})[》】」]/g)) terms.push(m[1]);
    for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_-]{2,}/g)) terms.push(m[0]);
  }
  const freq = {};
  for (const t of terms) {
    const key = t.toLowerCase();
    if (key.length >= 2 && !STOP.test(key)) freq[key] = (freq[key] || 0) + 1;
  }
  const top = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 2).map(e => e[0]);
  if (top.length) return top.join('、');
  // 无术语命中 → 用首条素材前 20 字做主题，仍空则给通用占位
  const head = (texts.find(t => t && t.trim()) || '').slice(0, 20).trim();
  return head || '日常工作沟通';
}

/** 简易主题聚类：以「术语词集合」相似度贪心合并 */
function clusterByTheme(items) {
  const groups = [];
  for (const it of items) {
    const words = new Set(
      [...it.text.matchAll(/[A-Za-z][A-Za-z0-9_-]{2,}|[《【「]([^》】」]{2,20})[》】」]/g)]
        .map(m => (m[1] || m[0]).toLowerCase())
    );
    let merged = false;
    for (const g of groups) {
      const gwords = g.words;
      const overlap = [...words].filter(w => gwords.has(w)).length;
      if (words.size && overlap >= 1 || overlap >= 2) { g.items.push(it); for (const w of words) gwords.add(w); merged = true; break; }
    }
    if (!merged) groups.push({ items: [it], words });
  }
  return groups.map(g => g.items);
}

/**
 * 工作块 → 草稿行（v2 规则：拆分颗粒度到「工时大类 + 任务类型」级，不再往下细分）
 * 同一天、同一大类、同一任务类型 → 合并成一条 8h；出现不同大类才拆多条（合计仍 8h）
 * @returns {Array<{date, rows: Array<row>}>} 与 bpm-write.saveDraft 对接的形状
 */
export function buildDraft(blocksByDate, rules = DEFAULT_RULES) {
  const dates = Object.keys(blocksByDate).sort();
  const result = [];
  for (const date of dates) {
    const blocks = blocksByDate[date];
    if (!blocks.length) continue;
    // 按「大类 + 任务类型」分组；每条描述合并该组全部工作块素材
    const groups = new Map(); // key: cat|taskType → { cat, taskType, items }
    for (const b of blocks) {
      const cat = classify(b.theme, rules);
      const key = `${cat}|${rules.taskType}`;
      if (!groups.has(key)) groups.set(key, { cat, taskType: rules.taskType, items: [] });
      groups.get(key).items.push(...b.items);
    }
    const entries = [...groups.values()];
    const rows = entries.map((g, i) => row({
      category: g.cat,
      taskType: g.taskType,
      taskName: rules.defaultTaskName,
      // 只有一个组 → 整天 8h；多组 → 主组 8h 其余占位 0.5（后续由 LLM/人工再分），最后统一凑 8
      normalHour: i === 0 ? rules.hoursPerDay : rules.slotHours,
      taskDescription: g.items.slice(0, 3).join('；').slice(0, 100),
    }));
    // 凑满 8h：多组时从第一组扣掉其他组占用的时长
    if (rows.length > 1) {
      const rest = rows.slice(1).reduce((a, r) => a + parseFloat(r.normalHour), 0);
      rows[0].normalHour = String(round05(rules.hoursPerDay - rest));
    }
    result.push({ date, rows: rows.map(r => ({ ...r, normalHour: String(r.normalHour) })) });
  }
  return result;
}

/** 分类判定：整车 → 技术 → 业务兜底 */
export function classify(theme, rules = DEFAULT_RULES) {
  for (const c of rules.categories) {
    if (c.keywords.length && c.keywords.some(k => theme.includes(k))) return c.id;
  }
  return 'ywxm';
}

/** 事件时长估算（从主题里抠「Xh」标记，缺省 1h，0.5 对齐） */
function estimateEventHours(theme) {
  const m = theme.match(/(\d+(?:\.\d+)?)\s*h/i);
  return m ? round05(Math.min(Number(m[1]), 8)) : 1;
}

function round05(x) {
  return Math.round(x * 2) / 2;
}
