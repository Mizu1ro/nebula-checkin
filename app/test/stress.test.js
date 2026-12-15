// 活动前压测（用户确认：并发规模 20 人，不再提高）
// 按真实 HTTP 请求压测，覆盖 C1~C9 用例
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const BASE = 'http://localhost:3000';
const N = 20; // 并发人数（用户确认）
const CARDS_DIR = path.join(__dirname, '..', 'public', 'cards');
const results = [];
function log(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
}
function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const t0 = process.hrtime.bigint();
    const r = http.request(BASE + p, {
      method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        let parsed; try { parsed = JSON.parse(buf); } catch (e) { parsed = buf; }
        resolve({ status: res.statusCode, body: parsed, ms });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function pct(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  // 监听大屏 WS 推送（在压测签到前建立）
  const wsEvents = [];
  const ws = new WebSocket('ws://localhost:3000/ws/screen');
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.on('message', m => { try { wsEvents.push(JSON.parse(m.toString())); } catch (e) {} });

  const mem0 = (await req('GET', '/api/metrics')).body;

  // C1 基准单签到
  const base = await req('POST', '/api/checkin', { name: '基准_王一', role: '嘉宾' });
  log('C1 基准单签到', base.status === 200 && base.body.ok === true && base.body.duplicate === false,
    `${base.ms.toFixed(1)}ms, ${base.body.data && base.body.data.cardNo}`);

  // C2 并发 20 人（同一瞬间全部发出，最严苛）
  const names = Array.from({ length: N }, (_, i) => `压测嘉宾_${String(i + 1).padStart(2, '0')}`);
  const t0 = process.hrtime.bigint();
  const burst = await Promise.all(names.map(n => req('POST', '/api/checkin', { name: n, role: '嘉宾' })));
  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const times = burst.map(r => r.ms);
  const allOk = burst.every(r => r.status === 200 && r.body.ok && r.body.duplicate === false && r.body.data.cardImageUrl);
  log('C2 并发20人签到', allOk,
    `全部成功=${allOk}, 墙钟${wallMs.toFixed(1)}ms, P50=${pct(times, .5)}ms P95=${pct(times, .95)}ms max=${Math.max(...times).toFixed(1)}ms`);

  // C3 记录数准确（1 + 20 = 21）
  const cnt = (await req('GET', '/api/checkin/count')).body.count;
  log('C3 记录数准确', cnt === N + 1, `count=${cnt}（期望 ${N + 1}）`);

  // C4 编号连续唯一（WD-2026-0001 ~ 0021）
  const baseline = (await req('GET', '/api/screen/baseline')).body;
  const nos = baseline.guests.map(g => g.checkin_no).sort((a, b) => a - b);
  const continuous = nos.length === N + 1 && nos.every((v, i) => v === i + 1);
  const cardNos = baseline.guests.map(g => g.card_no);
  const uniqueCards = new Set(cardNos).size === cardNos.length;
  log('C4 编号连续唯一', continuous && uniqueCards,
    `checkin_no ${nos[0]}~${nos[nos.length - 1]} 连续=${continuous}, card_no 唯一=${uniqueCards}`);

  // C5 并发 20 同名幂等（仅 1 条成功，其余 duplicate）
  const cntBeforeDup = (await req('GET', '/api/checkin/count')).body.count;
  const dupBurst = await Promise.all(Array.from({ length: N }, () => req('POST', '/api/checkin', { name: '同一姓名_张同', role: '不同身份' })));
  const cntAfterDup = (await req('GET', '/api/checkin/count')).body.count;
  const dupCount = dupBurst.filter(r => r.body.duplicate === true).length;
  const firstCard = dupBurst.find(r => r.body.duplicate === false);
  const allReturnFirst = dupBurst.every(r => r.status === 200 &&
    r.body.data.cardNo === (firstCard && firstCard.body.data.cardNo));
  log('C5 并发20同名幂等', cntAfterDup - cntBeforeDup === 1 && dupCount === N - 1 && allReturnFirst,
    `新增记录=${cntAfterDup - cntBeforeDup}（期望1）, duplicate=${dupCount}/${N}, 均返回首次卡号=${allReturnFirst}`);

  // C6 图片完整性（数量=记录数，PNG头有效，字节>10KB）
  await sleep(300); // 等待最后的图片回写
  const pngs = fs.readdirSync(CARDS_DIR).filter(f => f.endsWith('.png'));
  let valid = 0, small = 0, badHeader = 0;
  for (const f of pngs) {
    const b = fs.readFileSync(path.join(CARDS_DIR, f));
    if (b.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') badHeader++;
    else if (b.length < 10000) small++;
    else valid++;
  }
  const expectCards = cntAfterDup;
  log('C6 图片完整落库', pngs.length === expectCards && valid === expectCards && badHeader === 0 && small === 0,
    `PNG数=${pngs.length}（期望${expectCards}）, 有效=${valid}, 头错误=${badHeader}, 过小=${small}`);

  // C7 WS 推送完整性（C1基准1 + C2并发20 + C5同名首次1 = N+2 条 new_guest；duplicate 不推送）
  await sleep(200);
  const newGuestEvents = wsEvents.filter(e => e.type === 'new_guest');
  const expectedWs = N + 2;
  const okWs = newGuestEvents.length === expectedWs;
  log('C7 WS推送完整性', okWs,
    `收到 ${newGuestEvents.length} 条 new_guest（期望 ${expectedWs}），无丢失=${okWs}`);

  // C8 混合负载：签到与查询并发，验证无阻塞超时
  const mixed = await Promise.all([
    ...Array.from({ length: 10 }, (_, i) => req('POST', '/api/checkin', { name: `混合嘉宾_${i}`, role: '嘉宾' })),
    ...Array.from({ length: 10 }, () => req('GET', '/api/checkin/latest?n=4')),
    ...Array.from({ length: 10 }, () => req('GET', '/api/checkin/count'))
  ]);
  const mixedOk = mixed.every(r => r.status === 200);
  const slowest = Math.max(...mixed.map(r => r.ms));
  log('C8 混合负载无阻塞', mixedOk, `30 请求(10签到+20查询)全200=${mixedOk}, 最慢=${slowest.toFixed(1)}ms`);

  // C9 资源占用：压测前后对比内存，进程存活
  const mem1 = (await req('GET', '/api/metrics')).body;
  const rssGrow = (mem1.rssMB - mem0.rssMB).toFixed(1);
  const heapGrow = (mem1.heapMB - mem0.heapMB).toFixed(1);
  log('C9 资源占用稳定', mem1.ok === true && mem1.rssMB < 512,
    `RSS ${mem0.rssMB}→${mem1.rssMB}MB(+${rssGrow}), Heap ${mem0.heapMB}→${mem1.heapMB}MB(+${heapGrow}), 运行${mem1.uptime.toFixed(0)}s`);

  ws.close();
  const passed = results.filter(r => r.pass).length;
  console.log(`\n===== 压测结果：${passed}/${results.length} 通过（并发规模 ${N}）=====`);
  console.log(`最终签到数：${(await req('GET', '/api/checkin/count')).body.count}`);
  if (passed !== results.length) process.exitCode = 1;
}
main().catch(e => { console.error('压测异常:', e); process.exitCode = 1; });
