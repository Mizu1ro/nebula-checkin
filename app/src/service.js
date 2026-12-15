// 签到服务层：重复判定、事务、编号生成、图片生成、失败重试、WS 推送
const fs = require('fs');
const path = require('path');
const { EVENT, PATHS, CARD_RETRY } = require('./config');
const db = require('./db');
const { generateCard } = require('./card');

// 把 DB 行转换为 API 响应 data（含图片 URL，未生成时回退到图片接口）
// 展示口径（BR-0）：只返回姓名/序号/时间/编号/图片；role/avatar 为数据库预留字段，不对外返回
function toResponseData(row) {
  return {
    name: row.name,
    checkinNo: row.checkin_no,
    checkinTime: row.checkin_time,
    cardNo: row.card_no,
    cardImageUrl: row.card_image_status === 1 && row.card_image_path
      ? row.card_image_path
      : `/api/card/${row.card_no}/image`
  };
}

// ---------- 失败日志（JSONL 追加，供人工后续处理） ----------
function appendFailureLog(row, attempts, lastError) {
  const entry = {
    time: new Date().toISOString(),
    cardNo: row.card_no,
    name: row.name,
    checkinNo: row.checkin_no,
    attempts,
    lastError: String(lastError || ''),
    // 处理建议：修复根因后调用 POST /api/admin/card/retry 补生成
    hint: 'POST /api/admin/card/retry {cardNo:"' + row.card_no + '"}'
  };
  try {
    fs.mkdirSync(PATHS.dataDir, { recursive: true });
    fs.appendFileSync(PATHS.failureLogFile, JSON.stringify(entry) + '\n', 'utf8');
  } catch (e) {
    console.error('[card] 失败日志写入失败:', e.message);
  }
}

// 读取失败日志（供人工接口核对），返回结构化数组
function readFailureLog() {
  try {
    if (!fs.existsSync(PATHS.failureLogFile)) return [];
    return fs.readFileSync(PATHS.failureLogFile, 'utf8')
      .split('\n').map(l => l.trim()).filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch (e) { return { raw: l }; } });
  } catch (e) {
    return [];
  }
}

/**
 * 尝试生成一张纪念卡（首次 / 自动重试 / 人工补生成 共用）
 * 成功：status=1、清错误、返回 { ok:true, imagePath }
 * 失败：attempts+1、status=2；达到上限则 status=3 并写日志
 * 返回 { ok:false, exhausted, attempts, error }
 */
// 演练钩子：CARD_FAIL_FIRST_N=2 表示每张卡前 2 次尝试失败，第 3 次自动成功（验证自动自愈）
const FAIL_FIRST_N = parseInt(process.env.CARD_FAIL_FIRST_N || '0', 10) || 0;

function tryGenerateCard(row) {
  try {
    if ((row.card_attempts || 0) < FAIL_FIRST_N) {
      throw new Error(`[演练注入] 前 ${FAIL_FIRST_N} 次渲染模拟失败（第 ${(row.card_attempts || 0) + 1} 次）`);
    }
    const imagePath = generateCard({
      name: row.name, checkinNo: row.checkin_no, cardNo: row.card_no
    });
    db.updateCardImage(row.card_no, imagePath, 1);
    db.exportJsonMirror();   // 同步 JSON 镜像（卡片状态→成功）
    return { ok: true, imagePath };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    // 当前已尝试次数 = 旧的 attempts + 1
    const attempts = (row.card_attempts || 0) + 1;
    const exhausted = attempts >= CARD_RETRY.maxAttempts;
    db.recordCardFailure(row.card_no, msg, 2);
    db.exportJsonMirror();   // 同步 JSON 镜像（卡片状态→待重试）
    if (exhausted) {
      db.markCardExhausted(row.card_no);
      db.exportJsonMirror();   // 同步 JSON 镜像（卡片状态→耗尽）
      appendFailureLog(row, attempts, msg);
      console.error(`[card] ${row.card_no} 重试 ${attempts} 次仍失败，已记录到失败日志，等待人工处理`);
    }
    return { ok: false, exhausted, attempts, error: msg };
  }
}

