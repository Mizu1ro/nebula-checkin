// 数据星云签到系统 · 单机服务
// express 静态托管 + 签到 API + WebSocket 实时推送
const http = require('http');
const path = require('path');
const fs = require('fs');
const express = require('express');
const { WebSocketServer } = require('ws');
const { PORT, PATHS, PUBLIC_BASE_URL, LAN_IP, LAN_NIC,
  APP_VERSION, APP_VERSION_DATE, APP_ARCHIVE_DIR } = require('./config');
const QRCode = require('qrcode');
const db = require('./db');
const service = require('./service');

const app = express();
app.use(express.json({ limit: '64kb' }));

// ---------- 静态资源 ----------
app.use(express.static(PATHS.publicDir));

// ---------- 版本（代码与归档文档一一对应） ----------
app.get('/api/version', (req, res) => {
  res.json({ ok: true, version: APP_VERSION, versionDate: APP_VERSION_DATE,
    archiveDir: APP_ARCHIVE_DIR, entry: 'app/src/config.js' });
});

// ---------- 健康检查 ----------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString(), count: db.count() });
});

// ---------- 资源指标（压测/现场观察用） ----------
app.get('/api/metrics', (req, res) => {
  const m = process.memoryUsage();
  res.json({ ok: true, uptime: process.uptime(), count: db.count(),
    rssMB: +(m.rss / 1048576).toFixed(1), heapMB: +(m.heapUsed / 1048576).toFixed(1) });
});

// ---------- POST /api/checkin ----------
app.post('/api/checkin', (req, res) => {
  // 现场只采集姓名（FR-2/BR-0）：role/avatar 不接收、不入库、不返回
  let name = req.body && req.body.name;
  // 校验：非空、去空格、长度（BR-1/FR-2）
  name = typeof name === 'string' ? name.trim() : '';
  if (!name) {
    return res.status(400).json({ ok: false, error: '姓名不能为空' });
  }
  if (name.length > 64) {
    return res.status(400).json({ ok: false, error: '姓名过长（最多64字符）' });
  }

  try {
    const result = service.checkin({ name });
    // 首次签到：广播新光点给所有大屏（运行期走 WS，不轮询）
    if (result.isNew && result.broadcast) {
      broadcast({ type: 'new_guest', payload: result.broadcast });
    }
    res.json({ ok: result.ok, duplicate: result.duplicate, data: result.data });
  } catch (e) {
    console.error('[checkin] 错误:', e);
    res.status(500).json({ ok: false, error: '签到失败，请重试' });
  }
});

// ---------- GET /api/checkin/latest?n=4 ----------
app.get('/api/checkin/latest', (req, res) => {
  const n = Math.min(Math.max(parseInt(req.query.n, 10) || 4, 1), 50);
  res.json({ ok: true, data: db.latest(n) });
});

// ---------- GET /api/checkin/count ----------
app.get('/api/checkin/count', (req, res) => {
  res.json({ ok: true, count: db.count() });
});

// ---------- 大屏初始化基线：全部嘉宾（恢复鼎形光点） ----------
app.get('/api/screen/baseline', (req, res) => {
  res.json({ ok: true, guests: db.allForScreen(), count: db.count() });
});

// ---------- GET /api/card/:cardNo/image ----------
app.get('/api/card/:cardNo/image', (req, res) => {
  const cardNo = req.params.cardNo;
  let info = service.cardImagePath(cardNo);
  if (!info) return res.status(404).json({ ok: false, error: '纪念卡不存在' });

  const cardFile = () => path.join(PATHS.cardsDir, path.basename(info.card_image_path || ''));
  // 已生成且文件在盘上 → 直接返回
  if (info.card_image_status === 1 && info.card_image_path && fs.existsSync(cardFile())) {
    return res.sendFile(cardFile());
  }
  // 未生成（0）或"标记成功但文件已被清掉" → 按需补生成一次（清空纪念卡后再次访问走这里）
  if (info.card_image_status === 0 || info.card_image_status === 1) {
    const row = db.findByCardNo(cardNo);
    const gen = service.tryGenerateCard(row);
    info = service.cardImagePath(cardNo);
    if (gen.ok && info && info.card_image_path && fs.existsSync(cardFile())) {
      return res.sendFile(cardFile());
    }
  }
  // 状态语义：2=重试中 → 202 让前端继续轮询；3=重试耗尽待人工 → 410 明确失败
  if (info && info.card_image_status === 3) {
    return res.status(410).json({ ok: false, status: 3, attempts: info.card_attempts,
      error: '纪念卡生成失败，已记录待人工处理', lastError: info.card_last_error });
  }
  res.status(202).json({ ok: false, status: info ? info.card_image_status : 0,
    attempts: info ? info.card_attempts : 0, error: '图片生成中或重试中' });
});

