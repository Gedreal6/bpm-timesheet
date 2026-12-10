// BPM 工时登录模块：credentials.json → RSA 加密 → POST /r/jd → sid
// 纯 Node 实现，无需浏览器。凭据文件不入 git。
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 注意：项目目录名含中文，path.join 在该 Node 构建下会截断非 ASCII 段，故手动拼 URL 分隔符路径
const CRED_PATH = __dirname.replace(/\\/g, '/') + '/../references/credentials.json';

// rsa.pwd.public.js 里的 1024bit RSA 公钥（指数 10001）
const RSA_N = '8bcbceb956d3d6c0da8cd8847e50796eac0fb3d67d4901820fa85dcd8edbb30bd25966eb18223e1ace1308da181897df4559bf97cca6ae9a33a0baf6f53324334a385d2a7cbc186fb5070045080b6c948423e7ddcd795ac9eaa438317772f4a948409ecec92dfe222a10b4c327e8d0e494cc0aa42ebc786030a105da0637049d';

function rsaPwd(plain) {
  const der = Buffer.concat([
    Buffer.from('30819f300d06092a864886f70d010101050003818d0030818902818100', 'hex'),
    Buffer.from(RSA_N, 'hex'),
    Buffer.from('0203010001', 'hex')
  ]);
  const pubKey = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  return crypto.publicEncrypt(
    { key: pubKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(plain, 'utf8')
  ).toString('hex'); // 256 hex chars
}

/**
 * 登录拿 sid。每次调用都重新登录（sid 不缓存，全自动成本极低）。
 * @returns {Promise<{sid: string, userid: string}>}
 */
export async function login() {
  const cred = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'));
  if (!cred.userid || !cred.password || /填/.test(cred.userid)) {
    throw new Error('credentials.json 未填写完整');
  }
  const body = new URLSearchParams({
    userid: cred.userid,
    pwd: rsaPwd(cred.password),
    cmd: 'CLIENT_USER_LOGIN',
    deviceType: 'pc',
    pwdEncode: 'RSA',
    timeZone: '-8',
    loginUrl: 'http://bpm.baictech.com:8090/',
    sid: '',
    lang: 'zh_CN'
  });
  const r = await fetch('http://bpm.baictech.com:8090/r/jd', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  const j = await r.json();
  const sid = j?.data?.sid;
  if (!sid) throw new Error('登录失败: ' + JSON.stringify(j).slice(0, 200));
  return { sid, userid: cred.userid };
}

// CLI 直跑：node bpm-login.mjs → 打印登录结果（sid 脱敏显示）
if (process.argv[1] && import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`) {
  const { sid } = await login();
  console.log('login ok | sid:', sid.slice(0, 8) + '...');
}