/**
 * 提交签到
 * 返回 { ok, duplicate, data, isNew }
 */
function checkin({ name }) {
  // BR-2：已存在 → 返回首次记录，不写库、不推送、不重生成图片
  const existing = db.findByName(name);
  if (existing) {
    return { ok: true, duplicate: true, data: toResponseData(existing), isNew: false };
  }

  // 事务内分配序号 + 插入（唯一约束兜底并发）
  const checkinTime = db.now();
  const year = EVENT.year;
  let inserted = false;
  let cardNo;
  let checkinNo;

  try {
    db.db.exec('BEGIN IMMEDIATE');
    // 再次校验（并发下另一个请求可能已插入）
    if (db.findByName(name)) {
      db.db.exec('ROLLBACK');
      const first = db.findByName(name);
      return { ok: true, duplicate: true, data: toResponseData(first), isNew: false };
    }
    checkinNo = db.maxCheckinNo() + 1;
    cardNo = `WD-${year}-${String(checkinNo).padStart(4, '0')}`;
    // 现场只采集姓名；role/avatar 保持数据库预留字段（NULL）
    db.insertGuest({ name, avatar: null, role: null, checkinNo, checkinTime, cardNo });
    db.db.exec('COMMIT');
    inserted = true;
    db.exportJsonMirror();   // 同步 JSON 镜像
  } catch (e) {
    try { db.db.exec('ROLLBACK'); } catch (_) {}
    // 唯一约束冲突：并发同名，改查首次记录返回
    if (String(e.message).includes('UNIQUE constraint failed')) {
      const first = db.findByName(name);
      if (first) return { ok: true, duplicate: true, data: toResponseData(first), isNew: false };
    }
    throw e;
  }

  if (!inserted) throw new Error('签到写入失败');

  // 首次图片生成（与信息落库解耦，失败进入自动重试队列）
  const rowForGen = { name, checkin_no: checkinNo, card_no: cardNo, card_attempts: 0 };
  const gen = tryGenerateCard(rowForGen);
  const imagePath = gen.ok ? gen.imagePath : null;
  if (!gen.ok && !gen.exhausted) {
    console.warn(`[card] ${cardNo} 首次生成失败，进入自动重试（第 ${gen.attempts}/${CARD_RETRY.maxAttempts} 次）`);
  }

  const row = db.findByName(name);
  const data = toResponseData(row);
  if (imagePath) data.cardImageUrl = imagePath;

  // 广播新光点事件（由 server 注入的回调）
  return { ok: true, duplicate: false, data, isNew: true, broadcast: {
    name, checkinNo, cardNo, cardImageUrl: data.cardImageUrl
  } };
}

// 纪念卡图片是否存在
function cardImagePath(cardNo) {
  const row = db.db.prepare('SELECT card_image_path, card_image_status, card_attempts, card_last_error FROM guest WHERE card_no = ?').get(cardNo);
  return row;
}

// ---------- 自动重试 worker：定时扫描 status=2 且未达上限的卡片 ----------
let retryTimer = null;
function startRetryWorker() {
  if (retryTimer) return retryTimer;
  retryTimer = setInterval(() => {
    try {
      const rows = db.retryableCards(CARD_RETRY.maxAttempts);
      for (const row of rows) {
        // 重新取最新记录，避免 attempts 过期
        const fresh = db.findByCardNo(row.card_no);
        if (!fresh) continue;
        const res = tryGenerateCard(fresh);
        if (res.ok) {
          console.log(`[card] ${row.card_no} 自动重试成功（第 ${(fresh.card_attempts || 0) + 1} 次）`);
        }
      }
    } catch (e) {
      console.error('[card] 重试 worker 异常:', e.message);
    }
  }, CARD_RETRY.intervalMs);
  // 不阻止进程退出
  if (retryTimer.unref) retryTimer.unref();
  return retryTimer;
}
function stopRetryWorker() {
  if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
}

