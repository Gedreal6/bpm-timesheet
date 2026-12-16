// 汇总模块·五源采集器：按日期范围拉取各信息源的原始工作内容素材
// 采集容错原则：单源失败不影响整体，失败源记入 materials.errors
// 每个源返回 [{ date: 'YYYY-MM-DD', source: 'feishu'|'doubao'|'dsh'|'workbuddy'|'mail', text }]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zlib } from './decompress-helper.mjs';

const HOME = os.homedir();
const LARK = [process.env.LARK_CLI, path.join(HOME, '.workbuddy/binaries/node/cli-connector-packages/node_modules/@larksuite/cli/bin/lark-cli.exe')].filter(Boolean).find(p => { try { return fs.existsSync(p); } catch { return false; } }) || 'lark-cli';
const NODE = path.join(HOME, '.workbuddy/binaries/node/versions/22.23.4-6/node.exe');
const DOUBAO_SESSIONS = path.join(HOME, 'AppData/Local/DoubaoWork/User Data/Default/.doubaowork/agent_mode/workspace/.sessions');
const DSH_SESSIONS = path.join(HOME, '.dsh/sessions');
const MAIL_SDK = 'http://127.0.0.1:11328/sdk';

/** lark-cli 落盘执行（管道易卡死，stderr 有 WARN 会污染 JSON，必须分离；stdio 须用 fd 而非路径） */
function larkJson(args, timeoutMs = 60000) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-'));
  const of = path.join(out, 'o.json'), ef = path.join(out, 'e.txt');
  const fdO = fs.openSync(of, 'w'), fdE = fs.openSync(ef, 'w');
  try {
    execFileSync(LARK, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', fdO, fdE] });
    return JSON.parse(fs.readFileSync(of, 'utf8'));
  } finally {
    fs.closeSync(fdO); fs.closeSync(fdE);
    fs.rmSync(out, { recursive: true, force: true });
  }
}

/* ---------- 源 1：飞书（日历事件 + 云文档标题动态，lark-cli） ---------- */

