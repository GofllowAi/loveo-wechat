// 永久记忆。分五层，各管一件事：
//   1. 原文        —— 每条消息永久保存（store.messages），随时可搜、可导出
//   2. 核心档案    —— 关于对方的稳定事实（称呼、生日、职业…），每次聊天都带上
//   3. 情节记忆    —— 一条条独立成句的事件/喜好/计划，按「相关度 × 重要度 × 新近度」召回
//   4. 日记        —— 每天一篇第一人称小结，接住"前几天聊了什么"
//   5. 惦记的事    —— 带到期时间的待跟进话题，驱动"面试怎么样了"这类主动关心
// 记忆只增不删：新事实通过 supersedes 把旧事实标记为"已被取代"，历史仍然留着。
import { SAME_LANG, asArray, extractJson } from "./util/misc.js";
import { valenceOf } from "./brain.js";
import { clamp, cosine, jaccard, termStats, termWeight, tokenize, truncate } from "./util/text.js";
import { DAY, MINUTE, agoLabel, localParts, parseLocalDateTime } from "./util/time.js";

// self = TA 自己的经历和说过的关于自己的话（保持前后一致）；其余都是关于对方、或两人之间的事
const KINDS = new Set(["event", "preference", "person", "plan", "feeling", "fact", "self"]);
const DEDUPE_THRESHOLD = 0.72;
// 和用户删掉的记忆有这么像，就当成同一件事，不再记回来（模型重新提取时措辞会变，所以比合并的门槛低）
const FORGOTTEN_THRESHOLD = 0.5;
const MIN_LEXICAL_FACTOR = 0.25; // BM25 原始分低于 0.25·ln(1+记忆数) 视为"不相关"
const MIN_SEMANTIC = 0.45;
const LINK_MIN_SIM = 0.15; // 两条记忆的词语重合度（按较短的那条算）超过它就连一条线
const LINKS_PER_MEMORY = 8;
const ASSOC_MIN = 0.3; // 扩散过来的激活值（按最相关的那条归一化）超过它，才算"联想到了"
const HEBBIAN_STEP = 0.05; // 一起被想起一次，连线加强多少
const PRIME_MS = 30 * MINUTE; // 启动效应持续多久

// ---------- 记忆强度：按人脑的遗忘规律 ----------
// 每条记忆有"稳定度" S（天）。能想起来的程度 R = e^(-距上次想起的天数 / S)，越久不想越模糊（艾宾浩斯遗忘曲线）。
// 想起一次，S 就变大；快忘了的时候再想起，S 涨得更多（间隔效应）。情绪越强，S 起点越高（杏仁核加强编码）。
// 记忆永远不删除：R 很低只是"想不太起来"，有足够强的线索时仍然能想起。
export const FUZZY_BELOW = 0.35; // R 低于它：记不太清了
const SEMANTIC_KINDS = new Set(["fact", "preference", "person"]);
export const layerOf = (kind) => (SEMANTIC_KINDS.has(kind) ? "semantic" : "episodic");

export function initialStability(importance = 5, arousal = 0) {
  return (1 + importance * 0.8) * (1 + arousal);
}

export function retrievability(mem, now) {
  const S = mem.stability ?? initialStability(mem.importance, mem.arousal ?? 0);
  const days = Math.max(0, now - (mem.last_used_at ?? mem.created_at)) / DAY;
  return Math.exp(-days / Math.max(0.1, S));
}

/** 想起一次之后的新稳定度：越是快忘了才想起，记得越久。 */
export function strengthen(S, R) {
  return Math.min(3650, S * (1 + 1.2 * (1 - R)) + 0.5);
}

const INTENSE = /[!！]{1,}|哭|气死|吵架|分手|第一次|生日|纪念日|求婚|表白|住院|去世|崩溃|激动|吓死|好开心|超级|永远|最难忘|感动|害怕|后悔/g;
/** 没有模型给的情绪标记时，从文字里粗估：效价（-1 难过 … 1 开心）和唤醒度（0 平淡 … 1 强烈）。 */
export function emotionOf(text) {
  const valence = valenceOf(text);
  const hits = (String(text).match(INTENSE) ?? []).length;
  return { valence, arousal: clamp(hits * 0.3 + Math.abs(valence) * 0.5, 0, 1) };
}