// ---------- 运维：清空数据库 / 清空电子纪念卡（破坏性，鉴权在 server 层） ----------

// 删除 cards/ 下所有纪念卡图片，返回删除数量与失败明细
function deleteCardFiles() {
  let removed = 0;
  const failed = [];
  let names = [];
  try { names = fs.readdirSync(PATHS.cardsDir); } catch (e) { return { removed, failed }; }
  for (const f of names) {
    if (!/\.(png|jpe?g|webp)$/i.test(f)) continue;
    try { fs.unlinkSync(path.join(PATHS.cardsDir, f)); removed++; }
    catch (e) { failed.push({ file: f, error: e.message }); }
  }
  return { removed, failed };
}

// 清空失败日志（已随记录/卡片一并作废）
function clearFailureLog() {
  try {
    if (!fs.existsSync(PATHS.failureLogFile)) return false;
    fs.unlinkSync(PATHS.failureLogFile);
    return true;
  } catch (e) {
    console.error('[card] 失败日志删除失败:', e.message);
    return false;
  }
}

/**
 * 清空数据库（现场重开一场用）
 * withCards=true 时同时清空纪念卡图片与失败日志（推荐，保持库表与磁盘一致）
 * 返回 { removedGuests, removedCardFiles, failedFiles, failureLogCleared, count }
 */
function clearDatabase({ withCards = false } = {}) {
  const removedGuests = db.clearGuests();
  const logCleared = clearFailureLog();
  const cards = withCards ? deleteCardFiles() : { removed: 0, failed: [] };
  db.exportJsonMirror();   // 同步 JSON 镜像
  return {
    removedGuests,
    removedCardFiles: cards.removed,
    failedFiles: cards.failed,
    failureLogCleared: logCleared,
    count: db.count()
  };
}

/**
 * 仅清空电子纪念卡（签到记录保留）
 * 删除 PNG + 状态回"未生成"；嘉宾再次提交同名会按需重新生成
 * 返回 { resetRecords, removedCardFiles, failedFiles, failureLogCleared, count }
 */
function clearCards() {
  const resetRecords = db.resetCardImageState();
  const cards = deleteCardFiles();
  const logCleared = clearFailureLog();
  db.exportJsonMirror();   // 同步 JSON 镜像（状态已回"未生成"）
  return {
    resetRecords,
    removedCardFiles: cards.removed,
    failedFiles: cards.failed,
    failureLogCleared: logCleared,
    count: db.count()
  };
}

// ---------- 人工接口：列出失败卡片 + 失败日志 ----------
function failedCards() {
  return { cards: db.failedCards(), log: readFailureLog() };
}

// ---------- 人工接口：手动补生成（立即尝试一次，不重复刷失败日志） ----------
function manualRetry(cardNo) {
  const row = db.findByCardNo(cardNo);
  if (!row) return { ok: false, error: '纪念卡不存在', cardNo };
  // 直接尝试渲染，不走 tryGenerateCard 的计数/写日志逻辑
  try {
    const imagePath = generateCard({
      name: row.name, checkinNo: row.checkin_no, cardNo: row.card_no
    });
    db.updateCardImage(cardNo, imagePath, 1);
    db.exportJsonMirror();   // 同步 JSON 镜像
    return { ok: true, cardNo, imagePath };
  } catch (e) {
    // 失败维持既有耗尽态（若原本 status=3 不再改动），不追加日志，交由人工修复根因后重试
    const msg = e && e.message ? e.message : String(e);
    return { ok: false, cardNo, error: msg, exhausted: true,
      hint: '修复根因（字体/磁盘/权限）后重试：POST /api/admin/card/retry' };
  }
}

module.exports = {
  checkin, toResponseData, cardImagePath,
  startRetryWorker, stopRetryWorker, failedCards, manualRetry,
  tryGenerateCard, appendFailureLog, readFailureLog,
  clearDatabase, clearCards
};