// ---------- 纪念卡失败处理（人工接口） ----------
// GET /api/admin/card/failures —— 列出失败卡片(status=2/3)与失败日志
app.get('/api/admin/card/failures', (req, res) => {
  res.json({ ok: true, ...service.failedCards() });
});

// POST /api/admin/card/retry —— 手动补生成单张卡（修复根因后调用）
// body: { cardNo: "WD-2026-0001" }
app.post('/api/admin/card/retry', (req, res) => {
  const cardNo = typeof req.body?.cardNo === 'string' ? req.body.cardNo.trim() : '';
  if (!cardNo) return res.status(400).json({ ok: false, error: '缺少 cardNo' });
  try {
    const result = service.manualRetry(cardNo);
    if (!result.ok) return res.status(200).json(result); // 返回 ok=false + 原因，不 5xx
    // 补生成成功，向大屏推送一次卡片刷新（若大屏正展示该卡）
    broadcast({ type: 'card_fixed', payload: { cardNo, cardImageUrl: result.imagePath } });
    res.json(result);
  } catch (e) {
    console.error('[admin] 手动补生成异常:', e);
    res.status(500).json({ ok: false, error: '补生成失败', detail: e.message });
  }
});

// ---------- 运维接口：鉴权 + 清空数据库 / 清空电子纪念卡 ----------
// 破坏性接口统一要求 confirm=CLEAR（防误触发）；若设置 ADMIN_TOKEN 环境变量，还须带 x-admin-token 头
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();

function denyAdmin(req, res) {
  const confirm = String((req.body && req.body.confirm) || req.query.confirm || '');
  if (confirm.toUpperCase() !== 'CLEAR') {
    res.status(400).json({ ok: false,
      error: '缺少确认参数：请求体需包含 {"confirm":"CLEAR"}（破坏性操作，防止误触发）' });
    return true;
  }
  if (ADMIN_TOKEN && (req.get('x-admin-token') || '') !== ADMIN_TOKEN) {
    res.status(403).json({ ok: false, error: '管理员令牌不正确（需 x-admin-token 头）' });
    return true;
  }
  return false;
}

// GET /api/admin/status —— 清空前后的核对（人数 / 卡片文件数 / 失败卡与日志条数）
app.get('/api/admin/status', (req, res) => {
  let cardFiles = [];
  try { cardFiles = fs.readdirSync(PATHS.cardsDir).filter(f => /\.(png|jpe?g|webp)$/i.test(f)); } catch (e) {}
  const failures = service.failedCards();
  res.json({ ok: true, count: db.count(), cardFiles: cardFiles.length,
    failureCards: failures.cards.length, failureLogLines: failures.log.length,
    tokenRequired: !!ADMIN_TOKEN, cardsDir: PATHS.cardsDir, dataDir: PATHS.dataDir });
});

// POST /api/admin/reset —— 清空数据库（重开一场）
// body: { confirm: "CLEAR", cards: true }  cards=true 时同时清空纪念卡图片与失败日志
app.post('/api/admin/reset', (req, res) => {
  if (denyAdmin(req, res)) return;
  try {
    const withCards = req.body.cards === true || req.query.cards === '1' || req.query.cards === 'true';
    const result = service.clearDatabase({ withCards });
    // 通知所有大屏归零（清光点/榜单/纪念卡），无需刷新页面
    broadcast({ type: 'reset', payload: { count: 0, cards: withCards } });
    console.log('[admin] 已清空数据库:', JSON.stringify(result));
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[admin] 清空数据库失败:', e);
    res.status(500).json({ ok: false, error: '清空数据库失败', detail: e.message });
  }
});