/** 用来算记忆之间关联的词：只用二字组和英文词，单字太容易偶然重合。 */
function linkTerms(text) {
  return new Set(tokenize(text).filter((t) => t.length >= 2));
}

export class Memory {
  constructor({ store, embedder = null, now = Date.now, tz, log, forgetting = "human" }) {
    this.store = store;
    this.forgetting = forgetting; // human：会慢慢淡忘；never：什么都记得清清楚楚
    this.embedder = embedder;
    this.now = now;
    this.tz = tz;
    this.log = log;
    this._stats = new Map(); // id → { key, tf, len, set }
    this._embedWarned = false;
    this.entities = []; // TA 生活里的人和宠物的名字：提到同一个名字的记忆会连在一起
    this._primed = new Map(); // id → { at, level }：刚想起过的记忆还"热"着（直接想起 1，顺带联想到 0.5）
    this._linked = new Set();
  }

  setEntities(names) {
    this.entities = [...new Set((names ?? []).map((n) => String(n).trim()).filter((n) => n.length >= 1 && n.length <= 12))];
  }

  /** 新记忆和已有记忆之间连线：话题相近、提到同一个人、同一天发生。 */
  _associate(peer, mem, others, now) {
    const terms = linkTerms(mem.content);
    const names = this.entities.filter((e) => mem.content.includes(e));
    const cand = [];
    for (const o of others) {
      if (o.id === mem.id) continue;
      let w = 0;
      let kind = "assoc";
      // 按较短的那条算重合度：短记忆里的关键词（比如「王医生」）出现在长记忆里，也算有关
      const other = linkTerms(o.content);
      let shared = 0;
      for (const t of terms) if (other.has(t)) shared++;
      const sim = shared >= 2 ? shared / Math.max(1, Math.min(terms.size, other.size)) : 0;
      if (sim >= LINK_MIN_SIM) w = clamp(sim * 2.2, 0.25, 0.9);
      if (names.some((n) => o.content.includes(n)) && w < 0.7) {
        w = 0.7;
        kind = "entity";
      }
      if (mem.event_date && mem.event_date === o.event_date && w < 0.45) {
        w = 0.45;
        kind = "time";
      }
      if (w > 0) cand.push({ id: o.id, w, kind });
    }
    cand.sort((a, b) => b.w - a.w);
    for (const c of cand.slice(0, LINKS_PER_MEMORY)) this.store.linkMemories(peer, mem.id, c.id, c.w, c.kind, now);
  }

  /** 早于"记忆网络"写入的记忆还没有连线：第一次用到时补上。 */
  ensureLinks(peer) {
    if (this._linked.has(peer)) return;
    this._linked.add(peer);
    const mems = this.store.listMemories(peer);
    if (mems.length < 2 || this.store.countLinks(peer) > 0) return;
    const now = this.now();
    mems.forEach((m, i) => this._associate(peer, m, mems.slice(0, i), now));
  }

  _statsOf(mem) {
    const key = `${mem.updated_at}:${mem.content.length}`;
    const hit = this._stats.get(mem.id);
    if (hit?.key === key) return hit;
    const stats = { key, ...termStats(mem.content) };
    this._stats.set(mem.id, stats);
    return stats;
  }

  async _embed(texts) {
    if (!this.embedder) return null;
    try {
      return await this.embedder.embed(texts);
    } catch (err) {
      if (!this._embedWarned) this.log?.warn(`向量接口不可用，退回本地词法检索：${err.message}`);
      this._embedWarned = true;
      return null;
    }
  }

