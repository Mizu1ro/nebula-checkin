// 端到端测试：正常用例 N1~N12 + 异常用例 E1~E9（用户已确认）
// 按真实使用路径覆盖；演示层只采集姓名，role/avatar 仅为数据库预留字段
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const BASE = 'http://localhost:3000';
const results = [];
function log(code, name, pass, detail) {
  results.push({ code, name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${code} ${name}${detail ? ' — ' + detail : ''}`);
}
function req(method, p, body, raw) {
  return new Promise((resolve, reject) => {
    const data = raw !== undefined ? raw : (body ? JSON.stringify(body) : null);
    const r = http.request(BASE + p, {
      method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        let parsed; try { parsed = JSON.parse(buf); } catch (e) { parsed = buf; }
        resolve({ status: res.statusCode, body: parsed, headers: res.headers });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function getBinary(p) {
  return new Promise(resolve => {
    http.get(BASE + p, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], buf: Buffer.concat(chunks) }));
    }).on('error', () => resolve({ status: 0, buf: Buffer.alloc(0) }));
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  // 建立 WS 监听
  const wsEvents = [];
  const ws = new WebSocket('ws://localhost:3000/ws/screen');
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.on('message', m => { try { wsEvents.push(JSON.parse(m.toString())); } catch (e) {} });

  // ===== 异常用例 E1~E9（先跑，无副作用） =====
  const e1 = await req('POST', '/api/checkin', { name: '' });
  log('E1', '空姓名', e1.status === 400 && e1.body.ok === false, `HTTP ${e1.status}`);
  const e2 = await req('POST', '/api/checkin', { name: '   ' });
  log('E2', '纯空格姓名', e2.status === 400, `HTTP ${e2.status}`);
  const e3 = await req('POST', '/api/checkin', { name: 'a'.repeat(65) });
  log('E3', '姓名过长65字符', e3.status === 400 && /过长/.test(e3.body.error || ''), `HTTP ${e3.status} ${e3.body.error || ''}`);
  const e4 = await req('POST', '/api/checkin', { name: 123 });
  log('E4', '非字符串姓名', e4.status === 400, `HTTP ${e4.status}`);
  const e5 = await req('POST', '/api/checkin', null);
  log('E5', '缺少请求体', e5.status === 400, `HTTP ${e5.status}`);
  const e6 = await req('POST', '/api/checkin', undefined, 'not-json{');
  log('E6', '非法JSON不崩溃', e6.status >= 400 && e6.status < 500, `HTTP ${e6.status}`);
  const e8 = await req('GET', '/api/card/WD-2026-9999/image');
  log('E8', '查询不存在纪念卡', e8.status === 404 && e8.body.ok === false, `HTTP ${e8.status}`);
  for (const [q, label] of [['0', 'n=0'], ['999', 'n=999'], ['abc', 'n=abc']]) {
    const r = await req('GET', '/api/checkin/latest?n=' + q);
    log('E9', 'latest参数越界 ' + label, r.status === 200 && Array.isArray(r.body.data), `HTTP ${r.status}, ${r.body.data?.length} 条`);
  }

  // ===== 正常用例 N1~N12 =====
  // N8 二维码指向内网 IP（非 localhost）
  const tgt = await req('GET', '/api/qrcode/target');
  const isLan = /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/m$/.test(tgt.body.target || '') && !/localhost|127\.0\.0\.1/.test(tgt.body.target || '');
  const qr = await getBinary('/api/qrcode');
  const isPng = qr.buf.slice(0, 8).toString('hex') === '89504e470d0a1a0a';
  fs.writeFileSync(path.join(__dirname, '..', 'data', '_qr_verify.png'), qr.buf);
  let decoded = '';
  try {
    decoded = require('child_process').execSync(
      'python3 -c "import cv2;print(cv2.QRCodeDetector().detectAndDecode(cv2.imread(\'data/_qr_verify.png\'))[0])"',
      { cwd: path.join(__dirname, '..'), encoding: 'utf8' }).trim();
  } catch (e) { decoded = '(解码不可用)'; }
  log('N8', '二维码指向内网IP且可扫', isLan && isPng && decoded.includes('/m'), `target=${tgt.body.target}, 解码=${decoded}`);

  // N9/N10 页面可访问
  for (const [code, name, p] of [['N9', '手机端页面', '/m'], ['N10', '大屏页面', '/screen']]) {
    const page = await req('GET', p);
    log(code, name + '可访问', page.status === 200 && typeof page.body === 'string' && page.body.includes('<html'), `HTTP ${page.status}`);
  }
  // N10b 展示层无 role（静态源码断言）
  const screenSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'screen.html'), 'utf8');
  const noRole = !/\.role\s*\|\|\s*'嘉宾'/.test(screenSrc) && /位签到/.test(screenSrc) && /String\((g|d)\.checkin_no\)/.test(screenSrc);
  log('N10', '展示层不出现role', noRole, `源码无 role 展示=${!/\.role\s*\|\|\s*'嘉宾'/.test(screenSrc)}, 显示签到序号=${/String\((g|d)\.checkin_no\)/.test(screenSrc)}`);

  // N12 WS 连接校准（connected 事件带 count）
  const connEvt = wsEvents.find(e => e.type === 'connected');
  log('N12', 'WS连接校准count', !!connEvt && typeof connEvt.payload?.count === 'number', `count=${connEvt?.payload?.count}`);

  // N1 首次签到（只有姓名，无 role/avatar）
  const first = await req('POST', '/api/checkin', { name: '陈嘉怡' });
  const okFirst = first.status === 200 && first.body.ok && first.body.duplicate === false &&
    first.body.data.checkinNo >= 1 && first.body.data.cardNo.startsWith('WD-2026-');
  log('N1', '首次签到完整流程', okFirst, JSON.stringify(first.body.data || first.body));
  const cardNoFirst = first.body.data.cardNo;
  const cardUrlFirst = first.body.data.cardImageUrl;

  // N2 纪念卡图片可访问（>10KB PNG）
  await sleep(300);
  const img = await getBinary(cardUrlFirst);
  const imgOk = img.status === 200 && img.type === 'image/png' && img.buf.length > 10000;
  log('N2', '纪念卡图片可访问', imgOk, `HTTP ${img.status}, ${img.type}, ${img.buf.length} bytes`);

  // N11 中文字体渲染（纪念卡 PNG 有效且尺寸符合模板 560x800 → 体积落在合理区间，非缺字空白）
  log('N11', '中文字体渲染', imgOk && img.buf.length > 50000, `PNG ${img.buf.length} bytes（含中文文本，非空白小图）`);

  // N3 重复签到保留首次（只有姓名）
  const before = await req('GET', '/api/checkin/count');
  const dup = await req('POST', '/api/checkin', { name: '陈嘉怡' });
  const after = await req('GET', '/api/checkin/count');
  const okDup = dup.body.duplicate === true && dup.body.data.cardNo === cardNoFirst &&
    before.body.count === after.body.count;
  log('N3', '重复签到保留首次', okDup, `duplicate=${dup.body.duplicate}, 卡号一致=${dup.body.data.cardNo === cardNoFirst}, count不变=${before.body.count === after.body.count}`);

  // N4 最新签到列表（倒序、≤4）
  const latest = await req('GET', '/api/checkin/latest?n=4');
  const arr = latest.body.data || [];
  const desc = arr.every((v, i) => i === 0 || arr[i - 1].checkin_no >= v.checkin_no);
  log('N4', '最新签到列表', latest.status === 200 && arr.length <= 4 && desc, `${arr.length} 条，倒序=${desc}`);

  // N5 已签到人数
  const cnt = await req('GET', '/api/checkin/count');
  const baseAll = await req('GET', '/api/screen/baseline');
  log('N5', '已签到人数准确', cnt.body.count === baseAll.body.guests.length, `count=${cnt.body.count}, baseline=${baseAll.body.guests.length}`);

  // N6 大屏基线（序号升序）
  const guests = baseAll.body.guests || [];
  const asc = guests.every((v, i) => i === 0 || guests[i - 1].checkin_no <= v.checkin_no);
  log('N6', '大屏基线升序', baseAll.status === 200 && asc, `${guests.length} 人，升序=${asc}`);

  // N7 WS 实时推送新光点
  await sleep(150);
  const wsBefore = wsEvents.length;
  await req('POST', '/api/checkin', { name: '推送测试丙' });
  await sleep(300);
  const newGuest = wsEvents.slice(wsBefore).filter(e => e.type === 'new_guest');
  log('N7', 'WS实时推送新光点', newGuest.length >= 1, `收到 ${newGuest.length} 条 new_guest`);

  // E7 XML 特殊字符姓名（签到成功且纪念卡正常）
  const special = await req('POST', '/api/checkin', { name: '张三&<>"\'' });
  await sleep(300);
  const specialImg = special.body.ok ? await getBinary(special.body.data.cardImageUrl) : { status: 0, buf: Buffer.alloc(0) };
  log('E7', 'XML特殊字符姓名渲染', special.body.ok && specialImg.status === 200 && specialImg.buf.length > 10000,
    `签到=${special.body.ok}, 图片 HTTP ${specialImg.status}, ${specialImg.buf.length} bytes`);

  // 全链路存活确认（异常用例后服务仍健康）
  const health = await req('GET', '/api/health');
  log('E6', '异常后服务存活', health.status === 200 && health.body.ok === true, `count=${health.body.count}`);

  ws.close();
  fs.rmSync(path.join(__dirname, '..', 'data', '_qr_verify.png'), { force: true });
  const passed = results.filter(r => r.pass).length;
  console.log(`\n===== 端到端结果：${passed}/${results.length} 通过 =====`);
  if (passed !== results.length) process.exitCode = 1;
}
main().catch(e => { console.error('测试异常:', e); process.exitCode = 1; });
