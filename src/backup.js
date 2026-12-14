// 长期保存：
//   - 每天自动把每个角色完整备份一份（聊天记录、真实对话片段、记忆、人格档案），保留最近 N 天；
//   - 也可以把整个 TA 导出成一个 .loveo 文件：换电脑、重装系统、想永久留着，导入就能接着用。
// 文件格式就是一个 SQLite 数据库（角色的全部数据）+ 一张 niannian_meta 表（人格档案 clone.json）。
// 不包含大模型的 API Key 等配置。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cloneDir, clonesRoot, loadClone, newCloneId, saveClone } from "./clone.js";
import { tr } from "./i18n/index.js";

export const EXPORT_EXT = ".loveo";
/** 能导入、能在备份里认出的扩展名（.niannian 是改名前导出的文件）。 */
export const IMPORT_EXTS = [".loveo", ".niannian"];
const FORMAT = 1;

export function backupsRoot(home) {
  return path.join(home, "backups");
}

const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;
const safeName = (s) => String(s || "TA").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40);

/** 把一个角色打包成一个文件（数据库快照 + 人格档案）。返回文件路径。 */
export function exportClone(home, id, dest) {
  const clone = loadClone(home, id);
  if (!clone) throw new Error(tr("角色不存在"));
  const src = path.join(cloneDir(home, id), "data.db");
  if (!fs.existsSync(src)) throw new Error(tr("这个角色还没有数据"));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(dest, { force: true });
  // VACUUM INTO：在不打断正在运行的服务的情况下，拷出一份完整、一致的快照
  const db = new DatabaseSync(src);
  try {
    db.exec(`VACUUM INTO ${sqlStr(dest)}`);
  } finally {
    db.close();
  }
  const out = new DatabaseSync(dest);
  try {
    out.exec("CREATE TABLE niannian_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const put = out.prepare("INSERT INTO niannian_meta(key, value) VALUES (?, ?)");
    put.run("format", String(FORMAT));
    put.run("clone", JSON.stringify(clone));
    put.run("exported_at", String(Date.now()));
  } finally {
    out.close();
  }
  return dest;
}

/** 导出到临时目录，返回 { file, filename }（给网页下载用）。 */
export function exportCloneToTemp(home, id) {
  const clone = loadClone(home, id);
  if (!clone) throw new Error(tr("角色不存在"));
  const day = new Date().toISOString().slice(0, 10);
  const filename = `${safeName(clone.name)}-${day}${EXPORT_EXT}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-export-"));
  return { file: exportClone(home, id, path.join(dir, filename)), filename, dir };
}

/** 从导出文件（或每日备份里的文件）恢复成一个新角色。返回新角色。 */
export function importCloneFile(home, file) {
  let meta;
  const db = new DatabaseSync(file);
  try {
    const rows = db.prepare("SELECT key, value FROM niannian_meta").all();
    meta = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  } catch {
    throw new Error(tr("这不是 loveo 导出的文件"));
  } finally {
    db.close();
  }
  if (!meta.clone || Number(meta.format) > FORMAT) throw new Error(tr("文件版本不认识，请升级 loveo 后再导入"));
  // 头上的说明还认得出、里面的聊天记录坏了：先整份检查一遍，别等用的时候才出错
  if (!isUsableBackup(file, { full: true })) throw new Error(tr("文件损坏了，没法导入。换一份导出文件或自动备份里更早的一份再试。"));
  let clone;
  try {
    clone = JSON.parse(meta.clone);
  } catch {
    throw new Error(tr("文件损坏了，没法导入。换一份导出文件或自动备份里更早的一份再试。"));
  }
  const id = newCloneId();
  const dir = cloneDir(home, id);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const dbFile = path.join(dir, "data.db");
    fs.copyFileSync(file, dbFile);
    const copy = new DatabaseSync(dbFile);
    try {
      copy.exec("DROP TABLE IF EXISTS niannian_meta");
    } finally {
      copy.close();
    }
    return saveClone(home, { ...clone, id, importedFrom: clone.id, updatedAt: Date.now() });
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true }); // 中途失败不留半个角色
    throw err;
  }
}

/** 从上传的字节恢复。 */
export function importCloneBytes(home, buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-import-"));
  const file = path.join(dir, `upload${EXPORT_EXT}`);
  try {
    fs.writeFileSync(file, buf);
    return importCloneFile(home, file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 今天的日期（本地时间），作为备份目录名。 */
function dayOf(ts, tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(ts);
}

/**
 * 备份文件能不能用：是 loveo 的导出文件、带着人格档案。full 时再让 SQLite 把整个库检查一遍（刚写完时用）。
 */
export function isUsableBackup(file, { full = false } = {}) {
  let db;
  try {
    if (!fs.statSync(file).size) return false;
    db = new DatabaseSync(file, { readOnly: true });
    const meta = Object.fromEntries(db.prepare("SELECT key, value FROM niannian_meta").all().map((r) => [r.key, r.value]));
    if (!meta.clone || !meta.format) return false;
    return !full || db.prepare("PRAGMA quick_check").get()?.quick_check === "ok";
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/**
 * 每天备份：backups/<日期>/<角色名>-<id>.loveo，每个角色一份。
 * 按角色逐个核对：今天已经有、而且能打开的不重做；没有的（当天新建的角色、上次中途失败的）补上。
 * 先写到临时文件、检查能用再改名，备份到一半断电也不会留下坏文件冒充备份。超过 keep 天的旧备份删掉。
 * 返回 { day, files: 今天全部的备份, made: 这次新做的, failed: [{ id, name, error }], skipped: 什么都不用做 }。
 */
export function backupAll(home, { keep = 14, now = Date.now(), tz = "Asia/Shanghai", force = false } = {}) {
  const day = dayOf(now, tz);
  const dir = path.join(backupsRoot(home), day);
  let ids = [];
  try {
    ids = fs.readdirSync(clonesRoot(home)).filter((id) => fs.existsSync(path.join(clonesRoot(home), id, "data.db")));
  } catch {}
  if (!ids.length) return { day, files: [], made: [], failed: [], skipped: true };
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".tmp")) fs.rmSync(path.join(dir, f), { force: true }); // 上次中断留下的
  const files = [];
  const made = [];
  const failed = [];
  for (const id of ids) {
    const clone = loadClone(home, id);
    if (!clone) continue;
    const name = `${safeName(clone.name)}-${id}${EXPORT_EXT}`;
    const have = fs.readdirSync(dir).find((f) => f.endsWith(`-${id}${EXPORT_EXT}`)); // 角色改过名也认得出
    if (have && !force && isUsableBackup(path.join(dir, have))) {
      files.push(have);
      continue;
    }
    const tmp = path.join(dir, `${name}.tmp`);
    try {
      exportClone(home, id, tmp);
      if (!isUsableBackup(tmp, { full: true })) throw new Error(tr("备份文件检查没通过"));
      if (have && have !== name) fs.rmSync(path.join(dir, have), { force: true });
      fs.renameSync(tmp, path.join(dir, name));
      files.push(name);
      made.push(name);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      failed.push({ id, name: clone.name, error: err.message });
    }
  }
  pruneBackups(home, keep);
  return { day, files, made, failed, skipped: !made.length && !failed.length };
}

/** 删掉某个角色的全部自动备份（删角色时用户选了一起删）。 */
export function removeBackupsOf(home, id) {
  let removed = 0;
  for (const b of listBackups(home)) {
    for (const f of b.files) {
      if (!f.endsWith(`-${id}${EXPORT_EXT}`)) continue;
      fs.rmSync(path.join(b.dir, f), { force: true });
      removed++;
    }
    if (!fs.readdirSync(b.dir).length) fs.rmSync(b.dir, { recursive: true, force: true });
  }
  return removed;
}

export function pruneBackups(home, keep = 14) {
  const days = listBackups(home).map((b) => b.day);
  for (const day of days.slice(Math.max(1, keep))) fs.rmSync(path.join(backupsRoot(home), day), { recursive: true, force: true });
}

/** 已有的备份，最新的在前。 */
export function listBackups(home) {
  let days = [];
  try {
    days = fs.readdirSync(backupsRoot(home)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  } catch {
    return [];
  }
  return days
    .sort()
    .reverse()
    .map((day) => {
      const dir = path.join(backupsRoot(home), day);
      const files = fs.readdirSync(dir).filter((f) => IMPORT_EXTS.some((e) => f.endsWith(e)));
      const size = files.reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
      return { day, files, size, dir };
    });
}
