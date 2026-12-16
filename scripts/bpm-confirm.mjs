// 确认模块：草稿推送飞书群 → 轮询用户回复 → 触发动作
// 链路对标 lark-overtime-1-2-0：webhook 推送(@本人) → 拉群消息取阈值 → 只解析阈值后本人回复
// 硬约束：用户未回「确认」绝不调用 submit；只到 saveDraft（暂存）为止。
// 依赖：lib/bpm-write.mjs（saveDraft/queryDay）、notify-channel.md（chat_id/webhook 配置）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { saveDraft, queryDay, validateDay } from './bpm-write.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const LARK = process.env.LARK_CLI ||
  [path.join(process.env.HOME || process.env.USERPROFILE || '',
    '.workbuddy/binaries/node/cli-connector-packages/node_modules/@larksuite/cli/bin/lark-cli.exe'),
    path.join(process.env.HOME || process.env.USERPROFILE || '',
      'AppData/Local/DoubaoWork/User Data/Default/.doubaowork/bin/lark-cli.exe')]
    .find(p => { try { return fs.existsSync(p); } catch { return false; } }) || 'lark-cli';
/** 运行时解析本人 open_id：优先 notify-channel.md 内配置（每人自填），占位/缺失时走 lark-cli whoami */
let _selfOpenId = null;
export function resolveSelfOpenId() {
  if (_selfOpenId) return _selfOpenId;
  try {
    const md = fs.readFileSync(path.join(__dirname, '..', 'references', 'notify-channel.md'), 'utf8');
    const cfg = (md.match(/本人 open_id：`([^`]+)`/) || [])[1];
    if (cfg && /^ou_[0-9a-f]{32}$/.test(cfg) && !cfg.includes('PLACEHOLDER')) { _selfOpenId = cfg; return _selfOpenId; }
  } catch { /* 配置缺失走 whoami */ }
  const out = execFileSync(LARK, ['whoami', '--json'], { encoding: 'utf8', timeout: 30000 });
  const m = out.match(/ou_[0-9a-f]{32}/);
  if (!m) throw new Error('无法解析本人 open_id：notify-channel.md 未配置且 lark-cli whoami 失败');
  _selfOpenId = m[0];
  return _selfOpenId;
}

/** 解析 notify-channel.md 配置（chat_id + webhook）；占位/缺失不抛错，返回 null 走会话兜底 */
export function readNotifyConfig() {
  let md = '';
  try { md = fs.readFileSync(path.join(__dirname, '..', 'references', 'notify-channel.md'), 'utf8'); } catch { /* 缺文件走兜底 */ }
  let chatId = (md.match(/chat_id：`([^`]+)`/) || [])[1] || null;
  let webhook = (md.match(/webhook 地址：`([^`]+)`/) || [])[1] || null;
  const chatOk = chatId && /^oc_[0-9a-f]+$/i.test(chatId);
  const webhookOk = webhook && /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\//.test(webhook);
  return { chatId: chatOk ? chatId : null, webhook: webhookOk ? webhook : null }; // webhook null = 会话内兜底模式
}

/** webhook 推送文本消息并 @本人（UTF-8 字节体），返回 {ok, resp} */
export async function pushWebhook(webhook, text) {
  const payload = {
    msg_type: 'text',
    content: { text: `<at user_id="${resolveSelfOpenId()}"></at>${text}` }
  };
  const r = await fetch(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: Buffer.from(JSON.stringify(payload), 'utf8')
  });
  const j = await r.json();
  return { ok: j.code === 0, resp: j };
}

/** lark-cli 拉群消息（user 身份，desc），返回标准化消息数组 */
export function listGroupMessages(chatId, pageSize = 10) {
  const out = execFileSync(LARK, [
    'im', '+chat-messages-list', '--chat-id', chatId,
    '--page-size', String(pageSize), '--no-reactions', '--as', 'user', '--json'
  ], { encoding: 'utf8', timeout: 60000 });
  const j = JSON.parse(out);
  return (j.data?.messages || []).map(m => ({
    position: Number(m.message_position || 0),
    createTime: m.create_time,
    senderType: m.sender?.sender_type || '',
    senderId: m.sender?.id || m.sender?.sender_id || '',
    senderName: m.sender?.name || '',
    text: m.msg_type === 'text' ? (m.content || '').trim() : ''
  }));
}

/**
 * 确认流水线（一次运行内完成）：
 * 1) saveDraft 暂存（此步幂等，失败即止）
 * 2) webhook 推送草稿摘要 + @本人（无 webhook 则返回兜底提示，不轮询）
 * 3) 发送后取阈值（机器人最新一条的 position）
 * 4) 轮询：只看阈值之后本人（open_id 运行时解析）回复的文本
 *    - 精确「确认」→ 返回 {confirmed:true}
 *    - 「修改 ...」→ 返回 {confirmed:false, feedback}
 *    - 超时 → 返回 {confirmed:false, timeout:true}（草稿保持暂存，绝不 submit）
 * @param {object} opts { sid, dates: [{date, rows}], pollIntervalSec, timeoutMin, extraNote }
 */
export async function requestConfirmation(opts) {
  const { sid, dates, pollIntervalSec = 120, timeoutMin = 60, extraNote = '' } = opts;
  const { chatId, webhook } = readNotifyConfig();

  // 1) 逐日暂存（全部成功才推送）
  const saved = [];
  for (const { date, rows } of dates) {
    const v = await saveDraft(sid, date, rows);
    if (v.resp.result !== 'ok') throw new Error(`${date} 暂存失败: ${v.resp.msg}`);
    saved.push({ date, totalHours: v.totalHours });
  }

  // 分类中文映射（行 category 缩写 → 卡片展示名）
  const CAT_CN = { zcxm: '整车项目', jsxm: '技术项目', dlxm: '独立项目', ywxm: '业务工时', qtxm: '其他' };
  const dateHeader = saved.map(s => `◆ ${s.date}（周${'日一二三四五六'[new Date(s.date + 'T00:00:00').getDay()]}）合计 ${s.totalHours}h`).join('\n');
  const cards = dates.flatMap(({ date, rows }) =>
    rows.map(r => `${date}\n【工时模块】${CAT_CN[r.categoryName] || r.categoryName}\n【任务类型】${r.taskType}\n【任务名称】${r.taskName}${r.projecCode ? `\n【项目代号】${r.projecCode}` : ''}\n【标准工时】${r.normalHour}h\n【加班工时】${r.overtimeHour || 0}h\n【任务描述】${r.taskDescription || '—'}`));
  // v6（2026-12-16）：项目会议行任务名称暂填「待定」，在确认卡提示本人确认正式名称
  const pendingNameDates = [...new Set(dates.flatMap(({ date, rows }) => rows.filter(r => r.taskName === '待定').map(() => date)))];
  const pendingNote = pendingNameDates.length
    ? `\n\n【任务名称待定】${pendingNameDates.join('、')} 的项目会议行任务名称暂填「待定」，请确认正式任务名称（可直接回复「修改 ...」）或回复「确认」按当前内容提交。`
    : '';
  const text = `【工时填报草稿 待确认】\n${dateHeader}\n\n——— 详细信息如下 ———\n\n${cards.join('\n\n')}${pendingNote}${extraNote ? `\n\n${extraNote}` : ''}\n\n回复「确认」= 按此提交；回复「修改 ...」= 我改完重发；未回复则保持草稿不提交。`;

  if (!webhook) {
    return { confirmed: false, fallback: true, dateHeader, cards, text, note: 'webhook 未配置：会话内兜底模式，请把 text 发到当前会话并等本人回复「确认」' };
  }

  // 2) 推送
  const push = await pushWebhook(webhook, text);
  if (!push.ok) throw new Error('webhook 推送失败: ' + JSON.stringify(push.resp));

  // 3) 取阈值 = 推送后机器人最新一条的 position
  await new Promise(r => setTimeout(r, 2000));
  const after = listGroupMessages(chatId, 5);
  const botMsg = after.find(m => m.senderType === 'app');
  const threshold = botMsg ? botMsg.position : 0;

  // 4) 轮询
  const deadline = Date.now() + timeoutMin * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollIntervalSec * 1000));
    const msgs = listGroupMessages(chatId, 20);
    const selfId = resolveSelfOpenId();
    const replies = msgs.filter(m => m.position > threshold && m.text && (m.senderId === selfId || (m.senderType === 'user' && !m.senderId)));
    for (const m of replies) {
      if (m.text === '确认') return { confirmed: true, replyAt: m.createTime, saved };
      if (m.text.startsWith('修改')) return { confirmed: false, feedback: m.text, saved };
    }
  }
  // 超时：@提醒一次后退出（保持草稿）
  await pushWebhook(webhook, '【工时填报】草稿确认超时未回复，本次保持暂存状态不提交。如需提交请运行确认流程或手动在 BPM 页面提交。');
  return { confirmed: false, timeout: true, saved };
}
