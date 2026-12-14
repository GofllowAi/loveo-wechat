// 真实对话语料：把聊天记录切成「对方说了什么 → TA 怎么回的」一对一对，回复时检索最相似的几段给模型看。
// 这是在不微调模型的前提下，还原一个人说话方式最有效的办法：模型看到的是 TA 本人在类似情境下的原话。
import { isPlaceholder } from "./parse.js";
import { jaccard, termWeight, tokenize } from "../util/text.js";

const HOUR = 3_600_000;

function turns(messages) {
  const out = [];
  for (const m of messages) {
    const last = out.at(-1);
    const close = !last || !m.ts || !last.end || m.ts - last.end <= 20 * 60_000;
    if (last && last.who === m.who && last.sender === m.sender && close) {
      last.lines.push(m.text);
      last.end = m.ts ?? last.end;
    } else out.push({ who: m.who, sender: m.sender, lines: [m.text], start: m.ts, end: m.ts });
  }
  return out;
}

const label = (t) => (t.who === "ta" ? "你" : t.who === "me" ? "对方" : t.sender);

/**
 * messages：assignRoles 之后、按时间排序的消息。
 * 返回 { exchanges, openers }：
 *   exchange = { before, prompt, reply, ts }（before 是更早的几句上下文，带说话人）
 *   opener   = { reply, ts }（隔了很久之后 TA 主动开口说的话）
 * others：群聊里其他人的话要不要用。默认不用——TA 回别人的那些不算 TA 和你的对话，上下文里也不带别人的话
 * （这些例子会写进给模型的提示词，用户没同意时不把第三个人的话发给模型服务商）。
 */
