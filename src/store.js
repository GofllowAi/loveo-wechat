// 存储层：一个 SQLite 文件装下全部数据（Node 内置 node:sqlite，零依赖）。
// 原则：聊天原文和记忆永不自动删除——"永久记忆"的地基。
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
  ts INTEGER NOT NULL, channel TEXT, meta TEXT);
CREATE INDEX IF NOT EXISTS idx_messages_peer ON messages(peer, id);

CREATE TABLE IF NOT EXISTS memories(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'fact', content TEXT NOT NULL,
  importance REAL NOT NULL DEFAULT 5, event_date TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_used_at INTEGER, use_count INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'auto',
  superseded_by INTEGER, embedding BLOB,
  stability REAL, valence REAL NOT NULL DEFAULT 0, arousal REAL NOT NULL DEFAULT 0,
  layer TEXT, consolidated_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_memories_peer ON memories(peer, superseded_by);

CREATE TABLE IF NOT EXISTS profile(
  peer TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(peer, key));

CREATE TABLE IF NOT EXISTS followups(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer TEXT NOT NULL, topic TEXT NOT NULL, hint TEXT, due_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, closed_at INTEGER);

CREATE TABLE IF NOT EXISTS diary(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer TEXT NOT NULL, day TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(peer, day));

CREATE TABLE IF NOT EXISTS life(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer TEXT NOT NULL, day TEXT NOT NULL, content TEXT NOT NULL,
  shared INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS state(peer TEXT PRIMARY KEY, json TEXT NOT NULL);

-- 导入的原始聊天记录（复刻的数据源，重新整合时从这里读）
CREATE TABLE IF NOT EXISTS history(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  who TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER,
  type TEXT NOT NULL DEFAULT 'text', source TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS idx_history_dedupe ON history(sender, ts, text);

-- 记忆之间的连线（记忆网络）：a < b；weight 0~1，越大关联越强；被一起想起时会加强
CREATE TABLE IF NOT EXISTS memory_links(
  peer TEXT NOT NULL, a INTEGER NOT NULL, b INTEGER NOT NULL,
  weight REAL NOT NULL, kind TEXT NOT NULL DEFAULT 'assoc', updated_at INTEGER NOT NULL,
  PRIMARY KEY(a, b));
CREATE INDEX IF NOT EXISTS idx_links_peer ON memory_links(peer);

-- 用户删掉的记忆：留下内容，以后重新整合、整理记忆时和它相近的不再记回来
CREATE TABLE IF NOT EXISTS forgotten(
  id INTEGER PRIMARY KEY AUTOINCREMENT, peer TEXT NOT NULL, content TEXT NOT NULL, at INTEGER);

-- 真实对话片段：对方说了什么 → TA 怎么回的（回复时检索）
CREATE TABLE IF NOT EXISTS corpus(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  before TEXT NOT NULL DEFAULT '', prompt TEXT NOT NULL DEFAULT '', reply TEXT NOT NULL,
  ts INTEGER, source TEXT NOT NULL DEFAULT 'import', weight REAL NOT NULL DEFAULT 1, created_at INTEGER);

-- 用户放进来的表情包：图就存在这里，所以自动备份、导出、删除角色时都跟着走。name 是这张的意思（什么时候发）
CREATE TABLE IF NOT EXISTS stickers(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sha TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', mime TEXT NOT NULL,
  animated INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL,
  created_at INTEGER NOT NULL, last_used_at INTEGER,
  data BLOB NOT NULL); -- 图放最后一列：只列清单时不用把整张图读一遍
`;

const MEMORY_FIELDS = new Set([
  "kind", "content", "importance", "event_date", "updated_at", "last_used_at", "use_count", "pinned", "superseded_by", "embedding",
  "stability", "valence", "arousal", "layer", "consolidated_at",
]);

// 旧版数据库缺的列，打开时补上（不动已有数据）
const MEMORY_MIGRATIONS = [
  ["stability", "REAL"],
  ["valence", "REAL NOT NULL DEFAULT 0"],
  ["arousal", "REAL NOT NULL DEFAULT 0"],
  ["layer", "TEXT"],
  ["consolidated_at", "INTEGER"],
];

function toBlob(vec) {
  if (!vec) return null;
  const f = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
}

function fromBlob(blob) {
  if (!blob) return null;
  const copy = Uint8Array.from(blob); // 拷一份，保证 4 字节对齐
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export class Store {
  constructor(file = ":memory:") {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    if (file !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;"); // 切换角色时新旧两个连接可能同时写：等一会儿而不是直接报错
    this.db.exec(SCHEMA);
    const cols = new Set(this.db.prepare("PRAGMA table_info(memories)").all().map((c) => c.name));
    for (const [name, def] of MEMORY_MIGRATIONS) if (!cols.has(name)) this.db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${def}`);
    // 升级前的旧记忆没有"稳定度"：给一个宽松的值，免得一升级就全变成"记不清"
    this.db.exec("UPDATE memories SET stability = CASE WHEN source = 'import' THEN 365 ELSE 30 + importance * 6 END WHERE stability IS NULL");
    this._stmts = new Map();
  }

  _q(sql) {
    let s = this._stmts.get(sql);
    if (!s) this._stmts.set(sql, (s = this.db.prepare(sql)));
    return s;
  }

  close() {
    this._stmts.clear();
    this.db.close();
  }

  // ---- 聊天原文 ----
  /** 这条渠道消息（按渠道给的消息 id）是不是已经记过了：重启后服务器重发时不重复记。 */
  hasInbound(peer, messageId) {
    if (!messageId) return false;
    return !!this._q("SELECT 1 FROM messages WHERE peer = ? AND role = 'user' AND meta IS NOT NULL AND json_extract(meta, '$.messageId') = ? LIMIT 1").get(peer, String(messageId));
  }

  /** 每个对话的最后一条消息（重启后看哪些对方发来的还没回）。 */
  lastMessages() {
    return this._q("SELECT m.* FROM messages m JOIN (SELECT peer, MAX(id) AS id FROM messages GROUP BY peer) x ON m.id = x.id").all();
  }

  addMessage({ peer, role, content, ts, channel = null, meta = null }) {
    const r = this._q("INSERT INTO messages(peer, role, content, ts, channel, meta) VALUES (?,?,?,?,?,?)").run(
      peer, role, content, ts, channel, meta ? JSON.stringify(meta) : null,
    );
    return Number(r.lastInsertRowid);
  }

  /** 把一次回复（这几条消息）改成新的说法：一句对一句地改，多出来的并进最后一条，少了就删掉多余的。 */
  rewriteReply(ids, lines) {
    if (!ids.length || !lines.length) return;
    this._tx(() => {
      const keep = Math.min(ids.length, lines.length);
      for (let i = 0; i < keep; i++) {
        const text = i === keep - 1 ? lines.slice(i).join("\n") : lines[i];
        this._q("UPDATE messages SET content = ?, meta = CASE WHEN meta IS NULL THEN NULL ELSE json_remove(meta, '$.sticker') END WHERE id = ?").run(text, ids[i]); // 原来是张表情包的，现在是文字了
      }
      for (const id of ids.slice(keep)) this._q("DELETE FROM messages WHERE id = ?").run(id);
    });
  }

  recentMessages(peer, limit = 40) {
    return this._q("SELECT * FROM messages WHERE peer = ? ORDER BY id DESC LIMIT ?").all(peer, limit).reverse();
  }

  messagesAfter(peer, afterId = 0, limit = 80) {
    return this._q("SELECT * FROM messages WHERE peer = ? AND id > ? ORDER BY id LIMIT ?").all(peer, afterId, limit);
  }

  messagesBetween(peer, fromTs, toTs, limit = 400) {
    return this._q("SELECT * FROM messages WHERE peer = ? AND ts >= ? AND ts < ? ORDER BY id LIMIT ?").all(peer, fromTs, toTs, limit);
  }

  lastMessage(peer) {
    return this._q("SELECT * FROM messages WHERE peer = ? ORDER BY id DESC LIMIT 1").get(peer) ?? null;
  }

  countMessages(peer) {
    return this._q("SELECT COUNT(*) AS n FROM messages WHERE peer = ?").get(peer).n;
  }

  searchMessages(peer, keyword, limit = 20) {
    const like = `%${String(keyword).replace(/[\\%_]/g, "\\$&")}%`;
    return this._q("SELECT * FROM messages WHERE peer = ? AND content LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?").all(peer, like, limit);
  }

  // ---- 长期记忆 ----
  addMemory({ peer, kind = "fact", content, importance = 5, event_date = null, now, pinned = 0, source = "auto", embedding = null, stability = null, valence = 0, arousal = 0, layer = null, last_used_at = null }) {
    const r = this._q(
      "INSERT INTO memories(peer, kind, content, importance, event_date, created_at, updated_at, pinned, source, embedding, stability, valence, arousal, layer, last_used_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(peer, kind, content, importance, event_date, now, now, pinned ? 1 : 0, source, toBlob(embedding), stability, valence, arousal, layer, last_used_at);
    return Number(r.lastInsertRowid);
  }

  updateMemory(id, fields) {
    const keys = Object.keys(fields).filter((k) => MEMORY_FIELDS.has(k));
    if (!keys.length) return;
    const values = keys.map((k) => (k === "embedding" ? toBlob(fields[k]) : fields[k]));
    this.db.prepare(`UPDATE memories SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...values, id);
  }

  getMemory(id) {
    const row = this._q("SELECT * FROM memories WHERE id = ?").get(id);
    return row ? { ...row, embedding: fromBlob(row.embedding) } : null;
  }

  /** 默认只返回仍然有效（未被新记忆取代）的条目。 */
  listMemories(peer, { includeSuperseded = false } = {}) {
    const sql = includeSuperseded
      ? "SELECT * FROM memories WHERE peer = ? ORDER BY id"
      : "SELECT * FROM memories WHERE peer = ? AND superseded_by IS NULL ORDER BY id";
    return this._q(sql).all(peer).map((row) => ({ ...row, embedding: fromBlob(row.embedding) }));
  }

  deleteMemory(id) {
    this._q("DELETE FROM memory_links WHERE a = ? OR b = ?").run(id, id);
    return this._q("DELETE FROM memories WHERE id = ?").run(id).changes > 0;
  }

  /** 用户让 TA 忘掉一条记忆：删掉，并记下内容，以后不再从聊天记录里把它记回来（见 Memory.add）。 */
  forgetMemory(id, at = Date.now()) {
    const row = this._q("SELECT peer, content FROM memories WHERE id = ?").get(id);
    if (!row) return false;
    this._q("INSERT INTO forgotten(peer, content, at) VALUES(?, ?, ?)").run(row.peer, row.content, at);
    return this.deleteMemory(id);
  }

  listForgotten(peer) {
    return this._q("SELECT id, content, at FROM forgotten WHERE peer = ? ORDER BY id").all(peer);
  }

  /** 用户又亲口让 TA 记住：从「别再记」里拿掉相近的那几条。 */
  unforget(ids) {
    for (const id of ids) this._q("DELETE FROM forgotten WHERE id = ?").run(id);
  }

  // ---- 记忆网络 ----
  /** 建立连线：已有的就取较强的那个。 */
  linkMemories(peer, x, y, weight, kind, now) {
    if (x === y) return;
    const [a, b] = x < y ? [x, y] : [y, x];
    this._q(
      "INSERT INTO memory_links(peer, a, b, weight, kind, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(a, b) DO UPDATE SET weight = MAX(weight, excluded.weight), updated_at = excluded.updated_at",
    ).run(peer, a, b, weight, kind, now);
  }

  /** 一起被想起：连线加强一点（没有就新建一条弱连线）。 */
  strengthenLink(peer, x, y, delta, now) {
    if (x === y) return;
    const [a, b] = x < y ? [x, y] : [y, x];
    this._q(
      "INSERT INTO memory_links(peer, a, b, weight, kind, updated_at) VALUES (?,?,?,?,'co',?) ON CONFLICT(a, b) DO UPDATE SET weight = MIN(1, weight + ?), updated_at = excluded.updated_at",
    ).run(peer, a, b, delta, now, delta);
  }

  linksOf(id) {
    return this._q("SELECT a, b, weight, kind FROM memory_links WHERE a = ? OR b = ?").all(id, id);
  }

  allLinks(peer) {
    return this._q("SELECT a, b, weight, kind, updated_at FROM memory_links WHERE peer = ?").all(peer);
  }

  setLinkWeight(a, b, weight) {
    this._q("UPDATE memory_links SET weight = ? WHERE a = ? AND b = ?").run(weight, Math.min(a, b), Math.max(a, b));
  }

  deleteLink(a, b) {
    this._q("DELETE FROM memory_links WHERE a = ? AND b = ?").run(Math.min(a, b), Math.max(a, b));
  }

  countLinks(peer) {
    return this._q("SELECT COUNT(*) AS n FROM memory_links WHERE peer = ?").get(peer).n;
  }

  // ---- 核心档案 ----
  setProfile(peer, key, value, now) {
    this._q(
      "INSERT INTO profile(peer, key, value, updated_at) VALUES (?,?,?,?) ON CONFLICT(peer, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(peer, key, value, now);
  }

  getProfile(peer) {
    return this._q("SELECT key, value, updated_at FROM profile WHERE peer = ? ORDER BY updated_at").all(peer);
  }

  deleteProfile(peer, key) {
    return this._q("DELETE FROM profile WHERE peer = ? AND key = ?").run(peer, key).changes > 0;
  }

  // ---- 惦记的事 ----
  addFollowup({ peer, topic, hint = null, due_at, now }) {
    const r = this._q("INSERT INTO followups(peer, topic, hint, due_at, created_at) VALUES (?,?,?,?,?)").run(peer, topic, hint, due_at, now);
    return Number(r.lastInsertRowid);
  }

  openFollowups(peer) {
    return this._q("SELECT * FROM followups WHERE peer = ? AND status = 'open' ORDER BY due_at").all(peer);
  }

  closeFollowup(id, now, status = "done") {
    this._q("UPDATE followups SET status = ?, closed_at = ? WHERE id = ? AND status = 'open'").run(status, now, id);
  }

  // ---- 日记 ----
  setDiary(peer, day, content, now) {
    this._q(
      "INSERT INTO diary(peer, day, content, created_at) VALUES (?,?,?,?) ON CONFLICT(peer, day) DO UPDATE SET content = excluded.content",
    ).run(peer, day, content, now);
  }

  hasDiary(peer, day) {
    return !!this._q("SELECT 1 FROM diary WHERE peer = ? AND day = ?").get(peer, day);
  }

  recentDiary(peer, limit = 3) {
    return this._q("SELECT day, content FROM diary WHERE peer = ? ORDER BY day DESC LIMIT ?").all(peer, limit).reverse();
  }

  // ---- 她自己的生活小事 ----
  addLife(peer, day, content, now) {
    const r = this._q("INSERT INTO life(peer, day, content, created_at) VALUES (?,?,?,?)").run(peer, day, content, now);
    return Number(r.lastInsertRowid);
  }

  lifeOf(peer, day) {
    return this._q("SELECT * FROM life WHERE peer = ? AND day = ? ORDER BY id").all(peer, day);
  }

  markLifeShared(id) {
    this._q("UPDATE life SET shared = 1 WHERE id = ?").run(id);
  }

  // ---- 每个聊天对象的状态 ----
  getState(peer) {
    const row = this._q("SELECT json FROM state WHERE peer = ?").get(peer);
    return row ? JSON.parse(row.json) : null;
  }

  setState(peer, state) {
    this._q("INSERT INTO state(peer, json) VALUES (?,?) ON CONFLICT(peer) DO UPDATE SET json = excluded.json").run(peer, JSON.stringify(state));
  }

  peers() {
    return this._q("SELECT peer FROM state ORDER BY peer").all().map((r) => r.peer);
  }

  // ---- 导入的聊天记录 ----
  _tx(fn) {
    this.db.exec("BEGIN");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** 批量写入导入的消息，重复的（同一发送人、同一时间、同一内容）自动跳过。返回新增条数。 */
  addHistory(rows, source = null) {
    const stmt = this._q("INSERT OR IGNORE INTO history(who, sender, text, ts, type, source) VALUES (?,?,?,?,?,?)");
    return this._tx(() => {
      let added = 0;
      for (const r of rows) added += stmt.run(r.who, r.sender, r.text, r.ts ?? null, r.type ?? "text", source).changes;
      return added;
    });
  }

  allHistory() {
    return this._q("SELECT who, sender, text, ts, type FROM history ORDER BY COALESCE(ts, 0), id").all();
  }

  countHistory() {
    return this._q("SELECT COUNT(*) AS n FROM history").get().n;
  }

  // ---- 真实对话语料 ----
  replaceCorpus(sources, rows, now = Date.now()) {
    const del = this.db.prepare(`DELETE FROM corpus WHERE source IN (${sources.map(() => "?").join(",")})`);
    const ins = this._q("INSERT INTO corpus(before, prompt, reply, ts, source, weight, created_at) VALUES (?,?,?,?,?,?,?)");
    this._tx(() => {
      del.run(...sources);
      for (const r of rows) ins.run(r.before ?? "", r.prompt ?? "", r.reply, r.ts ?? null, r.source ?? "import", r.weight ?? 1, now);
    });
  }

  addCorpus(row, now = Date.now()) {
    const r = this._q("INSERT INTO corpus(before, prompt, reply, ts, source, weight, created_at) VALUES (?,?,?,?,?,?,?)").run(
      row.before ?? "", row.prompt ?? "", row.reply, row.ts ?? null, row.source ?? "feedback", row.weight ?? 1, now,
    );
    return Number(r.lastInsertRowid);
  }

  setCorpusWeight(id, weight) {
    this._q("UPDATE corpus SET weight = ? WHERE id = ?").run(weight, id);
  }

  allCorpus() {
    return this._q("SELECT id, before, prompt, reply, ts, source, weight FROM corpus ORDER BY id").all();
  }

  countCorpus(source = null) {
    return source ? this._q("SELECT COUNT(*) AS n FROM corpus WHERE source = ?").get(source).n : this._q("SELECT COUNT(*) AS n FROM corpus").get().n;
  }

  // ---- 表情包 ----
  /** 全部表情包（不带图，图用 stickerData 单独取），新放的在前。 */
  listStickers() {
    return this._q("SELECT id, name, mime, animated, size, created_at, last_used_at FROM stickers ORDER BY id DESC").all().map((r) => ({ ...r, animated: !!r.animated }));
  }

  getSticker(id) {
    const r = this._q("SELECT id, name, mime, animated, size, created_at, last_used_at FROM stickers WHERE id = ?").get(id);
    return r ? { ...r, animated: !!r.animated } : null;
  }

  stickerData(id) {
    const r = this._q("SELECT data FROM stickers WHERE id = ?").get(id);
    return r ? Buffer.from(r.data) : null;
  }

  stickerBySha(sha) {
    const r = this._q("SELECT id FROM stickers WHERE sha = ?").get(sha);
    return r ? this.getSticker(r.id) : null;
  }

  stickerBytes() {
    return this._q("SELECT COALESCE(SUM(size), 0) AS n FROM stickers").get().n;
  }

  addSticker({ sha, name = "", mime, animated = false, data, now }) {
    const r = this._q("INSERT INTO stickers(sha, name, mime, animated, size, data, created_at) VALUES (?,?,?,?,?,?,?)").run(sha, name, mime, animated ? 1 : 0, data.length, data, now);
    return this.getSticker(Number(r.lastInsertRowid));
  }

  renameSticker(id, name) {
    return this._q("UPDATE stickers SET name = ? WHERE id = ?").run(name, id).changes > 0;
  }

  markStickerUsed(id, now) {
    this._q("UPDATE stickers SET last_used_at = ? WHERE id = ?").run(now, id);
  }

  deleteSticker(id) {
    return this._q("DELETE FROM stickers WHERE id = ?").run(id).changes > 0;
  }

  /** 导出某个对象的全部数据（记忆属于用户，随时能带走）。 */
  exportPeer(peer) {
    return {
      peer,
      profile: this.getProfile(peer),
      memories: this.listMemories(peer, { includeSuperseded: true }).map(({ embedding, ...m }) => m),
      followups: this._q("SELECT * FROM followups WHERE peer = ?").all(peer),
      diary: this._q("SELECT day, content FROM diary WHERE peer = ? ORDER BY day").all(peer),
      messages: this._q("SELECT role, content, ts, channel FROM messages WHERE peer = ? ORDER BY id").all(peer),
      state: this.getState(peer),
    };
  }
}