  /** 写入一条记忆。和已有记忆高度重复时合并而不是新增。 */
  async add(peer, item) {
    const content = String(item?.content ?? "").trim();
    if (!content) return null;
    const now = this.now();
    const importance = clamp(Number(item.importance) || 5, 1, 10);
    const tokens = new Set(tokenize(content));
    // 用户删过的事不再记回来；用户自己又让 TA 记住（source: manual）时以这次为准
    const forgotten = this.store.listForgotten(peer).filter((f) => jaccard(tokens, new Set(tokenize(f.content))) >= FORGOTTEN_THRESHOLD);
    if (forgotten.length) {
      if (item.source !== "manual") return null;
      this.store.unforget(forgotten.map((f) => f.id));
    }
    const existing = this.store.listMemories(peer);
    let best = null;
    let bestSim = 0;
    for (const m of existing) {
      const sim = jaccard(tokens, this._statsOf(m).set);
      if (sim > bestSim) {
        bestSim = sim;
        best = m;
      }
    }
    if (best && bestSim >= DEDUPE_THRESHOLD) {
      const patch = { importance: Math.max(best.importance, importance), updated_at: now };
      if (content.length > best.content.length) {
        patch.content = content;
        const vec = await this._embed([content]);
        if (vec) patch.embedding = vec[0];
      }
      this.store.updateMemory(best.id, patch);
      return { id: best.id, merged: true };
    }
    const vec = await this._embed([content]);
    const kind = KINDS.has(item.kind) ? item.kind : "fact";
    const guess = emotionOf(content);
    const valence = Number.isFinite(Number(item.valence)) ? clamp(Number(item.valence), -1, 1) : guess.valence;
    const arousal = Number.isFinite(Number(item.arousal)) ? clamp(Number(item.arousal), 0, 1) : guess.arousal;
    const id = this.store.addMemory({
      peer,
      kind,
      content,
      importance,
      event_date: /^\d{4}-\d{2}-\d{2}$/.test(String(item.date ?? "")) ? item.date : null,
      now,
      pinned: item.pinned ? 1 : 0,
      source: item.source ?? "auto",
      embedding: vec?.[0] ?? null,
      stability: Number(item.stability) > 0 ? Number(item.stability) : initialStability(importance, arousal),
      valence,
      arousal,
      layer: item.layer ?? layerOf(kind),
      last_used_at: item.lastUsedAt ?? null,
    });
    const valid = new Set(existing.map((m) => m.id));
    for (const old of asArray(item.supersedes)) {
      if (valid.has(Number(old))) this.store.updateMemory(Number(old), { superseded_by: id, updated_at: now });
    }
    this._associate(peer, { id, content, event_date: /^\d{4}-\d{2}-\d{2}$/.test(String(item.date ?? "")) ? item.date : null }, existing, now);
    return { id, merged: false };
  }

  /**
   * 召回和 query 相关的记忆。
   * 相关度 = 本地 BM25（汉字单字 + 二字组）与向量余弦（可选）取高者；
   * 最终得分再叠加重要度和新近度；被用到的记忆会被"强化"（越聊越牢）。
   */
  /** 清晰度（R）：选了"永远记得"就一直是 1。 */
  _R(m, now) {
    return this.forgetting === "never" ? 1 : retrievability(m, now);
  }

  /** 启动效应强度 0~1：进程内记着直接/联想；重启后退回看 last_used_at（按顺带联想算）。 */
  _primeLevel(m, now) {
    const p = this._primed.get(m.id);
    if (p && now - p.at < PRIME_MS) return p.level;
    return m.last_used_at && now - m.last_used_at < PRIME_MS ? 0.5 : 0;
  }

