// 数据层：Node 内置 node:sqlite（DatabaseSync），零外部依赖
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { PATHS } = require('./config');

fs.mkdirSync(PATHS.dataDir, { recursive: true });

const db = new DatabaseSync(PATHS.dbFile);

// WAL 提升并发读写；busy_timeout 避免瞬时锁冲突
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');

// schema：guest 表，uk_name 唯一索引是重复签到逻辑核心（BR-1/BR-2/NFR-1）
db.exec(`
CREATE TABLE IF NOT EXISTS guest (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              VARCHAR(64)  NOT NULL UNIQUE,
  avatar            VARCHAR(255),
  role              VARCHAR(64),
  checkin_no        INTEGER      NOT NULL,
  checkin_time      VARCHAR(32)  NOT NULL,
  card_no           VARCHAR(32)  NOT NULL UNIQUE,
  card_image_path   VARCHAR(255),
  card_image_status INTEGER      NOT NULL DEFAULT 0,
  card_attempts     INTEGER      NOT NULL DEFAULT 0,
  card_last_error   VARCHAR(500),
  created_at        VARCHAR(32)  NOT NULL,
  updated_at        VARCHAR(32)  NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guest_checkin_no ON guest(checkin_no);
`);

// 幂等迁移：为旧库补齐重试相关字段（card_image_status: 0未生成 1成功 2失败待重试 3失败已耗尽）
const columns = db.prepare('PRAGMA table_info(guest)').all().map(c => c.name);
if (!columns.includes('card_attempts')) {
  db.exec('ALTER TABLE guest ADD COLUMN card_attempts INTEGER NOT NULL DEFAULT 0');
}
if (!columns.includes('card_last_error')) {
  db.exec('ALTER TABLE guest ADD COLUMN card_last_error VARCHAR(500)');
}

const now = () => new Date().toISOString();

// 按姓名查询（命中 uk_name）
function findByName(name) {
  const row = db.prepare('SELECT * FROM guest WHERE name = ?').get(name);
  return row || null;
}

// 当前最大签到序号
function maxCheckinNo() {
  const row = db.prepare('SELECT MAX(checkin_no) AS m FROM guest').get();
  return row && row.m != null ? row.m : 0;
}

// 插入嘉宾（唯一约束兜底并发）
function insertGuest({ name, avatar, role, checkinNo, checkinTime, cardNo }) {
  const t = now();
  const info = db.prepare(`
    INSERT INTO guest (name, avatar, role, checkin_no, checkin_time, card_no, card_image_path, card_image_status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
  `).run(name, avatar || null, role || null, checkinNo, checkinTime, cardNo, t, t);
  return info.lastInsertRowid;
}

// 回写图片路径与状态（成功时清除错误、保留尝试次数）
function updateCardImage(cardNo, imagePath, status) {
  db.prepare(`
    UPDATE guest SET card_image_path = ?, card_image_status = ?, card_last_error = NULL, updated_at = ? WHERE card_no = ?
  `).run(imagePath, status, now(), cardNo);
}

// 记录一次图片生成失败：尝试次数 +1，写入最近错误
function recordCardFailure(cardNo, error, status) {
  db.prepare(`
    UPDATE guest SET card_image_status = ?, card_attempts = card_attempts + 1,
      card_last_error = ?, updated_at = ? WHERE card_no = ?
  `).run(status, String(error || '').slice(0, 500), now(), cardNo);
}

// 取出所有待重试的卡片（status=2 且尝试次数未达上限）
function retryableCards(maxAttempts) {
  return db.prepare(`
    SELECT card_no, name, role, checkin_no, card_attempts, card_last_error
    FROM guest WHERE card_image_status = 2 AND card_attempts < ? ORDER BY checkin_no ASC
  `).all(maxAttempts);
}

// 取出所有失败卡片（status=2/3），供人工接口核对
function failedCards() {
  return db.prepare(`
    SELECT name, checkin_no, card_no, card_image_status, card_attempts, card_last_error, updated_at
    FROM guest WHERE card_image_status IN (2, 3) ORDER BY checkin_no ASC
  `).all();
}

// 标记卡片重试耗尽（status=3，等待人工处理）
function markCardExhausted(cardNo) {
  return db.prepare(`
    UPDATE guest SET card_image_status = 3, updated_at = ? WHERE card_no = ?
  `).run(now(), cardNo).changes;
}

// 取单张卡片（人工补生成用）
function findByCardNo(cardNo) {
  return db.prepare('SELECT * FROM guest WHERE card_no = ?').get(cardNo) || null;
}

// 人工补生成前重置为正常态（attempts 归零、清错误）
function resetCardForManual(cardNo) {
  return db.prepare(`
    UPDATE guest SET card_image_status = 2, card_attempts = 0, card_last_error = NULL, updated_at = ? WHERE card_no = ?
  `).run(now(), cardNo).changes;
}

// 清空全部签到记录，并把自增序列归零（下一人重新从第 0001 位开始）
// 返回删除前的人数
function clearGuests() {
  const before = count();
  db.exec('DELETE FROM guest');
  try { db.exec("DELETE FROM sqlite_sequence WHERE name = 'guest'"); } catch (e) { /* 表可能不存在 */ }
  return before;
}

// 重置纪念卡生成状态（保留签到记录）：回到"未生成"，下次访问按需重新生成
function resetCardImageState() {
  return db.prepare(`
    UPDATE guest SET card_image_path = NULL, card_image_status = 0,
      card_attempts = 0, card_last_error = NULL, updated_at = ?
  `).run(now()).changes;
}

// 最新签到列表
function latest(n = 4) {
  const rows = db.prepare(`
    SELECT name, checkin_no, checkin_time, card_no, card_image_status
    FROM guest ORDER BY checkin_no DESC LIMIT ?
  `).all(n);
  return rows;
}

// 已签到人数
function count() {
  return db.prepare('SELECT COUNT(*) AS c FROM guest').get().c;
}

// 全部嘉宾（大屏初始化恢复光点）
function allForScreen() {
  return db.prepare(`
    SELECT name, checkin_no, checkin_time, card_no
    FROM guest ORDER BY checkin_no ASC
  `).all();
}

// ---------- JSON 镜像导出（便于临时查看，非持久化权威源，权威源仍是 SQLite） ----------
// 在每次写操作后调用，把全量名单同步落一份 JSON 到数据目录，供人工快速查看
const JSON_MIRROR_FILE = path.join(PATHS.dataDir, 'checkin.json');

function exportJsonMirror() {
  try {
    const rows = db.prepare(`
      SELECT name, checkin_no, checkin_time, card_no, card_image_status, card_image_path
      FROM guest ORDER BY checkin_no ASC
    `).all();
    const payload = {
      exportedAt: now(),
      total: rows.length,
      guests: rows
    };
    // 原子写：先写临时文件再重命名，避免读到半截 JSON
    const tmp = JSON_MIRROR_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, JSON_MIRROR_FILE);
  } catch (e) {
    console.error('[db] JSON 镜像导出失败:', e.message);
  }
}

module.exports = { db, findByName, findByCardNo, maxCheckinNo, insertGuest, updateCardImage,
  recordCardFailure, retryableCards, failedCards, markCardExhausted, resetCardForManual,
  clearGuests, resetCardImageState,
  latest, count, allForScreen, now, exportJsonMirror };
