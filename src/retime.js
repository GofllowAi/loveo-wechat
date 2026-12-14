// 换地区（时区）时，把导入的聊天记录按新地区重新理解。
// 聊天记录里只写了"几点几分"，没写是哪个地区的时间，所以按设置里的地区来理解。地区改了，
// 记录里的钟点不变（21:43 还是 21:43），对应的真实时刻跟着变；微信上真实聊过的消息是真实发生的时刻，不动。
import path from "node:path";
import { dataDirFor, listClones, loadClone, saveClone } from "./clone.js";
import { Store } from "./store.js";
import { localParts, zonedToTs } from "./util/time.js";

/** 返回一个函数：from 地区的钟点 → 同样钟点在 to 地区的时间戳。秒和毫秒原样保留。 */
export function rezone(from, to) {
  const cache = new Map();
  return (ts) => {
    if (typeof ts !== "number" || !Number.isFinite(ts)) return ts;
    const bucket = Math.floor(ts / 900_000) * 900_000; // 时差只在整点/半点变（夏令时），按 15 分钟一档算一次
    let d = cache.get(bucket);
    if (d === undefined) {
      d = zonedToTs(localParts(bucket, from), to) - bucket;
      cache.set(bucket, d);
    }
    return ts + d;
  };
}

/** 一个角色的数据库：聊天记录、接进对话的那段、真实对话片段、导入时记下的记忆。 */
export function rezoneStore(store, shift) {
  const db = store.db;
  const cutoff = db.prepare("SELECT MAX(ts) AS t FROM history").get()?.t;
  if (cutoff == null) return 0;
  // 往前挪就从早到晚改，往后挪就从晚到早改，免得撞上还没改的那条（聊天记录按 发送人+时间+内容 去重）
  const order = shift(cutoff) <= cutoff ? "ASC" : "DESC";
  let n = 0;
  const move = (table, col, where = "") => {
    const rows = db.prepare(`SELECT id, ${col} AS t FROM ${table} WHERE ${col} IS NOT NULL AND ${col} <= ?${where ? ` AND ${where}` : ""} ORDER BY ${col} ${order}`).all(cutoff);
    const st = db.prepare(`UPDATE OR IGNORE ${table} SET ${col} = ? WHERE id = ?`);
    for (const r of rows) n += Number(st.run(shift(r.t), r.id).changes);
  };
  store._tx(() => {
    move("history", "ts");
    move("messages", "ts", "channel = 'import'");
    move("corpus", "ts");
    for (const col of ["created_at", "updated_at", "last_used_at"]) move("memories", col, "source = 'import'");
  });
  return n;
}

/** 角色档案里记着的导入时间：聊天记录从哪天到哪天、挑出来的示范对话。 */
export function rezoneClone(clone, shift) {
  const out = { ...clone };
  if (out.style?.span) out.style = { ...out.style, span: { from: shift(out.style.span.from), to: shift(out.style.span.to) } };
  if (Array.isArray(out.anchors)) out.anchors = out.anchors.map((a) => (a?.ts ? { ...a, ts: shift(a.ts) } : a));
  return out;
}

/**
 * 让每个角色的导入时间都按现在的地区理解。clone.tz 记着这个角色的导入时间是按哪个地区理解的；
 * 旧版整合的角色没有记，就当作是按现在的地区导入的。
 */
export function syncCloneZones(home, tz, { skip = [], log } = {}) {
  for (const { id } of listClones(home)) {
    if (skip.includes(id)) continue;
    const clone = loadClone(home, id);
    if (!clone || clone.tz === tz) continue;
    if (!clone.tz) {
      saveClone(home, { ...clone, tz });
      continue;
    }
    const shift = rezone(clone.tz, tz);
    const store = new Store(path.join(dataDirFor(home, id), "data.db"));
    try {
      const n = rezoneStore(store, shift);
      log?.info?.(`「${clone.name}」的聊天记录改按 ${tz} 理解（${clone.tz} → ${tz}，${n} 处时间）`);
    } finally {
      store.close();
    }
    saveClone(home, { ...rezoneClone(clone, shift), tz });
  }
}