  async recall(peer, query, { k = 6, touch = true, mood = 0 } = {}) {
    const mems = this.store.listMemories(peer);
    if (!mems.length) return [];
    const now = this.now();
    const today = localParts(now, this.tz);

    const docs = mems.map((m) => this._statsOf(m));
    const df = new Map();
    let totalLen = 0;
    for (const d of docs) {
      totalLen += d.len;
      for (const term of d.set) df.set(term, (df.get(term) ?? 0) + 1);
    }
    const avgLen = totalLen / docs.length || 1;
    const qTerms = [...new Set(tokenize(query))];
    const lexical = docs.map((d) => {
      let s = 0;
      for (const term of qTerms) {
        const f = d.tf.get(term);
        if (!f) continue;
        const n = df.get(term);
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
        const weight = termWeight(term, 0.6); // 汉字单字、英文常用词命中是弱证据
        s += (weight * idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.len) / avgLen));
      }
      return s;
    });

    let semantic = null;
    if (this.embedder && query.trim() && mems.some((m) => m.embedding)) {
      const qv = (await this._embed([query]))?.[0];
      if (qv) semantic = mems.map((m) => (m.embedding ? cosine(qv, m.embedding) : 0));
    }

    // 词法门槛随记忆总量自适应：库越大，越要求命中的是"稀有"词，常见字的偶然重合不算数
    const minLexical = MIN_LEXICAL_FACTOR * Math.log(1 + mems.length);
    const scored = mems.map((m, i) => {
      const lexRel = Math.min(1, lexical[i] / 8);
      const semRel = semantic ? clamp((semantic[i] - 0.3) / 0.5, 0, 1) : 0;
      const relevant = lexical[i] >= minLexical || (semantic ? semantic[i] >= MIN_SEMANTIC : false);
      // 日期触发：今天/明天要发生的事、周年（月-日相同），不管聊什么都该想起来
      const dated = m.event_date
        ? Math.abs(parseLocalDateTime(m.event_date, this.tz, "12:00") - parseLocalDateTime(today.date, this.tz, "12:00")) <= DAY ||
          m.event_date.slice(5) === today.md
        : false;
      const R = this._R(m, now);
      // 心情一致：难过时更容易想起难过的事，开心时更容易想起开心的事
      const congruent = Math.abs(mood) > 0.2 ? 0.06 * (1 - Math.abs((m.valence ?? 0) - mood) / 2) : 0;
      // 启动效应：半小时内刚想起过的，还在脑子里（直接想起的比顺带联想到的更"热"）
      const primed = 0.08 * this._primeLevel(m, now);
      const score = Math.max(lexRel, semRel) * 0.6 + (m.importance / 10) * 0.15 + R * 0.15 + (m.arousal ?? 0) * 0.08 + congruent + primed + (dated ? 0.5 : 0) + (m.pinned ? 0.3 : 0);
      return { mem: m, score, R, keep: relevant || dated || !!m.pinned };
    });

    // 记忆很少时全带上：宁可多给，也别让她"失忆"
    const pool = mems.length <= k ? scored : scored.filter((s) => s.keep);
    const picked = pool.sort((a, b) => b.score - a.score).slice(0, k);

    // 联想（扩散激活）：直接想起的记忆，会顺着连线把关联的记忆也带起来
    this.ensureLinks(peer);
    const pickedIds = new Set(picked.map((p) => p.mem.id));
    const byId = new Map(mems.map((m) => [m.id, m]));
    const act = new Map();
    const top = picked[0]?.score || 1;
    for (const seed of picked) {
      if (!seed.keep) continue;
      const strength = seed.score / top; // 越相关的记忆，激活越强
      for (const l of this.store.linksOf(seed.mem.id)) {
        const other = l.a === seed.mem.id ? l.b : l.a;
        if (pickedIds.has(other) || !byId.has(other)) continue;
        act.set(other, (act.get(other) ?? 0) + strength * l.weight);
      }
    }
    const assoc = [...act.entries()]
      .filter(([, a]) => a >= ASSOC_MIN)
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(1, Math.floor(k / 3)))
      .map(([id, a]) => ({ mem: byId.get(id), score: a, R: this._R(byId.get(id), now), via: "assoc" }));
    const all = [...picked, ...assoc];

    if (touch) {
      // 想起一次就巩固一次（快忘时想起，巩固得更多）
      for (const { mem, R, via } of all) {
        const S = mem.stability ?? initialStability(mem.importance, mem.arousal ?? 0);
        this.store.updateMemory(mem.id, { last_used_at: now, use_count: mem.use_count + 1, stability: strengthen(S, R) });
        const level = via ? 0.5 : 1;
        const prev = this._primed.get(mem.id);
        this._primed.set(mem.id, { at: now, level: prev && now - prev.at < PRIME_MS ? Math.max(prev.level, level) : level });
      }
      // 一起被想起的记忆，连线加强（越用越牢）
      const core = all.filter((x) => x.keep || x.via).slice(0, 4);
      for (let i = 0; i < core.length; i++) for (let j = i + 1; j < core.length; j++) this.store.strengthenLink(peer, core[i].mem.id, core[j].mem.id, HEBBIAN_STEP, now);
    }
    return all.map(({ mem, score, via, R }) => ({
      id: mem.id, kind: mem.kind, content: mem.content, importance: mem.importance, event_date: mem.event_date, created_at: mem.created_at,
      score, via: via ?? "direct", R, fuzzy: R < FUZZY_BELOW, valence: mem.valence ?? 0, arousal: mem.arousal ?? 0, layer: mem.layer ?? layerOf(mem.kind),
    }));
  }

  /**
   * 睡眠巩固（TA 睡着时做一次，像人睡觉时海马体把白天的记忆"重放"给大脑皮层）：
   *   1. 回放：这一天写下或想起过的重要、情绪强烈的记忆，稳定度提升；
   *   2. 归纳：彼此强关联、还没归纳过的几段经历，概括成一条稳定的"认识"（情景记忆 → 语义记忆）；
   *   3. 修剪：长期没被用到的弱连接变弱，太弱的剪掉（记忆本身永远不删）。
   */
  async consolidate(peer, { llm = null, personaName = "TA", userLabel = "对方", maxSchemas = 3 } = {}) {
    this.ensureLinks(peer);
    const now = this.now();
    const report = { at: now, replayed: 0, schemas: [], weakened: 0, pruned: 0 };
    const mems = this.store.listMemories(peer);
    const byId = new Map(mems.map((m) => [m.id, m]));

    for (const m of mems) {
      const recent = Math.max(m.created_at, m.last_used_at ?? 0) > now - DAY;
      if (recent && (m.importance >= 7 || (m.arousal ?? 0) >= 0.5)) {
        const S = m.stability ?? initialStability(m.importance, m.arousal ?? 0);
        this.store.updateMemory(m.id, { stability: Math.min(3650, S * 1.25) });
        report.replayed++;
      }
    }

    if (llm) {
      // 强关联的经历连成一团（并查集），每团至少 3 条才归纳
      const parent = new Map();
      const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
      const episodic = mems.filter((m) => (m.layer ?? layerOf(m.kind)) === "episodic" && !m.consolidated_at);
      for (const m of episodic) parent.set(m.id, m.id);
      for (const l of this.store.allLinks(peer)) {
        if (l.weight >= 0.45 && parent.has(l.a) && parent.has(l.b)) parent.set(find(l.a), find(l.b));
      }
      const groups = new Map();
      for (const m of episodic) {
        const r = find(m.id);
        if (!groups.has(r)) groups.set(r, []);
        groups.get(r).push(m);
      }
      const clusters = [...groups.values()].filter((g) => g.length >= 3).sort((a, b) => b.length - a.length).slice(0, maxSchemas);
      for (const cluster of clusters) {
        const members = cluster.slice(0, 8);
        let text = "";
        try {
          const res = await llm.chat({
            system: [{ text: "你在帮一个人整理记忆，只输出一句话。" + SAME_LANG }],
            messages: [{ role: "user", content: consolidatePrompt({ personaName, userLabel, members }) }],
            purpose: "consolidate",
            maxTokens: 2000,
          });
          text = String(res.text ?? "").replace(/^[「"“]|[」"”]$/g, "").trim();
        } catch (err) {
          this.log?.warn(`睡眠巩固：归纳失败：${err.message}`);
          continue;
        }
        if (!text || /\[?SKIP\]?/i.test(text) || text.length > 120) {
          for (const m of members) this.store.updateMemory(m.id, { consolidated_at: now });
          continue;
        }
        const kinds = members.map((m) => m.kind);
        const kind = kinds.filter((k) => k === "self").length > members.length / 2 ? "self" : kinds.filter((k) => k === "event").length > members.length / 2 ? "event" : "fact";
        const id = this.store.addMemory({
          peer,
          kind,
          content: text,
          importance: Math.max(...members.map((m) => m.importance)),
          now,
          source: "consolidation",
          stability: 120,
          valence: members.reduce((s, m) => s + (m.valence ?? 0), 0) / members.length,
          arousal: Math.max(...members.map((m) => m.arousal ?? 0)) * 0.6,
          layer: "semantic",
        });
        for (const m of members) {
          this.store.linkMemories(peer, id, m.id, 0.8, "schema", now);
          this.store.updateMemory(m.id, { consolidated_at: now });
        }
        report.schemas.push({ id, content: text, from: members.map((m) => m.id) });
      }
    }

    for (const l of this.store.allLinks(peer)) {
      if (l.weight < 0.3 && now - l.updated_at > 30 * DAY && byId.has(l.a) && byId.has(l.b)) {
        const w = l.weight * 0.85;
        if (w < 0.08) {
          this.store.deleteLink(l.a, l.b);
          report.pruned++;
        } else {
          this.store.setLinkWeight(l.a, l.b, w);
          report.weakened++;
        }
      }
    }
    return report;
  }

  /** 记忆系统的概况：各类记忆有多少、哪些已经模糊。 */
  systems(peer) {
    const now = this.now();
    const mems = this.store.listMemories(peer);
    let episodic = 0, semantic = 0, emotional = 0, fuzzy = 0, self = 0;
    for (const m of mems) {
      if ((m.layer ?? layerOf(m.kind)) === "semantic") semantic++;
      else episodic++;
      if ((m.arousal ?? 0) >= 0.5) emotional++;
      if (this._R(m, now) < FUZZY_BELOW) fuzzy++;
      if (m.kind === "self") self++;
    }
    const us = mems.filter((m) => m.kind === "event").length;
    return { total: mems.length, you: mems.length - self - us, us, episodic, semantic, emotional, fuzzy, self, links: this.store.countLinks(peer) };
  }

  /** 偶尔"突然想起"的一件事：今天是它的纪念日，或者是一件难忘、但有一阵没想起的事。 */
  pickReminiscence(peer, rng = Math.random) {
    const now = this.now();
    const today = localParts(now, this.tz);
    const mems = this.store.listMemories(peer).filter((m) => now - (m.last_used_at ?? m.created_at) > 3 * DAY);
    const anniversary = mems.find((m) => m.event_date && m.event_date.slice(5) === today.md && m.event_date.slice(0, 4) !== String(today.y));
    if (anniversary) return { ...anniversary, why: "anniversary" };
    const pool = mems.filter((m) => m.importance >= 6 && (m.arousal ?? 0) >= 0.4 && (m.valence ?? 0) >= 0);
    if (!pool.length) return null;
    const total = pool.reduce((s, m) => s + (m.arousal ?? 0), 0);
    let r = rng() * total;
    for (const m of pool) if ((r -= m.arousal ?? 0) <= 0) return { ...m, why: "memorable" };
    return { ...pool[0], why: "memorable" };
  }

  /**
   * 记忆网络：给页面画图用。
   * 节点 = 每条记忆 + 几个"中枢"（关于你 / TA 自己 / 你们之间，以及 TA 生活里的人）；
   * 连线 = 记忆之间的关联（含强度）+ 记忆连到它所属的中枢。
   */
  graph(peer, { youLabel = "你", selfLabel = "TA", usLabel = "你们" } = {}) {
    this.ensureLinks(peer);
    const mems = this.store.listMemories(peer);
    const ids = new Set(mems.map((m) => m.id));
    const hubOf = (kind) => (kind === "self" ? "hub:self" : kind === "event" ? "hub:us" : "hub:you");
    const nodes = [
      { id: "hub:you", hub: true, label: youLabel },
      { id: "hub:self", hub: true, label: selfLabel },
      { id: "hub:us", hub: true, label: usLabel },
    ];
    const links = [];
    for (const name of this.entities) {
      const linked = mems.filter((m) => m.content.includes(name));
      if (!linked.length) continue;
      nodes.push({ id: `ent:${name}`, hub: true, entity: true, label: name });
      for (const m of linked) links.push({ source: m.id, target: `ent:${name}`, weight: 0.5, kind: "entity" });
    }
    for (const m of mems) {
      const R = this._R(m, this.now());
      nodes.push({
        id: m.id, kind: m.kind, content: m.content, importance: m.importance, uses: m.use_count, source: m.source, date: m.event_date,
        created_at: m.created_at, last_used_at: m.last_used_at, layer: m.layer ?? layerOf(m.kind), R: Math.round(R * 100) / 100,
        stability: Math.round((m.stability ?? initialStability(m.importance, m.arousal ?? 0)) * 10) / 10, valence: m.valence ?? 0, arousal: m.arousal ?? 0,
        consolidated: !!m.consolidated_at,
      });
      links.push({ source: m.id, target: hubOf(m.kind), weight: 0.25, kind: "hub" });
    }
    for (const l of this.store.allLinks(peer)) {
      if (ids.has(l.a) && ids.has(l.b)) links.push({ source: l.a, target: l.b, weight: l.weight, kind: l.kind });
    }
    // 没有任何记忆连到的中枢不画
    const used = new Set(links.flatMap((l) => [l.source, l.target]));
    return { nodes: nodes.filter((n) => !n.hub || used.has(n.id)), links };
  }

  profileLines(peer) {
    return this.store.getProfile(peer).map((p) => `${p.key}：${p.value}`);
  }

  /** 让模型从一段聊天里提炼长期记忆，并落库。返回提炼结果，供引擎更新心情/亲密度。 */
  async reflect(peer, { llm, messages, personaName, userLabel }) {
    const now = this.now();
    const userText = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
    const related = await this.recall(peer, userText, { k: 8, touch: false });
    const followups = this.store.openFollowups(peer);
    const prompt = buildReflectPrompt({
      personaName,
      userLabel,
      now,
      tz: this.tz,
      profile: this.profileLines(peer),
      related,
      followups,
      messages,
    });
    const res = await llm.chat({
      system: [{ text: "你是一个严谨的记忆整理助手，只输出符合要求的 JSON。" + SAME_LANG }],
      messages: [{ role: "user", content: prompt }],
      purpose: "reflect",
    });
    const data = extractJson(res.text);
    if (!data || typeof data !== "object") {
      this.log?.warn("记忆整理：模型没有返回可解析的 JSON，这批消息下次再整理");
      return { invalid: true };
    }

    for (const p of asArray(data.profile)) {
      const key = String(p?.key ?? "").trim().slice(0, 20);
      const value = String(p?.value ?? "").trim().slice(0, 200);
      if (key && value) this.store.setProfile(peer, key, value, now);
    }
    let added = 0;
    for (const m of asArray(data.memories)) {
      const r = await this.add(peer, m);
      if (r && !r.merged) added++;
    }
    const openTopics = followups.map((f) => new Set(tokenize(f.topic)));
    for (const f of asArray(data.followups)) {
      const topic = String(f?.topic ?? "").trim().slice(0, 60);
      const due = parseLocalDateTime(f?.due, this.tz, "19:00");
      if (!topic || !due) continue;
      const tokens = new Set(tokenize(topic));
      if (openTopics.some((t) => jaccard(t, tokens) >= 0.6)) continue;
      this.store.addFollowup({ peer, topic, hint: String(f.hint ?? "").slice(0, 80) || null, due_at: Math.max(due, now), now });
      openTopics.push(tokens);
    }
    const openIds = new Set(followups.map((f) => f.id));
    for (const id of asArray(data.closed_followups)) {
      if (openIds.has(Number(id))) this.store.closeFollowup(Number(id), now);
    }
    return { added, mood: data.mood ?? null, intimacyDelta: clamp(Math.round(Number(data.intimacy_delta) || 0), -3, 3) };
  }
}