export function collectFeishu(dateFrom, dateTo) {
  const out = [];
  try {
    // 日程：primary 日历在窗口内的事件（+agenda，ISO 8601 时间；返回 data 为数组）
    const cal = larkJson(['calendar', '+agenda', '--calendar-id', 'primary',
      '--start', `${dateFrom}T00:00:00+08:00`, '--end', `${dateTo}T23:59:59+08:00`, '--as', 'user', '--json'], 60000);
    const items = (Array.isArray(cal?.data) ? cal.data : (cal?.data?.items || cal?.items || []));
    for (const ev of items) {
      const dt = ev.start_time?.datetime || ev.start_time?.timestamp;
      if (!dt) continue;
      const start = typeof dt === 'string' ? new Date(dt) : new Date(Number(dt) * 1000);
      const date = start.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      const t = start.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' });
      const end = ev.end_time?.datetime || ev.end_time?.timestamp;
      const endTime = end ? (typeof end === 'string' ? end.slice(11, 16) : new Date(Number(end) * 1000).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' })) : '';
      out.push({ date, source: 'feishu', text: `[日程 ${t}${endTime ? '-' + endTime : ''}] ${ev.summary || ev.subject || '(无标题日程)'}` });
    }
  } catch (e) {
    out.push({ date: dateFrom, source: 'feishu', text: `[采集失败] 日历: ${e.message.slice(0, 80)}` });
  }
  return out;
}

/* ---------- 源 2：豆包（trajectory.jsonl，按 mtime 过滤窗口） ---------- */

function extractDoubaoConversation(file) {
  // 抽取 user/assistant 文本消息，返回 { mtime, texts: [{role, content}] }
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  const texts = [];
  for (const l of lines) {
    try {
      const j = JSON.parse(l);
      if ((j.role === 'user' || j.role === 'assistant') && typeof j.content === 'string' && j.content.trim().length > 10) {
        texts.push({ role: j.role, content: j.content });
      }
    } catch { /* 跳过坏行 */ }
  }
  return texts;
}

export function collectDoubao(dateFrom, dateTo) {
  const out = [];
  const from = new Date(dateFrom + 'T00:00:00+08:00').getTime();
  const to = new Date(dateTo + 'T23:59:59+08:00').getTime();
  if (!fs.existsSync(DOUBAO_SESSIONS)) return out;
  // 会话 mtime 可能横跨窗口（一次会话干几天活），按 mtime 落日粗分：mtime 在窗口内的整个会话归属 mtime 当天
  const convs = [];
  for (const id of fs.readdirSync(DOUBAO_SESSIONS)) {
    const dir = path.join(DOUBAO_SESSIONS, id, 'agents');
    if (!fs.existsSync(dir)) continue;
    for (const ag of fs.readdirSync(dir)) {
      const f = path.join(dir, ag, 'system', 'trajectory.jsonl');
      if (!fs.existsSync(f)) continue;
      const m = fs.statSync(f).mtimeMs;
      if (m >= from && m <= to) convs.push({ f, m });
    }
  }
  convs.sort((a, b) => a.m - b.m);
  for (const { f, m } of convs) {
    const date = new Date(m).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const texts = extractDoubaoConversation(f);
    // 会话主题 = 第一条 user 文本；工作信号 = assistant 长文本前几条
    const convId = path.basename(path.dirname(path.dirname(path.dirname(path.dirname(f))))); // 会话 id
    const firstUser = texts.find(t => t.role === 'user');
    const head = firstUser ? firstUser.content.replace(/\s+/g, ' ').slice(0, 80) : '(无用户输入)';
    let assign = '';
    try {
      const am = fs.readFileSync(path.join(path.dirname(f), 'assignment.md'), 'utf8');
      const mReq = am.match(/需求\n([^\n]+)/);
      if (mReq) assign = mReq[1].replace(/\s+/g, ' ').slice(0, 100);
    } catch { /* 无 assignment.md 容忍 */ }
    out.push({ date, source: 'doubao', text: `[豆包会话 ${convId} 主题] ${head}${assign ? `｜任务:${assign}` : ''}` });
    for (const t of texts.filter(t => t.role === 'assistant').slice(0, 3)) {
      out.push({ date, source: 'doubao', text: `[豆包进展] ${t.content.replace(/\s+/g, ' ').slice(0, 100)}` });
    }
  }
  return out;
}

/* ---------- 源 3：DSH（session.v4.jsonl.zstd 多帧解压） ---------- */

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function zstdMultiFrame(buf) {
  // v4 会话文件是多帧 zstd 串接，逐帧解压拼接
  const chunks = [];
  let pos = 0;
  while (pos < buf.length - 4) {
    const i = buf.indexOf(ZSTD_MAGIC, pos);
    if (i < 0) break;
    // 下一帧起点 = 再下一个 magic（当前帧内容不含 magic）
    let next = buf.indexOf(ZSTD_MAGIC, i + 4);
    if (next < 0) next = buf.length;
    try { chunks.push(zlib.zstdDecompressSync(buf.subarray(i, next))); } catch { /* 尾帧损坏容忍 */ }
    pos = i + 4 < next ? next : i + 4;
    if (next >= buf.length) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

const DSH_NOISE = /^===== 长期记忆|^<system-reminder>|^Time sampled|^【记忆导引】|^\[meow-memory|^<acp/;

export function collectDsh(dateFrom, dateTo) {
  const out = [];
  const from = new Date(dateFrom + 'T00:00:00+08:00').getTime();
  const to = new Date(dateTo + 'T23:59:59+08:00').getTime();
  if (!fs.existsSync(DSH_SESSIONS)) return out;
  for (const ws of fs.readdirSync(DSH_SESSIONS)) {
    const wsDir = path.join(DSH_SESSIONS, ws);
    if (!fs.statSync(wsDir).isDirectory()) continue;
    for (const sess of fs.readdirSync(wsDir)) {
      const sDir = path.join(wsDir, sess);
      if (!fs.statSync(sDir).isDirectory()) continue;
      // v4 会话文件固定在 session-*/session.v4.jsonl.zstd
      const candidates = [];
      for (const e of fs.readdirSync(sDir)) {
        const p = path.join(sDir, e);
        if (fs.statSync(p).isDirectory()) {
          for (const f of fs.readdirSync(p)) if (f.startsWith('session') && f.endsWith('.jsonl.zstd')) candidates.push(path.join(p, f));
        } else if (e.startsWith('session') && e.endsWith('.jsonl.zstd')) candidates.push(p);
      }
      for (const f of candidates) {
        let m;
        try { m = fs.statSync(f).mtimeMs; } catch { continue; }
        if (m < from || m > to) continue;
        // 工作区名 = ~/.dsh/sessions 下的第一级目录名（会话所在工作区，是判断项目归属的关键线索）
        const wsName = ws;
        let text = '';
        try { text = zstdMultiFrame(fs.readFileSync(f)); } catch { continue; }
        const date = new Date(m).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
        // 抽真用户输入：type=user/message 且 source.kind==='user'（排除记忆注入/meow 反思/system-reminder）
        const users = [];
        for (const line of text.split('\n')) {
          if (DSH_NOISE.test(line)) continue;
          try {
            const j = JSON.parse(line);
            if (j.type === 'user/message' && j.data?.source?.kind === 'user') {
              const t = (Array.isArray(j.data?.content) ? j.data.content : []).filter(c => c?.type === 'text').map(c => c.text).join(' ').replace(/\s+/g, ' ').trim();
              if (t && !DSH_NOISE.test(t) && t.length > 4) users.push(t);
            }
          } catch { /* 非逐行 JSON 容忍 */ }
        }
        if (users.length) out.push({ date, source: 'dsh', text: `[DSH会话 工作区:${wsName} 会话:${path.basename(path.dirname(f))} 输入] ${users.slice(0, 3).join(' / ').slice(0, 150)}` });
      }
    }
  }
  return out;
}

/* ---------- 源 4：workbuddy（changes-index 文件变更 + workbuddy.db 标题） ---------- */

export function collectWorkbuddy(dateFrom, dateTo) {
  const out = [];
  // 会话 id → 标题（node:sqlite 直读 workbuddy.db）
  const titles = {};
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(HOME, '.workbuddy/workbuddy.db'), { readOnly: true });
    for (const r of db.prepare('SELECT id, title FROM sessions').all()) titles[r.id] = r.title || '';
    db.close();
  } catch { /* db 不可用时退回无标题 */ }
  const ciDir = path.join(HOME, '.workbuddy/changes-index');
  if (fs.existsSync(ciDir)) {
    // 会话级去重：同一会话当天只取最近一次变更汇总
    const seen = new Set();
    const rows = [];
    for (const f of fs.readdirSync(ciDir)) {
      if (!f.endsWith('.json')) continue;
      const p = path.join(ciDir, f);
      let m; try { m = fs.statSync(p).mtimeMs; } catch { continue; }
      const date = new Date(m).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      if (date < dateFrom || date > dateTo) continue;
      let j;
      try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
      const entries = Array.isArray(j) ? j : (j.changes || j.entries || []);
      // 取文件路径基名做内容线索（标题之外的有效信息）
      const fileNames = [...new Set(entries.flatMap(e => Array.isArray(e.files) ? e.files.map(x => path.basename(x.filePath || '')).filter(Boolean) : []))].slice(0, 3);
      const last = entries[entries.length - 1];
      const stat = typeof last === 'string' ? last : (last?.summary || '');
      rows.push({ date, mtime: m, conv: f.replace('.json', ''), title: titles[f.replace('.json', '')] || '', stat, fileNames });
    }
    for (const r of rows.sort((a, b) => b.mtime - a.mtime)) {
      if (seen.has(r.conv)) continue;
      seen.add(r.conv);
      const parts = [r.title, r.stat, r.fileNames.length ? '文件: ' + r.fileNames.join(',') : ''].filter(Boolean);
      if (parts.length) out.push({ date: r.date, source: 'workbuddy', text: `[workbuddy] ${parts.join(' | ').slice(0, 140)}` });
    }
  }
  return out;
}

/* ---------- 源 5：邮箱（本机 Coremail 客户端本地 SDK） ---------- */

/**
 * Coremail 本地 SDK 调用：POST http://127.0.0.1:11328/sdk?func=<函数名>，body 为 JSON
 * 响应 { code, var, msg }；HTTP 非 2xx / JSON 解析失败均抛错
 */
async function fetchMailSdk(func, body, timeoutMs = 10000) {
  const res = await fetch(`${MAIL_SDK}?func=${encodeURIComponent(func)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`SDK HTTP ${res.status}`);
  return await res.json();
}

// fetch 只能是异步的，而 collectMail/collectAll 走同步调用链（bpm-summarize 同步解构 collectAll 结果），
// 故模块加载时预取一次邮箱清单，collectMail 只做同步过滤；客户端未开时记下错误，由 collectMail 降级为一行失败提示。
let MAIL_LIST = [];
let MAIL_ERROR = '';
try {
  const j = await fetchMailSdk('listMails', { Account: '@@any', FID: -1, Limit: 50 });
  MAIL_LIST = Array.isArray(j?.var?.Mails) ? j.var.Mails : [];
} catch (e) {
  MAIL_ERROR = String(e?.message || e);
}

// 命中标题或摘要即整封跳过（工资/薪资等敏感信息不录入工时素材）
const MAIL_SENSITIVE = ['工资', '薪资', '薪酬', '绩效', 'offer', '银行卡', '个税', '社保', '密码', '验证码', '凭证', '重置', '身份证', '奖金', '公积金'];

export function collectMail(dateFrom, dateTo) {
  const out = [];
  try {
    if (MAIL_ERROR) out.push({ date: dateFrom, source: 'mail', text: `[采集失败] 邮箱: ${MAIL_ERROR.slice(0, 80)}` });
    for (const m of MAIL_LIST) {
      const rec = Number(m?.RecTime);
      if (!rec) continue;
      const date = new Date(rec * 1000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      if (date < dateFrom || date > dateTo) continue;
      const from = m.SenderDecode?.Name || m.SenderDecode?.Display || m.Sender || '?';
      const subj = (m.Subject || '(无主题)').replace(/\s+/g, ' ').slice(0, 100);
      const sum = (m.Summary || '').replace(/\s+/g, ' ').slice(0, 100);
      const hay = `${subj} ${sum}`.toLowerCase();
      if (MAIL_SENSITIVE.some(w => hay.includes(w.toLowerCase()))) continue;
      out.push({ date, source: 'mail', text: `[邮件] 发件人:${from}｜标题:${subj}｜摘要:${sum}` });
    }
  } catch (e) {
    out.push({ date: dateFrom, source: 'mail', text: `[采集失败] 邮箱: ${e.message.slice(0, 80)}` });
  }
  return out;
}

/* ---------- CLI 入口（1.1.0 新增） ---------- */

// 用法：node bpm-collect.mjs <from> <to> [out.json]
// 直接输出 JSON（materials+errors）；指定 out.json 则写文件
import { fileURLToPath as _f2p } from 'node:url';
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(_f2p(import.meta.url))) {
  const [from, to, outPath] = process.argv.slice(2);
  if (!from || !to) {
    console.error('用法: node bpm-collect.mjs <from YYYY-MM-DD> <to YYYY-MM-DD> [out.json]');
    process.exit(2);
  }
  const { materials, errors } = collectAll(from, to, m => console.error(m));
  const json = JSON.stringify({ materials, errors }, null, 1);
  if (outPath) {
    fs.writeFileSync(outPath, json, 'utf8');
    console.error(`已写出 ${materials.length} 条素材 → ${outPath}；errors: ${errors.length}`);
  } else {
    console.log(json);
  }
}


/**
 * 拉取日期窗口内五源素材
 * @param {string} dateFrom 'YYYY-MM-DD'（含）
 * @param {string} dateTo 'YYYY-MM-DD'（含）
 * @param {object} [log] 可选日志函数
 * @returns {{ materials: Array<{date,source,text}>, errors: string[] }}
 */
export function collectAll(dateFrom, dateTo, log = () => {}) {
  const errors = [];
  const sources = [
    ['feishu', collectFeishu], ['doubao', collectDoubao],
    ['dsh', collectDsh], ['workbuddy', collectWorkbuddy],
    ['mail', collectMail],
  ];
  const materials = [];
  for (const [name, fn] of sources) {
    try {
      const got = fn(dateFrom, dateTo);
      materials.push(...got);
      log(`  源 ${name}: ${got.length} 条`);
    } catch (e) {
      errors.push(`${name}: ${e.message.slice(0, 100)}`);
      log(`  源 ${name}: 失败 ${e.message.slice(0, 60)}`);
    }
  }
  materials.sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source));
  return { materials, errors };
}
