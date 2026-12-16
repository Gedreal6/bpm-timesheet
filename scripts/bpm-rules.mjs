// 规则引擎：素材 → 工作块聚类 → 分类/挡位 → 草稿行
// 规则来源：规则卡.md（用户拍板，变更需同步该文档）
//  - 判定顺序：整车项目 → 技术工时 → 业务工时兜底
//  - agent/工具配置类工作不计入工时
//  - 0.5h 最小挡位，一天 8h，不足并入最大工作块
//  - 任务名称匹配不到时沿用前一天（默认「品牌及研发协同工作」），不新建
//  - v4（2026-12-16）：每条记录标准工时 ≤4h（超出拆行）；请假日不生成草稿；加班工时 = 补提时长 +30min 后 0.5h 向上取整
//  - v5（2026-12-16）：会议内容统一归 业务工时/部门运营管理/会议管理（最高优先，单独成行）
//  - v6（2026-12-16）：会议再分两类——明显项目相关（含项目代号如 B31/R90/BX1）→ 整车项目/项目代号/项目会议管理/任务名称待定；其余→部门会议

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
  // v4（2026-12-16）：每日每条记录标准工时上限，超出则拆行（规则卡第二节）
  maxHoursPerRow: 4,
  // v4：工时表加班工时口径——从 18:00 起算（比自动补提 18:30 早 30 分钟）：识别到加班则 +30 分钟，再按 0.5h 挡位向上取整（规则卡第四节）
  overtime: { addMinutes: 30, slotMinutes: 30 },
  // v4：请假类日程关键词（规则卡第八节），命中则当天不填工时
  leavePatterns: [/请假|休假|年假|病假|事假|调休|婚假|产假|陪产假|哺乳假|丧假|护理假|工伤假|带薪假/],
  // v5（2026-12-16）：会议内容统一归 业务工时 / 部门运营管理 / 会议管理（规则卡第一节第 0 位，最高优先）
  meeting: { category: 'ywxm', taskType: '部门运营管理', taskName: '会议管理' },
  // v6（2026-12-16）：明显项目相关的会议（含项目代号）→ 整车项目 / 项目代号 / 项目会议管理 / 任务名称（待定）
  projectMeeting: { category: 'zcxm', taskType: '项目会议管理', taskName: '待定' },
  // 项目代号：字母+数字（B31、R90、BX1、B21 等）
  projectCodePattern: /\b([A-Z]{1,3}\d{1,3}[A-Z]?)\b/,
  meetingPatterns: [/会议|开会|参会|周会|例会|评审会?|研讨会|启动会|汇报会|沟通会|复盘会|座谈会|讨论会|对齐会|宣讲会|答辩|晨会|夕会|专题会|协调会|推进会|碰头会|务虚会/],
};