// POST /api/admin/cards/clear —— 仅清空电子纪念卡（签到记录保留，再次提交同名会重新生成）
app.post('/api/admin/cards/clear', (req, res) => {
  if (denyAdmin(req, res)) return;
  try {
    const result = service.clearCards();
    broadcast({ type: 'cards_cleared', payload: { at: new Date().toISOString() } });
    console.log('[admin] 已清空电子纪念卡:', JSON.stringify(result));
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[admin] 清空纪念卡失败:', e);
    res.status(500).json({ ok: false, error: '清空纪念卡失败', detail: e.message });
  }
});

// ---------- 静态托管 cards/ ----------
app.use('/cards', express.static(PATHS.cardsDir));

// ---------- 二维码目标地址（本机内网 IP，非 localhost/127.0.0.1） ----------
// 优先级：PUBLIC_BASE_URL 手动覆盖 > 自动探测的内网 IP > 请求 Host 兜底
function qrTarget(req) {
  let base = (PUBLIC_BASE_URL || '').trim();
  if (base) return base.replace(/\/$/, '') + '/m';
  if (LAN_IP) return `http://${LAN_IP}:${PORT}/m`;
  const proto = req ? (req.get('x-forwarded-proto') || req.protocol || 'http') : 'http';
  const host = req ? req.get('host') : `localhost:${PORT}`;
  return proto + '://' + host + '/m';
}

// ---------- GET /api/qrcode 真实可扫二维码（指向签到页 /m） ----------
app.get('/api/qrcode', async (req, res) => {
  const target = qrTarget(req);
  try {
    const png = await QRCode.toBuffer(target, {
      width: 240, margin: 1,
      color: { dark: '#06101fff', light: '#ffffffff' },
      errorCorrectionLevel: 'M'
    });
    res.type('image/png').set('Cache-Control', 'no-store').send(png);
  } catch (e) {
    console.error('[qrcode] 生成失败:', e);
    res.status(500).json({ ok: false, error: '二维码生成失败' });
  }
});

// 供测试/核对：返回二维码实际指向地址
app.get('/api/qrcode/target', (req, res) => {
  res.json({ ok: true, target: qrTarget(req), source: PUBLIC_BASE_URL ? 'PUBLIC_BASE_URL' : (LAN_IP ? 'LAN_IP(' + LAN_NIC + ')' : 'request-host') });
});

// ---------- 大屏 / 手机端页面 ----------
app.get('/', (req, res) => res.sendFile(path.join(PATHS.publicDir, 'screen.html')));
app.get('/screen', (req, res) => res.sendFile(path.join(PATHS.publicDir, 'screen.html')));
app.get('/m', (req, res) => res.sendFile(path.join(PATHS.publicDir, 'mobile.html')));

// ---------- 统一错误响应（保持 JSON，非法 JSON 请求体返回 400） ----------
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ ok: false, error: '请求体不是合法 JSON' });
  }
  console.error('[server] 未捕获异常:', err);
  res.status(500).json({ ok: false, error: '服务异常' });
});

// ---------- HTTP + WebSocket ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws/screen' });

function broadcast(msg) {
  const text = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      try { client.send(text); } catch (e) { /* ignore */ }
    }
  }
}

wss.on('connection', (ws) => {
  console.log('[ws] 大屏已连接，当前客户端数:', wss.clients.size);
  // 连接时推送当前计数（用于校准）
  ws.send(JSON.stringify({ type: 'connected', payload: { count: db.count() } }));
  ws.on('close', () => console.log('[ws] 大屏断开，剩余:', wss.clients.size));
});

server.listen(PORT, () => {
  // 启动纪念卡失败自动重试 worker（扫描 status=2 且未达上限的卡片）
  service.startRetryWorker();
  console.log(`========================================`);
  console.log(`数据星云签到系统 ${APP_VERSION} 已启动（归档 ${APP_ARCHIVE_DIR}，${APP_VERSION_DATE}）`);
  console.log(`本机访问:   http://localhost:${PORT}/`);
  console.log(`大屏:       http://localhost:${PORT}/screen`);
  console.log(`手机签到:   http://localhost:${PORT}/m`);
  console.log(`本机内网IP: ${LAN_IP || '(未探测到)'}  [${LAN_NIC}]`);
  console.log(`二维码指向: ${qrTarget()}`);
  console.log(`已签到:     ${db.count()} 人`);
  const pending = service.failedCards().cards.length;
  console.log(`失败待处理: ${pending} 张（自动重试中/待人工，详见 /api/admin/card/failures）`);
  console.log(`========================================`);
});
