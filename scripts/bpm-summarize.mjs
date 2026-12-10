#!/usr/bin/env node
// 汇总模块主入口：日期窗口 → 四源采集 → 规则拆解 → （可选）确认卡推送
// 用法：node bpm-summarize.mjs [--from 2026-12-05] [--to 2026-12-11] [--push] [--dry]
//   --from/--to  填报窗口（默认：上周五 ~ 本周四，仅含工作日）
//   --push       采集+拆解后直接走确认卡推送（逐日暂存→webhook→轮询确认）
//   --dry        只打印草稿，不暂存不推送
import { login } from './bpm-login.mjs';
import { collectAll } from './bpm-collect.mjs';
import { loadRules, groupByDate, buildDraft, classify } from './bpm-rules.mjs';
import { row } from './bpm-write.mjs';
import { requestConfirmation } from './bpm-confirm.mjs';

/** 填报窗口：默认上周五 ~ 本周四（本周五还没过完不填，上周五正好补齐） */
function defaultWindow(now = new Date()) {
  const d = new Date(now.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) + 'T12:00:00+08:00');
  const dow = d.getDay(); // 0=日 1-5=工作 6=六
  // 距最近上一个周五的天数
  const backToFri = (dow + 7 - 5) % 7 || 7;
  const from = new Date(d); from.setDate(d.getDate() - backToFri);
  const to = new Date(from); to.setDate(from.getDate() + 6); // 上周五~本周四
  return [from.toLocaleDateString('sv-SE'), to.toLocaleDateString('sv-SE')];
}

/** 窗口内的工作日列表（跳过周六日） */
function workdays(from, to) {
  const out = [];
  const d = new Date(from + 'T12:00:00+08:00');
  const end = new Date(to + 'T12:00:00+08:00');
  while (d <= end) {
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) out.push(d.toLocaleDateString('sv-SE'));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

function parseArgs(argv) {
  const o = { push: false, dry: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from') o.from = argv[++i];
    else if (argv[i] === '--to') o.to = argv[++i];
    else if (argv[i] === '--push') o.push = true;
    else if (argv[i] === '--dry') o.dry = true;
  }
  return o;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [defFrom, defTo] = defaultWindow();
  const from = args.from || defFrom;
  const to = args.to || defTo;
  const days = workdays(from, to);

  console.log(`[汇总] 填报窗口 ${from} ~ ${to}，工作日: ${days.join(', ')}`);

  // 1) 四源采集
  console.log('[采集] 四源拉取中…');
  const { materials, errors } = collectAll(from, to, m => console.log('  ' + m));
  if (errors.length) console.log('[采集] 部分源失败: ' + errors.join('; '));
  console.log(`[采集] 共 ${materials.length} 条素材`);

  // 2) 规则拆解
  const rules = loadRules();
  const blocksByDate = groupByDate(materials, rules);
  let draft = buildDraft(blocksByDate, rules);

  // 2.5) LLM 概括：每天把素材清单交给豆包 CLI 出一条复合描述，替换规则式描述（v2：不拆行，只换描述文本）
  if (!args.noLlm) {
    const { summarizeDay } = await import('./bpm-llm.mjs');
    for (const d of draft) {
      const blocks = blocksByDate[d.date] || [];
      const desc = summarizeDay(d.date, blocks);
      if (desc?.length) {
        // v2 合并颗粒度：每天一条记录 8h，LLM 多条输出串成一条复合描述
        const text = desc.join('；').slice(0, 100);
        for (const r of d.rows) r.taskDescription = text;
        console.log(`[LLM] ${d.date} → ${text}`);
      } else {
        console.log(`[LLM] ${d.date} 概括失败，保留规则式描述`);
      }
    }
  }

  // 只保留窗口内的工作日（采集器可能带回窗口外日期）
  draft = draft.filter(d => days.includes(d.date));
  // 缺日子补空块提示（当天无素材 → 仍需 8h，先占位待人工）
  for (const date of days) {
    if (!draft.find(d => d.date === date)) {
      draft.push({ date, rows: [row({ category: 'ywxm', taskType: rules.taskType, taskName: rules.defaultTaskName, normalHour: 8, taskDescription: '(素材不足，待人工补充)' })] });
      console.log(`[拆解] ${date} 无素材，已占位待人工补充`);
    }
  }
  draft.sort((a, b) => a.date.localeCompare(b.date));

  console.log('[拆解] 草稿预览:');
  for (const { date, rows } of draft) {
    for (const r of rows) console.log(`  ${date} ${r.taskType}/${r.taskName} ${r.normalHour}h: ${r.taskDescription?.slice(0, 50)}`);
  }

  if (args.dry) return console.log('[dry] 结束，不暂存不推送');

  // 3) 确认卡（逐日暂存 → webhook 推送 → 轮询）
  const { sid } = await login();
  const r = await requestConfirmation({ sid, dates: draft, pollIntervalSec: 30, timeoutMin: 60 });
  console.log('[确认] ' + JSON.stringify({ confirmed: r.confirmed, timeout: r.timeout, feedback: r.feedback }));
}

main().catch(e => { console.error('[汇总] 失败:', e.message); process.exit(1); });