/** 简易读取 规则卡.md 中的规则要点（文档为主，代码内 DEFAULT_RULES 兜底） */
export function loadRules() {
  try {
    const md = fs.readFileSync(RULES_PATH, 'utf8');
    const rules = { ...DEFAULT_RULES };
    // 任务类型 / 任务名称：只取「业务工时」那一行的「任务类型填…任务名称填…」（第 0 位「流程制度管理」行也含「任务类型」且提到「业务工时」，不能按关键词直接取首个命中）
    const ywLine = md.split('\n').find(l => l.includes('业务工时') && l.includes('任务类型填') && l.includes('任务名称填'));
    if (ywLine) {
      const tt = ywLine.match(/任务类型[^「]*「([^」]+)」/);
      const tn = ywLine.match(/任务名称[^「]*「([^」]+)」/);
      if (tt) rules.taskType = tt[1];
      if (tn) rules.defaultTaskName = tn[1];
    }
    // 会议类任务类型/任务名称（规则卡第一节第 0 位：业务工时 / 部门运营管理 / 会议管理）
    const mtLine = md.split('\n').find(l => l.includes('会议') && l.includes('部门运营管理') && l.includes('会议管理'));
    if (mtLine) {
      const mt = mtLine.match(/任务类型[^「]*「([^」]+)」/);
      const mn = mtLine.match(/任务名称[^「]*「([^」]+)」/);
      if (mt) rules.meeting = { ...rules.meeting, taskType: mt[1] };
      if (mn) rules.meeting = { ...rules.meeting, taskName: mn[1] };
    }
    // 项目会议口径（规则卡第一节第 0 位：整车项目 / 项目代号 / 项目会议管理 / 任务名称待定）
    const pmLine = md.split('\n').find(l => l.includes('项目会议') && l.includes('项目会议管理') && l.includes('待定') && l.includes('任务类型'));
    if (pmLine) {
      const pt = pmLine.match(/任务类型[^「]*「([^」]+)」/);
      const pn = pmLine.match(/任务名称[^「]*「([^」]+)」/);
      if (pt) rules.projectMeeting = { ...rules.projectMeeting, taskType: pt[1] };
      if (pn) rules.projectMeeting = { ...rules.projectMeeting, taskName: pn[1] };
    }
    // 单条记录标准工时上限（规则卡第二节：「每条记录…不超过 4h」）
    const mr = md.match(/每条记录[^\n]*?(\d+(?:\.\d+)?)\s*h/i);
    if (mr) rules.maxHoursPerRow = Number(mr[1]);
    return rules;
  } catch {
    return { ...DEFAULT_RULES };
  }
}

/**
 * 把一组总工时按每行上限拆成多行（0.5h 挡位）
 * 例：8h、上限 4h → [4, 4]；4.5h → [4, 0.5]；6h → [4, 2]
 */
export function splitHours(totalHours, maxPerRow = 4) {
  const cap = Math.max(0.5, Number(maxPerRow) || 4);
  const out = [];
  let left = round05(Number(totalHours) || 0);
  while (left > 1e-9) {
    const h = round05(Math.min(cap, left));
    out.push(h);
    left = round05(left - h);
  }
  return out;
}

/**
 * 工时表加班工时（规则卡 v4 第四节）：
 * 加班自动补提项目工作日从 18:30 起算；工时表从 18:00 起算（早 30 分钟），
 * 识别到加班（baseMinutes > 0）→ 时长 +30 分钟后按 0.5h（30 分钟）挡位向上取整；无加班返回 0。
 * @param {number} baseMinutes 加班自动补提项目统计的加班时长（分钟）
 * @returns {number} 工时表加班工时（h，0.5 的倍数）
 */
export function calcOvertimeHour(baseMinutes, rules = DEFAULT_RULES) {
  const base = Number(baseMinutes) || 0;
  if (base <= 0) return 0;
  const add = rules.overtime?.addMinutes ?? 30;
  const slot = rules.overtime?.slotMinutes ?? 30;
  return Math.ceil((base + add) / slot) / 2;
}

/**
 * 识别请假日（规则卡 v4 第八节）：以飞书日历日程为主，辅以明确指向当日请假的其他素材
 * @returns {Object<string, string>} date → 命中证据（空对象 = 无请假日）
 */
export function detectLeaveDays(materials, rules = DEFAULT_RULES) {
  const pats = rules.leavePatterns || DEFAULT_RULES.leavePatterns;
  const hits = {};
  for (const m of materials || []) {
    const text = m?.text || '';
    if (!m?.date || /\[采集失败\]/.test(text)) continue;
    const isCal = /^\[日程/.test(text);
    let hit = false;
    if (isCal) {
      hit = pats.some(p => p.test(text));
    } else {
      // 非日历素材只认明确指向请假事实的表述，避免「怎么请假 / 请假流程」误判
      hit = /(今天|今日|当天|上午|下午|全天|明天).{0,8}(请假|休年假|请年假|病假|事假|婚假|产假|陪产假|丧假|调休)|(请假|休年假|请年假|病假|事假|婚假|产假|陪产假|丧假|调休).{0,8}(一天|全天|半天|上午|下午|\d+\s*小时)/.test(text)
        && !/怎么请假|请假流程|请假制度|请假规则/.test(text);
    }
    if (hit && (!hits[m.date] || isCal)) hits[m.date] = text.replace(/^\[[^\]]+\]\s*/, '').slice(0, 60);
  }
  return hits;
}

