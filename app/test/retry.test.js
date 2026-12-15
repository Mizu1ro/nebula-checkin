// 纪念卡失败重试链路测试（方案A）：故障注入 → 3次耗尽 → 写日志 → 人工补生成 → 自动自愈
// 自行拉起带故障环境变量的服务（端口 3001），测完自动停止，不影响主服务
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 3001;
const BASE = `http://localhost:${PORT}`;
const APP = path.join(__dirname, '..');
const CARDS = path.join(APP, 'public', 'cards');
const TEST_DATA = path.join(APP, 'data', '_retry');       // 独立数据目录，避免与主服务争用 db
const LOG = path.join(TEST_DATA, 'card-failures.log');
const DB = path.join(TEST_DATA, 'checkin.db');
const results = [];
function log(code, name, pass, detail) {
  results.push({ pass });
  console.log(`${pass ? '✅' : '❌'} ${code} ${name}${detail ? ' — ' + detail : ''}`);
}
function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(BASE + p, { method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, res => {
      let buf = ''; res.on('data', c => buf += c);
      res.on('end', () => { let b; try { b = JSON.parse(buf); } catch (e) { b = buf; } resolve({ status: res.statusCode, body: b }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function clean() {
  if (fs.existsSync(TEST_DATA)) fs.rmSync(TEST_DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (fs.existsSync(CARDS)) for (const f of fs.readdirSync(CARDS)) if (f.endsWith('.png')) fs.rmSync(path.join(CARDS, f), { force: true });
}
function startServer(env) {
  const child = spawn(process.execPath, ['--no-warnings', '--experimental-sqlite', 'src/server.js'], {
    cwd: APP, env: { ...process.env, PORT: String(PORT), DATA_DIR: TEST_DATA, ...env }, stdio: ['ignore', 'pipe', 'pipe']
  });
  child._logs = '';
  child.stdout.on('data', d => child._logs += d.toString());
  child.stderr.on('data', d => child._logs += d.toString());
  return child;
}
async function waitReady(child) {
  for (let i = 0; i < 30; i++) {
    try { const r = await req('GET', '/api/health'); if (r.status === 200) return; } catch (e) {}
    await sleep(200);
  }
  throw new Error('服务启动超时:\n' + child._logs);
}
function stop(child) { return new Promise(res => { child.once('exit', res); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 1500); }); }

async function main() {
  clean();

  // ---- 场景1：始终失败 → 3次耗尽 → 写日志 → 人工接口可查 ----
  let child = startServer({ CARD_FAIL_NAMES: '故障嘉宾' });
  await waitReady(child);
  const sign = await req('POST', '/api/checkin', { name: '故障嘉宾' });
  log('S1-1', '故障下签到信息仍落库', sign.status === 200 && sign.body.ok === true, `cardNo=${sign.body.data?.cardNo}`);
  const cardNo = sign.body.data.cardNo;
  await sleep(4500); // 等 worker 重试至耗尽（间隔1.5s × 2）
  const exhausted = await req('GET', `/api/card/${cardNo}/image`);
  log('S1-2', '耗尽后返回410', exhausted.status === 410 && exhausted.body.status === 3, `HTTP ${exhausted.status}, attempts=${exhausted.body.attempts}`);
  const logExists = fs.existsSync(LOG);
  const logLines = logExists ? fs.readFileSync(LOG, 'utf8').trim().split('\n') : [];
  log('S1-3', '失败日志新文件已写入', logExists && logLines.length === 1 && JSON.parse(logLines[0]).cardNo === cardNo,
    `${LOG}, ${logLines.length} 条`);
  const list = await req('GET', '/api/admin/card/failures');
  log('S1-4', '人工接口列出失败卡片', list.body.ok && list.body.cards.length === 1 && list.body.log.length === 1,
    `cards=${list.body.cards.length}, log=${list.body.log.length}`);
  await stop(child);

  // ---- 场景2：故障移除 → 人工补生成成功 → 图片可访问 ----
  child = startServer({});
  await waitReady(child);
  const manual = await req('POST', '/api/admin/card/retry', { cardNo });
  log('S2-1', '人工补生成成功', manual.body.ok === true && !!manual.body.imagePath, `imagePath=${manual.body.imagePath}`);
  const img = await new Promise(resolve => {
    http.get(BASE + `/api/card/${cardNo}/image`, res => {
      const c = []; res.on('data', x => c.push(x));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], size: Buffer.concat(c).length }));
    }).on('error', () => resolve({ status: 0 }));
  });
  log('S2-2', '补生成后图片可访问', img.status === 200 && img.type === 'image/png' && img.size > 10000,
    `HTTP ${img.status}, ${img.size} bytes`);
  await stop(child);

  // ---- 场景3：前2次失败 → worker 自动重试第3次自愈（无需人工） ----
  clean();
  child = startServer({ CARD_FAIL_FIRST_N: '2' });
  await waitReady(child);
  const s3 = await req('POST', '/api/checkin', { name: '自愈嘉宾' });
  const c3 = s3.body.data.cardNo;
  await sleep(5000); // 等 worker 自动重试到第3次成功
  const healed = await new Promise(resolve => {
    http.get(BASE + `/api/card/${c3}/image`, res => {
      const c = []; res.on('data', x => c.push(x));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], size: Buffer.concat(c).length }));
    }).on('error', () => resolve({ status: 0 }));
  });
  log('S3-1', 'worker自动重试自愈成功', healed.status === 200 && healed.type === 'image/png' && healed.size > 10000,
    `HTTP ${healed.status}, ${healed.size} bytes`);
  log('S3-2', '未耗尽不写失败日志', !fs.existsSync(LOG), `日志存在=${fs.existsSync(LOG)}`);
  await stop(child);

  clean();
  const passed = results.filter(r => r.pass).length;
  console.log(`\n===== 重试链路结果：${passed}/${results.length} 通过 =====`);
  if (passed !== results.length) process.exitCode = 1;
}
main().catch(e => { console.error('重试测试异常:', e); process.exitCode = 1; });