export function buildExchanges(messages, { sessionGapMs = 3 * HOUR, maxBefore = 3, others = false } = {}) {
  const ts = turns(messages.filter((m) => m.text));
  const exchanges = [];
  const openers = [];
  const seen = new Set();
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    if (t.who !== "ta") continue;
    const reply = t.lines.filter((l) => !isPlaceholder(l)).slice(0, 8);
    if (!reply.length || reply.join("").length > 400) continue;
    const prev = ts[i - 1];
    const connected = prev && prev.who !== "ta" && (!t.start || !prev.end || t.start - prev.end <= sessionGapMs);
    if (connected && prev.who === "other" && !others) continue; // TA 在回群里别人
    if (!connected) {
      if (!prev || !t.start || !prev.end || t.start - prev.end > sessionGapMs) openers.push({ reply: reply.join("\n"), ts: t.start ?? null });
      continue;
    }
    const prompt = prev.lines.slice(-4).map((l) => (prev.who === "other" ? `${prev.sender}：${l}` : l)).join("\n");
    const before = [];
    for (let j = i - 2; j >= 0 && before.length < maxBefore; j--) {
      const b = ts[j];
      if (ts[j + 1].start && b.end && ts[j + 1].start - b.end > sessionGapMs) break;
      if (b.who === "other" && !others) break;
      for (const line of [...b.lines].reverse()) {
        if (before.length >= maxBefore) break;
        before.unshift(`${label(b)}：${line}`);
      }
    }
    const key = `${prompt}\u0000${reply.join("\n")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    exchanges.push({ before: before.join("\n"), prompt, reply: reply.join("\n"), ts: t.start ?? null });
  }
  return { exchanges, openers };
}

/** 纠正过的说法：试聊 / 微信里「不像？」改过的，和原话对照里点了「不像」的原话。遇到同样的话要照着回。 */
export const isCorrection = (row) => row?.source === "feedback" || (row?.weight ?? 1) >= 2.5;

/** 一段对话在提示词里的样子。 */
export function formatExchange(ex) {
  const lines = [];
  if (ex.before) lines.push(...ex.before.split("\n"));
  if (ex.prompt) for (const l of ex.prompt.split("\n")) lines.push(/^[^：]{1,20}：/.test(l) && !l.startsWith("对方") ? l : `对方：${l}`);
  for (const l of ex.reply.split("\n")) lines.push(`你：${l}`);
  return lines.join("\n");
}

/**
 * 挑一组"代表作"放进固定提示词：长短、条数、话题尽量覆盖全，偏向最近的记录。
 * 用贪心的"离已选样本最远"来保证多样性，结果是确定的（方便缓存）。
 */
export function selectAnchors(exchanges, { k = 20, lenRange = null } = {}) {
  if (!exchanges.length) return [];
  let pool = exchanges.filter((e) => e.prompt.length <= 80);
  if (lenRange) {
    pool = pool.filter((e) => {
      const avg = e.reply.length / e.reply.split("\n").length;
      return avg >= lenRange[0] && avg <= lenRange[1];
    });
  }
  if (pool.length < k) pool = exchanges.slice();
  // 偏向最近：取后 70% 里均匀抽样，最多 600 个候选
  const recent = pool.slice(Math.floor(pool.length * 0.3));
  const cand = recent.length > 600 ? recent.filter((_, i) => i % Math.ceil(recent.length / 600) === 0) : recent.length >= k ? recent : pool;
  const sets = cand.map((e) => new Set(tokenize(`${e.prompt}\n${e.reply}`)));
  const picked = [Math.floor(cand.length / 2)];
  const minDist = sets.map((s) => 1 - jaccard(s, sets[picked[0]]));
  while (picked.length < Math.min(k, cand.length)) {
    let best = -1;
    let bestD = -1;
    for (let i = 0; i < cand.length; i++) {
      if (picked.includes(i)) continue;
      if (minDist[i] > bestD) {
        bestD = minDist[i];
        best = i;
      }
    }
    if (best < 0) break;
    picked.push(best);
    for (let i = 0; i < cand.length; i++) minDist[i] = Math.min(minDist[i], 1 - jaccard(sets[i], sets[best]));
  }
  return picked.sort((a, b) => a - b).map((i) => cand[i]);
}

/** 内存里的 BM25 倒排索引，检索"对方说的话"最相似的历史片段。 */
export class CorpusIndex {
  constructor(rows = []) {
    this.rows = [];
    this.postings = new Map();
    this.lens = [];
    this.totalLen = 0;
    this.openers = [];
    for (const r of rows) this.add(r);
  }

  get size() {
    return this.rows.length;
  }

  add(row) {
    // TA 主动开口的片段：既用来示范"怎么主动找人"，也参与检索（话题相关时同样有参考价值）
    if (row.source === "opener" || !row.prompt) this.openers.push(row);
    const idx = this.rows.length;
    this.rows.push(row);
    // 主要按"对方说的话"匹配，TA 的回复和更早的上下文也算一点（话题相关）
    const tf = new Map();
    for (const t of tokenize(row.prompt)) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tokenize(row.reply)) tf.set(t, (tf.get(t) ?? 0) + 0.4);
    for (const t of tokenize(row.before ?? "")) tf.set(t, (tf.get(t) ?? 0) + 0.3);
    let len = 0;
    for (const [t, c] of tf) {
      len += c;
      let list = this.postings.get(t);
      if (!list) this.postings.set(t, (list = []));
      list.push(idx, c);
    }
    this.lens.push(len);
    this.totalLen += len;
  }

  /** 返回最相似的 k 段；query 太短没命中时，退回一些"短问短答"的片段，至少能示范语气。 */
  search(query, { k = 6, rng = Math.random, exclude = null } = {}) {
    if (!this.rows.length) return [];
    const N = this.rows.length;
    const avg = this.totalLen / N || 1;
    const scores = new Map();
    for (const term of new Set(tokenize(query))) {
      const list = this.postings.get(term);
      if (!list) continue;
      const df = list.length / 2;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const w = termWeight(term, 0.5);
      for (let i = 0; i < list.length; i += 2) {
        const doc = list[i];
        const f = list[i + 1];
        const s = (w * idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * this.lens[doc]) / avg));
        scores.set(doc, (scores.get(doc) ?? 0) + s);
      }
    }
    const ranked = [...scores.entries()]
      .map(([doc, s]) => [doc, s * (this.rows[doc].weight ?? 1)])
      .sort((a, b) => b[1] - a[1]);
    const top = ranked[0]?.[1] ?? 0;
    const out = [];
    const seenReplies = new Set();
    if (top >= 1.2) {
      for (const [doc, s] of ranked) {
        if (s < top * 0.35 || out.length >= k) break;
        const row = this.rows[doc];
        if (seenReplies.has(row.reply) || exclude?.(row)) continue;
        seenReplies.add(row.reply);
        out.push(row);
      }
    }
    if (out.length < Math.min(3, k)) {
      // 补几段短问短答
      const short = [];
      for (let tries = 0; tries < 60 && short.length < Math.min(3, k) - out.length; tries++) {
        const row = this.rows[Math.floor(rng() * N)];
        if (row.prompt.length <= 12 && !seenReplies.has(row.reply) && !exclude?.(row)) {
          seenReplies.add(row.reply);
          short.push(row);
        }
      }
      out.push(...short);
    }
    return out;
  }

  /**
   * 纠正过的说法里，和这句话说的是同一件事的（最多 k 段，最像的在前）。
   * 按"纠正时对方那几句话"有多少被这次的话覆盖来算，换个说法（"到家没" / "你到家了没呀"）也能对上。
   */
  corrections(query, { k = 2, exclude = null } = {}) {
    const q = new Set(tokenize(query));
    if (!q.size) return [];
    const hits = [];
    for (const row of this.rows) {
      if (!isCorrection(row) || !row.prompt || exclude?.(row)) continue;
      const p = new Set(tokenize(row.prompt));
      if (!p.size) continue;
      let inter = 0;
      for (const t of p) if (q.has(t)) inter++;
      if (inter < Math.min(2, p.size)) continue;
      const score = Math.max(inter / p.size, q.size >= 3 ? inter / q.size : 0);
      if (score >= 0.5) hits.push({ row, score });
    }
    hits.sort((a, b) => b.score - a.score || (b.row.ts ?? 0) - (a.row.ts ?? 0));
    const out = [];
    const seen = new Set();
    for (const { row } of hits) {
      if (out.length >= k) break;
      if (seen.has(row.reply)) continue;
      seen.add(row.reply);
      out.push(row);
    }
    return out;
  }

  /** 随机挑几句 TA 主动开口时说的话。 */
  sampleOpeners(k = 3, rng = Math.random) {
    const list = this.openers;
    if (list.length <= k) return list.slice();
    const out = new Set();
    while (out.size < k) out.add(list[Math.floor(rng() * list.length)]);
    return [...out];
  }
}
