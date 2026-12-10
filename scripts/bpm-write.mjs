// BPM 工时写入模块：saveDraftsDatas / submitFormDatas / 回读校验
// 依赖 lib/bpm-login.mjs 的 sid；写入为全量覆盖（按 date+分类），幂等可重试。
import { login } from './bpm-login.mjs';

const BASE = 'http://bpm.baictech.com:8090';
const CMD_PREFIX = 'com.awspaas.user.apps.baicgroup.workinghours.';

/**
 * 调用工时应用业务接口
 * @param {string} sid 会话 id
 * @param {string} api 接口名（如 saveDraftsDatas）
 * @param {object} payload 请求体（自动 JSON.stringify + urlencoded）
 * @returns {Promise<object>} 服务端 JSON 响应
 */
export async function callApi(sid, api, payload, { wrap = true } = {}) {
  // 服务端约定分两种：
  //  - saveDraftsDatas / submitFormDatas：整个 payload 包在单一 "data" 字段
  //  - queryWorkingHoursDatas：顶层键直接铺开（date=2026-12-09），data= 包裹反而读不到参数
  const body = new URLSearchParams();
  if (wrap) {
    body.set('data', JSON.stringify(payload));
  } else {
    for (const [k, v] of Object.entries(payload)) {
      body.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
  const r = await fetch(`${BASE}/r/w?sid=${sid}&cmd=${CMD_PREFIX}${api}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
    body: body.toString()
  });
  return r.json();
}

/**
 * 构造一行工时
 * @param {object} o
 * @param {"zcxm"|"jsxm"|"dlxm"|"ywxm"|"qtxm"} o.category 分类（整车/技术/模块/业务/其他）
 * @param {string} o.taskType 任务类型（如"中心运营"）
 * @param {string} o.taskName 任务名称
 * @param {number} o.normalHour 标准工时（0.5 的倍数，≤8）
 * @param {number} [o.overtimeHour] 加班工时（0.5 的倍数）
 * @param {string} [o.taskCode] 任务编号
 * @param {string} [o.projecCode] 项目代号（整车/技术/模块类需要）
 * @param {string} [o.taskDescription] 工作内容描述
 */
export function row(o) {
  const r = {
    taskType: o.taskType ?? '',
    taskName: o.taskName ?? '',
    taskCode: o.taskCode ?? '',
    normalHour: String(o.normalHour ?? ''),
    categoryName: o.category
  };
  if (o.projecCode !== undefined) r.projecCode = o.projecCode;
  if (o.overtimeHour !== undefined) r.overtimeHour = String(o.overtimeHour);
  if (o.taskDescription !== undefined) r.taskDescription = o.taskDescription;
  return r;
}

/** 服务端写入口径校验（提前拦截必失败请求） */
export function validateDay(rows) {
  const errs = [];
  if (!rows.length) errs.push('空表单：服务端拒绝（请先填写表单信息才能保存）');
  const half = n => Math.abs(n * 2 - Math.round(n * 2)) < 1e-9;
  for (const r of rows) {
    const nh = parseFloat(r.normalHour) || 0;
    const oh = parseFloat(r.overtimeHour ?? '0') || 0;
    if (nh === 0 && oh === 0) errs.push(`行「${r.taskName}」标准+加班不可同时为 0/空`);
    if (r.normalHour !== '' && !half(nh)) errs.push(`行「${r.taskName}」标准工时非 0.5 挡位`);
    if (r.overtimeHour !== undefined && !half(oh)) errs.push(`行「${r.taskName}」加班工时非 0.5 挡位`);
  }
  const total = rows.reduce((s, r) => s + (parseFloat(r.normalHour) || 0) + (parseFloat(r.overtimeHour ?? '0') || 0), 0);
  return { errs, totalHours: total };
}

/**
 * 暂存某天草稿（全量覆盖该天数据）
 * @param {string} sid
 * @param {string} date YYYY-MM-DD
 * @param {object[]} rows row() 产出的行数组
 * @param {string} [wbSpr] 外部审批人（可空）
 */
export async function saveDraft(sid, date, rows, wbSpr = '') {
  const byCat = { zcxm: [], jsxm: [], dlxm: [], ywxm: [], qtxm: [] };
  for (const r of rows) {
    if (!byCat[r.categoryName]) throw new Error(`未知分类: ${r.categoryName}`);
    byCat[r.categoryName].push(r);
  }
  const v = validateDay(rows);
  if (v.errs.length) throw new Error('本地校验失败:\n' + v.errs.join('\n'));
  const j = await callApi(sid, 'saveDraftsDatas', {
    xmData: byCat, date, wbSpr
  });
  return { resp: j, totalHours: v.totalHours };
}

/**
 * 正式提交某天（提交前必须用户确认——调用方负责把关，本模块不代替人审批）
 */
export async function submitDay(sid, date, rows, wbSpr = '') {
  const byCat = { zcxm: [], jsxm: [], dlxm: [], ywxm: [], qtxm: [] };
  for (const r of rows) byCat[r.categoryName].push(r);
  const j = await callApi(sid, 'submitFormDatas', { xmData: byCat, date, wbSpr });
  return j;
}

/** 回读某天状态与行明细 */
export async function queryDay(sid, date) {
  return callApi(sid, 'queryWorkingHoursDatas', { date }, { wrap: false });
}

// CLI 直跑：node bpm-write.mjs <save|submit|query> <date> [json文件]
// json 文件格式: [{category, taskType, taskName, normalHour, overtimeHour?, taskCode?, projecCode?, taskDescription?}]
// 注意：save/submit 必须带 --confirmed 才执行（人工确认闸门）
if (process.argv[1] && import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`) {
  const [, , action, date, jsonPath, flag] = process.argv;
  const sid = (await login()).sid;
  if (action === 'query') {
    console.log(JSON.stringify(await queryDay(sid, date), null, 1));
  } else if (action === 'save' || action === 'submit') {
    if (flag !== '--confirmed') {
      console.error(`[闸门] ${action} 属于写入操作，必须人工确认后加 --confirmed 执行`);
      process.exit(2);
    }
    const rows = JSON.parse(fs.readFileSync(jsonPath, 'utf8')).map(row);
    const v = validateDay(rows);
    if (v.errs.length) { console.error('[校验失败]', v.errs); process.exit(1); }
    const j = action === 'save'
      ? await saveDraft(sid, date, rows)
      : await submitDay(sid, date, rows);
    console.log(JSON.stringify(j, null, 1));
    const back = await queryDay(sid, date);
    console.log('[回读]', back.approvalStatus, '|', back.workingHours, 'h |', JSON.stringify(back.data));
  } else {
    console.error('用法: node bpm-write.mjs <save|submit|query> <date> [rows.json] [--confirmed]');
  }
}
