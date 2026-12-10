#!/usr/bin/env node
// BPM 工时 CLI：查询/暂存/提交 三个子命令
// 用法：
//   node lib/bpm-cli.mjs query <date>                     查询某天工时状态
//   node lib/bpm-cli.mjs draft <date> <rows.json>         暂存草稿（rows.json 结构见 README）
//   node lib/bpm-cli.mjs submit <date> <rows.json>        正式提交（必须人工审核后使用）
// rows.json: [{"category":"ywxm","taskType":"中心运营","taskName":"...","normalHour":8,"overtimeHour":0,"taskDescription":"..."}]
import { login } from './bpm-login.mjs';
import { saveDraft, submitDay, queryDay, row } from './bpm-write.mjs';
import fs from 'node:fs';

const [cmd, date, rowsPath] = process.argv.slice(2);
if (!cmd || !date) {
  console.error('用法: node lib/bpm-cli.mjs <query|draft|submit> <date> [rows.json]');
  process.exit(2);
}
const { sid } = await login();
if (cmd === 'query') {
  const j = await queryDay(sid, date);
  console.log(JSON.stringify({ status: j.approvalStatus, hours: j.workingHours, data: j.data }, null, 1));
} else if (cmd === 'draft' || cmd === 'submit') {
  const raw = JSON.parse(fs.readFileSync(rowsPath, 'utf8'));
  const rows = (Array.isArray(raw) ? raw : [raw]).map(row);
  if (cmd === 'draft') {
    const v = await saveDraft(sid, date, rows);
    console.log(JSON.stringify(v.resp), '| 合计:', v.totalHours, 'h');
  } else {
    const v = await submitDay(sid, date, rows);
    console.log(JSON.stringify(v.resp), '| 合计:', v.totalHours, 'h');
  }
} else {
  console.error('未知命令:', cmd);
  process.exit(2);
}