function transcript(messages, personaName, tz) {
  return messages
    .map((m) => {
      const lp = localParts(m.ts, tz);
      return `[${lp.md} ${lp.hm}] ${m.role === "user" ? "对方" : personaName}：${m.content}`;
    })
    .join("\n");
}

export function buildReflectPrompt({ personaName, userLabel, now, tz, profile, related, followups, messages }) {
  const lp = localParts(now, tz);
  return `下面是「${personaName}」和「${userLabel}」最近的一段微信聊天。请从中提炼值得长期记住的信息，只输出 JSON，不要解释。

当前时间：${lp.date} ${lp.weekdayLabel} ${lp.hm}

【已有的长期档案】
${profile.length ? profile.map((l) => `- ${l}`).join("\n") : "（空）"}

【已有的相关记忆】
${related.length ? related.map((m) => `#${m.id} ${m.content}`).join("\n") : "（空）"}

【还没了结的惦记】
${followups.length ? followups.map((f) => `#${f.id} ${f.topic}`).join("\n") : "（空）"}

【聊天记录】
${transcript(messages, personaName, tz)}

输出格式：
{
  "profile": [{"key": "称呼/生日/所在城市/职业 等", "value": "……"}],
  "memories": [{"content": "一句独立完整的话", "kind": "event|preference|person|plan|feeling|fact|self", "importance": 1到10, "valence": "这件事的情绪色彩 -1（很难过）到 1（很开心）", "arousal": "情绪有多强烈 0（平淡）到 1（非常强烈）", "date": "YYYY-MM-DD 或 null", "supersedes": [被这条更新或推翻的已有记忆编号]}],
  "followups": [{"topic": "之后值得主动问起的事", "due": "YYYY-MM-DDTHH:MM", "hint": "怎么问比较自然"}],
  "closed_followups": [已经聊过、不用再惦记的编号],
  "mood": {"label": "${personaName}此刻的心情（两三个字）", "valence": -1到1, "energy": 0到1, "reason": "一句话原因"},
  "intimacy_delta": -3到3的整数
}

要求：
- 只记有长期价值的内容：对方的个人信息、喜好和雷区、重要的人、经历、计划、情绪状态、两人之间的约定和梗。寒暄和没有信息量的话不记。
- 「${personaName}」在聊天里说到的关于自己的事（今天做了什么、去了哪、打算干什么、对某件事的看法）也要记下，kind 填 self，用「我」开头——以后要和这些说法保持一致。
- profile 只放关于对方的稳定事实；memories 每条独立成句、不依赖上下文，用「我」指代${personaName}、用「对方」指代聊天对象，相对时间（明天、下周五）换算成具体日期填进 date。
- 不要重复已有记忆；如果是对已有记忆的更新或纠正，用 supersedes 指向旧编号。
- followups 只在对方提到了有明确后续的事时才写（考试、面试、看病、出行、等结果……），due 填"到这个时间问起来比较自然"的时刻。
- importance：10 = 人生大事或核心身份；7-9 = 重要的人和事、强烈的情绪；4-6 = 一般喜好和近况；1-3 = 琐事。
- intimacy_delta：这段聊天让两人更近了填正数，闹了不愉快填负数，平平常常填 0。
- 没有可记的内容时，对应数组留空。`;
}

export function consolidatePrompt({ personaName, userLabel, members }) {
  return `你是「${personaName}」。下面几条是你记得的、彼此相关的经历（「对方」指${userLabel}）：
${members.map((m) => `- ${m.content}`).join("\n")}

像人睡了一觉之后那样，把它们概括成一条稳定的认识或规律（比如「对方工作很忙，经常加班到很晚」「我们一有空就去吃火锅」）。
要求：一句话，独立完整，用「我」指你自己、「对方」指${userLabel}；只说这些经历里共同体现出来的东西，不要编造。概括不出有意义的规律就只输出 [SKIP]。`;
}

export function buildDiaryPrompt({ personaName, userLabel, day, messages, tz }) {
  return `你是「${personaName}」。下面是你在 ${day} 这天和「${userLabel}」的微信聊天。请用第一人称写一小段当天的日记（不超过 120 字）：聊了什么、对方的状态、你的感受、有没有没说完的话。只输出日记正文。

${transcript(messages, personaName, tz)}`;
}

export function buildLifePrompt({ personaName, card, day, weekdayLabel, previous }) {
  return `你在为角色「${personaName}」安排今天（${day} ${weekdayLabel}）生活里发生的 3 件具体小事，让这个角色像真的在过日子。

【人物设定】
${truncate(card, 1200)}

${previous.length ? `【前几天发生过的事（不要重复）】\n${previous.map((l) => `- ${l}`).join("\n")}\n\n` : ""}要求：
- 符合人物的职业、作息、爱好和所在城市，是普通人日常里会发生的小事（吃了什么、遇到谁、工作上的小插曲、看到的有趣东西）。
- 每条一句话，20 字以内，第一人称省略主语，口语化。
- 不要提到聊天对象。
只输出 JSON 数组，例如 ["……", "……", "……"]`;
}

/** 把召回的记忆格式化成提示词里的一行。 */
export function memoryLine(mem, now, tz) {
  return `（${agoLabel(mem.created_at, now, tz)}${mem.fuzzy ? "，记不太清了" : ""}）${mem.content}`;
}