/** 从文本中提取项目代号（如 B31、R90、BX1；没有则返回空串） */
export function extractProjectCode(text, rules = DEFAULT_RULES) {
  const pat = rules.projectCodePattern || DEFAULT_RULES.projectCodePattern;
  const m = String(text || '').match(pat);
  return m ? m[1].toUpperCase() : '';
}

/** 判断一个工作块是否为会议类（规则卡 v5/v6）：飞书日历日程块视为会议；其他素材标题/内容命中会议关键词也算 */
export function isMeetingBlock(b, rules = DEFAULT_RULES) {
  if (b.isEvent) return true;
  const pats = rules.meetingPatterns || DEFAULT_RULES.meetingPatterns;
  const text = `${b.theme || ''} ${(b.items || []).join(' ')}`;
  return pats.some(p => p.test(text));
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
 * 工作块 → 草稿行（v6 规则：按「工时大类 + 任务类型 + 任务名称 + 项目代号」归类，会议单独成行，每条记录 ≤4h）
 * - 会议块（isMeetingBlock）按是否含项目代号分两类（规则卡第一节第 0 位，最高优先）：
 *   · 项目会议（含 B31/R90/BX1 等代号）→ 整车项目 / 项目代号(projecCode) / 项目会议管理 / 任务名称「待定」
 *   · 部门会议 → 业务工时 / 部门运营管理 / 会议管理
 * - 同天同组工作量合并后按 ≤maxHoursPerRow 拆成多行（如 8h → 4h+4h），合计仍 8h
 * - 多组时：会议组工时按日程时长估算（无依据默认 0.5h），剩余归其他工作行（主工作组扣掉其余组占位 0.5h）；会议行排最后
 * - leaveDays 中的日期（请假日，规则卡第八节）直接跳过、不生成草稿行
 * @param {Object} blocksByDate groupByDate 产出
 * @param {object} rules
 * @param {Set<string>} [leaveDays] 请假日集合
 * @returns {Array<{date, rows: Array<row>}>} 与 bpm-write.saveDraft 对接的形状
 */
export function buildDraft(blocksByDate, rules = DEFAULT_RULES, leaveDays = new Set()) {
  const dates = Object.keys(blocksByDate).sort();
  const result = [];
  const maxPerRow = rules.maxHoursPerRow || 4;
  const meeting = rules.meeting || DEFAULT_RULES.meeting;
  const projectMeeting = rules.projectMeeting || DEFAULT_RULES.projectMeeting;
  for (const date of dates) {
    if (leaveDays.has(date)) continue; // 请假日：当天不填工时，等工时系统自动处理
    const blocks = blocksByDate[date];
    if (!blocks.length) continue;
    // 按「大类 + 任务类型 + 任务名称 + 项目代号」分组；每组描述合并该组全部工作块素材
    const groups = new Map(); // key → { cat, taskType, taskName, projecCode, items, isMeeting, eventHours }
    for (const b of blocks) {
      const isMeeting = isMeetingBlock(b, rules);
      let cat, taskType, taskName, projecCode = '';
      if (isMeeting) {
        const text = `${b.theme || ''} ${(b.items || []).join(' ')}`;
        const code = extractProjectCode(text, rules);
        if (code) {
          cat = projectMeeting.category || 'zcxm'; taskType = projectMeeting.taskType; taskName = projectMeeting.taskName; projecCode = code;
        } else {
          cat = meeting.category || 'ywxm'; taskType = meeting.taskType; taskName = meeting.taskName;
        }
      } else {
        cat = classify(b.theme, rules); taskType = rules.taskType; taskName = rules.defaultTaskName;
      }
      const key = `${cat}|${taskType}|${taskName}|${projecCode}`;
      if (!groups.has(key)) groups.set(key, { cat, taskType, taskName, projecCode, items: [], isMeeting, eventHours: 0 });
      const g = groups.get(key);
      g.items.push(...b.items);
      if (isMeeting && b.isEvent) g.eventHours += Number(b.hours) || 0;
    }
    // 工作行在前、会议行在后（与「干活在前、会议放最后」一致）
    const entries = [...groups.values()].sort((a, b) => Number(a.isMeeting) - Number(b.isMeeting));
    // 各组分配工时
    let groupHours;
    const meetIdx = entries.map((g, i) => g.isMeeting ? i : -1).filter(i => i >= 0);
    const workIdx = entries.map((g, i) => !g.isMeeting ? i : -1).filter(i => i >= 0);
    if (entries.length === 1) {
      groupHours = [rules.hoursPerDay];
    } else if (!meetIdx.length) {
      // 无可识别会议：沿用旧口径（首组 = 8h 扣掉其余组各 0.5h 占位）
      groupHours = entries.map((g, i) => i === 0
        ? round05(rules.hoursPerDay - rules.slotHours * (entries.length - 1))
        : rules.slotHours);
    } else {
      // 会议组：按日程时长估算（无日程时长依据默认 0.5h），最多给其他工作组各留 0.5h
      const raw = meetIdx.map(i => Math.max(rules.slotHours, round05(entries[i].eventHours || rules.slotHours)));
      const maxMeetTotal = workIdx.length
        ? round05(rules.hoursPerDay - rules.slotHours * workIdx.length)
        : rules.hoursPerDay;
      let mh = raw.slice();
      let total = round05(mh.reduce((a, b) => a + b, 0));
      if (total > maxMeetTotal) {
        const factor = maxMeetTotal / total;
        mh = mh.map(h => Math.max(rules.slotHours, Math.floor(h * factor * 2) / 2));
        let s = round05(mh.reduce((a, b) => a + b, 0));
        for (let k = mh.length - 1; s > maxMeetTotal && k >= 0; k--) {
          const cut = Math.min(mh[k] - rules.slotHours, round05(s - maxMeetTotal));
          if (cut > 0) { mh[k] = round05(mh[k] - cut); s = round05(s - cut); }
        }
      }
      groupHours = new Array(entries.length).fill(0);
      meetIdx.forEach((i, k) => { groupHours[i] = mh[k]; });
      const meetTotal = round05(mh.reduce((a, b) => a + b, 0));
      if (!workIdx.length) {
        // 全天只有会议：合计补齐到 8h（加给第一个会议组）
        const diff = round05(rules.hoursPerDay - meetTotal);
        if (diff >= 0) groupHours[meetIdx[0]] = round05(groupHours[meetIdx[0]] + diff);
      } else {
        const rest = round05(rules.hoursPerDay - meetTotal);
        workIdx.forEach((i, oi) => {
          groupHours[i] = oi === 0 ? round05(rest - rules.slotHours * (workIdx.length - 1)) : rules.slotHours;
        });
      }
    }
    // 每组按 ≤ maxPerRow 拆行；该组事项按行数均分到各行描述
    const rows = [];
    entries.forEach((g, gi) => {
      const chunks = splitHours(groupHours[gi], maxPerRow);
      const per = Math.ceil(g.items.length / chunks.length) || 1;
      chunks.forEach((h, ri) => {
        const part = g.items.slice(ri * per, (ri + 1) * per);
        const r = row({
          category: g.cat,
          taskType: g.taskType,
          taskName: g.taskName,
          normalHour: h,
          taskDescription: (part.length ? part : g.items).slice(0, 3).join('；').slice(0, 100),
        });
        if (g.projecCode) r.projecCode = g.projecCode;
        rows.push(r);
      });
    });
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
