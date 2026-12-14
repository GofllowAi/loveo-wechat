// 引擎：把人设、记忆、内心状态、真人节奏串成一个"会聊天的人"。与渠道无关——
// 微信、终端、网页、OpenClaw 都只是实现了 { id, send(peer, text), typing?(peer, on) } 的渠道。
import { EventEmitter } from "node:events";
import { isCommand, runCommand } from "./commands.js";
import { bubbleLimits, extractThought, isSkip, planDelivery, toBubbles } from "./humanize.js";
import { CorpusIndex } from "./importer/corpus.js";
import { BANDS, habitShape, latinMain, openerShape, styleMatch } from "./importer/style.js";
import { tr } from "./i18n/index.js";
import { Memory, buildDiaryPrompt, buildLifePrompt } from "./memory.js";
import { StateManager, bumpIntimacy, moodNow, relationshipStage, rhythmAt, setMood, setMoodLabel } from "./mind.js";
import { decideProactive, markProactive, recallTopic, syncProactiveDay } from "./proactive.js";
import { THINK_FORMAT, buildHistory, thinkNudge, thoughtOnly, weaveThoughts, buildStableSystem, buildVolatileSystem, currentBurst, proactiveDirective } from "./prompt.js";
import { SAME_LANG, asArray, extractJson, inLang, silentLogger, sleep as realSleep } from "./util/misc.js";
import { clamp, termWeight, tokenize } from "./util/text.js";
import { isHardTime, isUpset, offerPrompt, peerSentSticker, pickChoices, placeStickers, rollPlace, rollSticker, settleOwed, stickerHabit, stickerText, takeStickers, turnRate } from "./stickers.js";
import { DAY, HOUR, MINUTE, dayStartTs, localParts } from "./util/time.js";
import { rewriteNote, voiceIssues } from "./voicecheck.js";

const LENGTH_HINT = {
  shorter: "（这次回得比平时更简短一点：少说几句，每句短一点。）",
  longer: "（这次可以比平时多说一点，把想说的说完整。）",
};

/** 在最后一条（对方的）消息后面附一句系统提醒：只在这次请求里，不写进聊天记录。 */
function withNote(messages, note) {
  const out = messages.map((m) => ({ ...m }));
  const last = out.at(-1);
  if (last?.role === "user") last.content += `\n${note}`;
  else out.push({ role: "user", content: note });
  return out;
}

export class Companion extends EventEmitter {
  constructor({ cfg, store, llm, utilityLlm = llm, embedder = null, persona, corpus = null, now = Date.now, rng = Math.random, sleep = realSleep, log = silentLogger }) {
    super();
    this.cfg = cfg;
    this.store = store;
    this.llm = llm;
    // 写日记、记忆、生活小事都走它：非中文聊天时点名用聊天的语言写（style.lang 是导入时认出来的）
    this.utilityLlm = inLang(utilityLlm, persona.style?.lang);
    this.persona = persona;
    this.now = now;
    this.rng = rng;
    this.sleep = sleep;
    this.log = log;
    this.tz = cfg.user.timezone;
    this.state = new StateManager({ store, persona, now });
    this.memory = new Memory({ store, embedder, now, tz: this.tz, log, forgetting: cfg.memory?.forgetting });
    this.memory.setEntities((persona.brain?.people ?? []).map((p) => p.name));
    this.corpus = corpus ?? new CorpusIndex(store.allCorpus());
    this.think = cfg.mind?.innerThought !== false;
    this.channels = new Map();
    this.sessions = new Map();
    this.jobs = new Map(); // 后台任务（整理记忆、写日记…），按 key 去重
    this.tickMinutes = 1;
    this._ticker = null;
  }

  /** 固定提示词。放没放表情包，里面的说法不一样；别的都不变，模型那边能一直用缓存。 */
  get stableSystem() {
    const stickers = this._stickers().length > 0;
    if (this._stable?.stickers !== stickers) this._stable = { stickers, text: buildStableSystem(this.persona, { think: this.think, stickers }) };
    return this._stable.text;
  }

  // ---------- 渠道 ----------
  attach(channel) {
    this.channels.set(channel.id, channel);
    return channel;
  }

  userLabel(peer) {
    const named = this.store.getProfile(peer).find((p) => p.key === "称呼");
    return named?.value || this.persona.userCall || this.cfg.user.name || "对方";
  }

  _session(peer) {
    let s = this.sessions.get(peer);
    if (!s) this.sessions.set(peer, (s = { timer: null, running: false, abort: null, rerun: false }));
    return s;
  }

  // ---------- 入站 ----------
  /**
   * 渠道收到一条用户消息时调用。不会立刻回复：先等对方把话说完（debounce），
   * 如果她正在"打字"发上一轮的气泡，没发出去的那几条会被作废，连同新消息重新组织回复。
   */
  async receive({ channel, peer, text, ts = this.now(), meta = null }) {
    const content = String(text ?? "").trim();
    if (!content) return;
    this.attach(channel);
    if (isCommand(content)) {
      const reply = await runCommand(this, peer, content);
      if (reply) await channel.send(peer, reply);
      this.emit("command", { peer, text: content, reply });
      return;
    }
    if (meta?.messageId && this.store.hasInbound(peer, meta.messageId)) return; // 重启后服务器重发的同一条
    this._recordUser(peer, content, ts, channel.id, meta);
    if (this.state.get(peer).paused) return;
    const sess = this._session(peer);
    sess.abort?.abort();
    clearTimeout(sess.timer);
    const wait = this.cfg.humanize.debounceMs;
    if (wait <= 0) return this._turn(peer);
    sess.timer = setTimeout(() => {
      sess.timer = null;
      this._turn(peer).catch((err) => this._fail(peer, err));
    }, wait);
  }

  _recordUser(peer, content, ts, channelId, meta) {
    const id = this.store.addMessage({ peer, role: "user", content, ts, channel: channelId, meta });
    const day = localParts(ts, this.tz).date;
    this.state.update(peer, (s) => {
      s.firstMetAt ??= ts;
      s.lastUserAt = ts;
      s.channel = channelId;
      s.proactive.unanswered = 0;
      bumpIntimacy(s, day);
    });
    this.emit("user", { peer, text: content, ts });
    return id;
  }

  _fail(peer, err) {
    this.log.error(`[${peer}] ${err.stack ?? err.message}`);
    this.emit("error", { peer, error: err });
  }

  async _turn(peer) {
    const sess = this._session(peer);
    if (sess.running) {
      sess.rerun = true;
      return;
    }
    sess.running = true;
    try {
      do {
        sess.rerun = false;
        const ac = new AbortController();
        sess.abort = ac;
        await this._respond(peer, ac.signal);
        sess.abort = null;
      } while (sess.rerun);
    } catch (err) {
      this._fail(peer, err);
    } finally {
      sess.running = false;
      sess.abort = null;
    }
    this._afterTurn(peer);
  }

  // ---------- 生成 ----------
  async _context(peer, { directive = null, topic = "", stickers = false } = {}) {
    const now = this.now();
    const rows = this.store.recentMessages(peer, this.cfg.memory.historyMessages);
    const burst = currentBurst(rows);
    const state = this.state.get(peer);
    const rhythm = rhythmAt(this.persona, now, this.tz);
    const today = localParts(now, this.tz).date;
    // 主动开口时按「起因 + 最近几条聊天」去想事。以前拿整段指令去想，指令里「主动找对方」「别责怪对方不回消息」这些固定的话
    // 每次都一样，想起来的也总是同几条（测评里同一条「对方头疼」20 次主动开口次次都在），于是次次问同一件事
    const query = directive ? `${topic}\n${rows.slice(-4).map((r) => r.content).join("\n")}` : burst.text;
    const memories = await this.memory.recall(peer, query, { k: this.cfg.memory.recallK, mood: moodNow(state, now).valence });
    if (memories.length) {
      // 工作记忆：此刻脑子里装着的（容量有限，半小时没再用到就出去了）
      const ids = new Set(memories.map((m) => m.id));
      this.state.update(peer, (s) => {
        s.working = [...(s.working ?? []).filter((w) => now - w.ts < 30 * MINUTE && !ids.has(w.id)), ...memories.map((m) => ({ id: m.id, ts: now }))].slice(-9);
      });
    }
    // 每说一次话（回你、或者主动找你）都发一次，没想起什么也发（ids 为空）：设置台的记忆神经网络据此"跳动"一次
    this.emit("recall", { peer, ids: memories.map((m) => m.id), assoc: memories.filter((m) => m.via === "assoc").map((m) => m.id), proactive: !!directive, at: now });
    // 复刻角色：找出 TA 在类似情境下真实说过的话
    // 纠正过的说法单独拿出来，要求照着回；普通的真实片段只学语气
    const corrections = !directive && this.corpus.size ? this.corpus.corrections(burst.text, { k: 2 }) : [];
    // 对方这句太短、或者只有 ok、lol 这种没内容的词：带上 TA 上一句一起找，话题才对得上
    const corpusQuery = burst.text.length >= 4 && tokenize(burst.text).some((t) => termWeight(t) === 1) ? burst.text : `${burst.lastBot}\n${burst.text}`;
    const examples = !directive && this.corpus.size ? this.corpus.search(corpusQuery, { k: 6, rng: this.rng, exclude: (r) => corrections.includes(r) }) : [];
    const volatile = buildVolatileSystem({
      persona: this.persona,
      state,
      rhythm,
      now,
      tz: this.tz,
      userLabel: this.userLabel(peer),
      profile: this.store.getProfile(peer),
      memories,
      diary: this.store.recentDiary(peer, 3),
      followups: this.store.openFollowups(peer),
      life: this.store.lifeOf(peer, today),
      gapMs: burst.gapMs,
      examples,
      corrections,
      said: directive ? "" : burst.text,
    });
    const messages = buildHistory(this.think ? weaveThoughts(rows, state.thoughts) : rows);
    if (directive) {
      const last = messages.at(-1);
      if (last?.role === "user") last.content += `\n\n${directive}`;
      else messages.push({ role: "user", content: directive });
    }
    // 先想再说：紧挨着要回的那条消息再提醒一次格式（只在这次请求里，不写进聊天记录）
    if (this.think && messages.at(-1)?.role === "user") messages.at(-1).content += `\n\n${thinkNudge(messages.at(-1).content)}`;
    const lengthHint = LENGTH_HINT[this.cfg.humanize.length] ?? "";
    const offer = stickers ? this._stickerOffer(peer, { rows, burst, corrections, proactive: !!directive }) : null;
    const tail = [volatile, lengthHint, offerPrompt(offer ?? {}), this.think ? THINK_FORMAT : ""].filter(Boolean).join("\n\n");
    return { system: [{ text: this.stableSystem, cache: true }, { text: tail }], messages, rhythm, burst, memories, examples, corrections, offer };
  }

  async _generate(peer, opts = {}) {
    const shape = opts.reason && this.persona.kind === "clone" ? openerShape(this.corpus.openers, this.persona.style) : null;
    const ctx = await this._context(peer, opts.reason ? { directive: proactiveDirective(opts.reason, this.corpus.sampleOpeners(3, this.rng), shape), topic: opts.topic ?? "", stickers: opts.stickers } : opts);
    if (!ctx.messages.length) return { bubbles: [], stickers: [], ctx, raw: "" };
    const out = await this._say({
      system: ctx.system,
      messages: ctx.messages,
      shape,
      purpose: opts.reason ? "proactive" : "chat",
      peer,
      said: opts.reason ? "" : ctx.burst.text,
      proactive: !!opts.reason,
      refusal: opts.reason ? "[SKIP]" : "这个我不太想聊\n换个话题嘛",
      offer: ctx.offer,
    });
    const { raw, thought, mood, bubbles, stickers } = out;
    if (thought || mood) this._think(peer, thought, mood);
    if (out.skip) return { bubbles: [], stickers: [], ctx, raw, thought };
    // 回了话却没写心里话（有的模型时不时漏掉，外语聊天更常见）：另外补问一句。
    // 试聊会等它；微信那边先发消息，心里话在后台补上，不耽误回复。
    const sent = [...(bubbles ?? []), ...(stickers ?? []).map((s) => stickerText(s.sticker))];
    const backfill = this.think && !opts.reason && sent.length && !thought ? this._backfillThought.bind(this, peer, ctx, sent, this.now()) : null;
    return { bubbles, stickers, ctx, raw, thought, backfill, rewrites: out.rewrites };
  }

  /**
   * 调模型、拆成气泡。两种情况再要一次：
   * - 只写了心里话、一句话都没说出来（回你的时候不能干晾着）；
   * - 回出来的话不像本人：AI、客服腔，或者出了戏（写代码、列清单、一口气一大段、说出系统设定）。
   *   带着提醒重写一次，两次里挑问题少的。
   * 心里话取最近一次写了的。主动开口时模型说 [SKIP] 就不发。
   * offer：这次能发表情包时手头有哪些（见 _stickerOffer）；挑中的放在返回的 stickers 里，at 是放在第几条话之后。
   */
  async _say({ system, messages, purpose, peer = null, said = "", proactive = false, refusal = "", shape = null, offer = null }) {
    const lim = this._limits();
    // 一次几条、每条多长的目标：主动开口按 TA 以前主动开口的样子，回话按 TA 平时的样子；"消息长短"设置再调一下
    const habit = shape ?? (this.persona.kind === "clone" ? habitShape(this.persona.style) : null);
    const scale = { shorter: 0.7, longer: 1.35 }[this.cfg.humanize.length] ?? 1;
    const target = habit ? { ...habit, len: habit.len * scale } : null;
    // 这次回复最长合理到多少（超过就算"一口气写了一大段"）：中文按字，主要说英文的按词
    const words = latinMain(this.persona.style) ? this.persona.style.latin.words?.p90 : 0;
    const maxUnits = words ? Math.max(40, lim.maxBubbles * words * 3) : Math.max(60, lim.maxBubbles * lim.maxLen * 2);
    const some = (c) => c.bubbles.length + c.stickers.length > 0; // 只发一张表情包也算回了
    let best = null;
    let thought = "";
    let mood = "";
    let note = "";
    let empty = 0;
    let typeOnly = ""; // 没让它发表情包、它却只写了一张：再要一次时提醒它打字
    let rewrites = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      let raw;
      try {
        const res = await this.llm.chat({ system, messages: note || typeOnly ? withNote(messages, note || typeOnly) : messages, purpose });
        raw = res.text;
        if (peer !== null) this.emit("usage", { peer, usage: res.usage, model: res.model });
      } catch (err) {
        if (err.code !== "refusal") throw err;
        raw = refusal;
      }
      const r = extractThought(raw);
      thought = r.thought || thought;
      mood = r.mood || mood;
      if (proactive && isSkip(r.text)) return { raw, thought, mood, bubbles: [], stickers: [], skip: true, rewrites };
      const taken = takeStickers(r.text, offer);
      const bubbles = toBubbles(taken.text, { ...lim, name: this.persona.name, style: this.persona.style, shape: target, rng: this.rng });
      const issues = bubbles.length ? voiceIssues(taken.text, { said, maxUnits, own: (x) => this._saidBefore(x) }) : [];
      const cand = { raw, bubbles, issues, stickers: placeStickers(taken.picks, taken.lines, bubbles.length) };
      if (!best || (some(cand) && (!some(best) || cand.issues.length <= best.issues.length))) best = cand;
      if (!some(cand) && !proactive && empty++ < 1) {
        if (taken.marks) typeOnly = "（系统提示，不是对方发的消息：这次发不了表情包，打字回。）";
        continue;
      }
      if (issues.length && !note) {
        note = rewriteNote(issues, { think: this.think });
        rewrites++;
        this.log?.debug?.(`回复不像本人（${issues.map((i) => i.kind).join("、")}），重写一次`);
        continue;
      }
      break;
    }
    return { raw: best.raw, thought, mood, bubbles: best.bubbles, stickers: best.stickers, issues: best.issues, skip: false, rewrites };
  }

  /** TA 在真实记录里自己说过这句（或这个说法）：那就是 TA 的话，不算 AI 腔。 */
  _saidBefore(phrase) {
    const needle = String(phrase).toLowerCase();
    return this.corpus.rows.some((r) => String(r.reply ?? "").toLowerCase().includes(needle));
  }

  /** 补一句心里话：带着刚才的上下文和 TA 刚发的话，只要（心里：……。心情：……）那一行。出错就算了。 */
  async _backfillThought(peer, ctx, bubbles, ts) {
    try {
      const reply = bubbles.join("\n");
      const messages = [...ctx.messages, { role: "assistant", content: reply }, { role: "user", content: thoughtOnly(reply) }];
      const res = await this.llm.chat({ system: ctx.system, messages, purpose: "thought" });
      this.emit("usage", { peer, usage: res.usage, model: res.model });
      const r = extractThought(res.text);
      if (!r.thought && !r.mood) return null;
      this._think(peer, r.thought, r.mood, ts);
      return { thought: r.thought, mood: r.mood };
    } catch (err) {
      this.log?.warn?.(`补心里话失败：${err.message}`);
      return null;
    }
  }

  /**
   * 原话对照：从聊天记录里挑几段真实对话，让 TA 在同样的情境下回一遍，和 TA 当时的原话放在一起比。
   * 只是试一下：不写聊天记录、不改心情和记忆；示范对话和检索参考里都不带这段原话（也不带和它连着的片段），免得"抄答案"。
   */
  async rehearse(peer, { k = 6, rng = this.rng } = {}) {
    const pool = this.corpus.rows.filter((r) => r.source === "import" && r.prompt && r.prompt.length <= 80 && r.reply.length <= 160);
    if (!pool.length) return { samples: [], match: null };
    const sorted = [...pool].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
    const picks = new Set();
    for (let guard = 0; picks.size < Math.min(k, sorted.length) && guard < 300; guard++) {
      // 一半从最近的记录里挑（最能代表现在的 TA），一半从更早的里挑
      const recent = picks.size % 2 === 0;
      const lo = recent ? Math.floor(sorted.length * 0.6) : 0;
      const hi = recent ? sorted.length : Math.ceil(sorted.length * 0.6);
      picks.add(sorted[Math.min(sorted.length - 1, lo + Math.floor(rng() * Math.max(1, hi - lo)))]);
    }
    const samples = [];
    for (const ex of picks) samples.push(await this._rehearseOne(peer, ex));
    return { samples, match: styleMatch(samples.map((s) => s.real), samples.map((s) => s.clone), tr) };
  }

  async _rehearseOne(peer, ex) {
    const at = ex.ts ?? this.now();
    const rows = [];
    for (const line of ex.before ? ex.before.split("\n") : []) {
      const m = /^([^：]{1,20})：(.*)$/.exec(line);
      if (!m) continue;
      rows.push({ role: m[1] === "你" ? "assistant" : "user", content: m[1] === "你" || m[1] === "对方" ? m[2] : line, ts: at });
    }
    for (const l of ex.prompt.split("\n")) rows.push({ role: "user", content: l, ts: at });
    const burst = currentBurst(rows);
    const memories = await this.memory.recall(peer, burst.text, { k: this.cfg.memory.recallK, touch: false });
    const leak = leaksAnswer(ex);
    const corrections = this.corpus.corrections(burst.text, { k: 2, exclude: leak });
    const examples = this.corpus.search(burst.text, { k: 6, rng: this.rng, exclude: (r) => leak(r) || corrections.includes(r) });
    // 固定提示词里的示范对话也可能正好是这一段（或者和它连着），这次重答先拿掉
    const anchors = this.persona.anchors ?? [];
    const kept = anchors.filter((a) => !leak(a));
    const stable = kept.length === anchors.length ? this.stableSystem : buildStableSystem({ ...this.persona, anchors: kept }, { think: this.think, stickers: this._stickers().length > 0 });
    const volatile = buildVolatileSystem({
      persona: this.persona, state: this.state.get(peer), rhythm: rhythmAt(this.persona, at, this.tz), now: at, tz: this.tz, userLabel: this.userLabel(peer),
      profile: this.store.getProfile(peer), memories, diary: [], followups: [], life: [], gapMs: 0, examples, corrections, said: burst.text,
    });
    // 和真聊天走同一套：不像本人就重写一次
    const { thought, bubbles } = await this._say({ system: [{ text: stable, cache: true }, { text: volatile }], messages: buildHistory(rows), purpose: "chat", said: burst.text });
    return { id: ex.id ?? null, before: ex.before, prompt: ex.prompt, real: ex.reply, clone: bubbles.join("\n"), thought: thought ?? "", ts: ex.ts ?? null };
  }

  /** 原话对照里觉得"不像"：这段原话以后被优先参考。 */
  rateRehearsal(id, like) {
    const row = this.corpus.rows.find((r) => r.id === id);
    if (!row || like) return false;
    row.weight = Math.max(row.weight ?? 1, 2.5);
    this.store.setCorpusWeight(id, row.weight);
    return true;
  }

  /** 每次最多几条、每条最多几个字：按 TA 的统计，再按"消息长短"设置微调。 */
  _limits() {
    const l = bubbleLimits(this.persona.style, { maxBubbles: this.cfg.humanize.maxBubbles, maxLen: this.cfg.humanize.maxBubbleLen });
    if (this.cfg.humanize.length === "shorter") return { maxBubbles: Math.max(1, l.maxBubbles - 1), maxLen: Math.max(8, Math.round(l.maxLen * 0.7)) };
    if (this.cfg.humanize.length === "longer") return { maxBubbles: Math.min(8, l.maxBubbles + 1), maxLen: Math.round(l.maxLen * 1.35) };
    return l;
  }

  /** 记下 TA 此刻的心里话和心情：心情会影响接下来的语气，心里话会带进下一轮。 */
  _think(peer, text, mood, ts = this.now()) {
    this.state.update(peer, (s) => {
      s.thoughts = [...(s.thoughts ?? []), { ts, text, mood }].slice(-8);
      if (mood) setMoodLabel(s, mood, ts, text.slice(0, 40));
    });
    this.emit("thought", { peer, text, mood, ts });
  }

  // ---------- 表情包 ----------
  /** 能发的表情包：用户放了、写了意思，而且没选「不发」。 */
  _stickers() {
    return this.cfg.stickers?.level === "off" ? [] : this.store.listStickers().filter((s) => s.name);
  }

  /**
   * 这一轮发不发表情包，由程序按 TA 的频率定，不交给模型（它不是次次都发、就是从来不发）。
   * 返回 { p: 这轮平均该有多大可能, choices: 能挑的（空 = 这轮不发）, place, max, cues }；压根没有表情包时返回 null。
   */
  _stickerOffer(peer, { rows, burst, corrections, proactive }) {
    const list = this._stickers();
    if (!list.length) return null;
    const habit = stickerHabit(this.persona.style?.stickers);
    const p = turnRate(habit, this.cfg.stickers?.level, { afterSticker: !proactive && peerSentSticker(burst.text) });
    const offer = { p, choices: [], cues: habit.cues };
    // 对方正难受、吵架，或者这句话用户纠正过该怎么回：这轮不发，机会留到后面
    const now = this.now();
    const lately = rows.filter((r) => r.role === "user" && now - r.ts < 10 * MINUTE).slice(-6).map((r) => r.content);
    const state = this.state.get(peer);
    if (isHardTime([...lately, burst.text].join("\n")) || isUpset(moodNow(state, now).label) || corrections.length) return offer;
    if (!rollSticker(p, state.stickerOwed ?? 0, this.rng)) return offer;
    return { ...offer, choices: pickChoices(list, this.rng), ...rollPlace(habit, this.rng, { alone: !proactive }) };
  }

  /** 一轮说完：记一笔，这次该发多少、实际发没发（见 stickers.js 的 settleOwed）。 */
  _settleStickers(peer, offer, sent) {
    if (!offer) return;
    this.state.update(peer, (s) => {
      s.stickerOwed = settleOwed(s.stickerOwed ?? 0, offer.p, sent);
    });
  }

  /** 发一张表情包。发不出去（图刚被删、上传失败）就跳过这张，不影响别的话。 */
  async _sendSticker(peer, channel, sticker) {
    const data = this.store.stickerData(sticker.id);
    if (!data) return false;
    try {
      await channel.sendSticker(peer, { ...sticker, data });
      return true;
    } catch (err) {
      this.log.warn(`表情包「${sticker.name}」没发出去，跳过：${err.message}`);
      return false;
    }
  }

  _plan(bubbles, ctx, stickers = []) {
    const plan = this._planText(bubbles, ctx);
    const speed = this.cfg.humanize.speed * (this.cfg.humanize.realism === "fast" ? 0.5 : 1);
    // 从后往前插，前面的位置不会被挤动。挑表情包也要花一两秒
    for (const { sticker, at } of [...stickers].reverse()) {
      const { id, name, mime, animated } = sticker;
      plan.items.splice(at, 0, { text: stickerText(sticker), sticker: { id, name, mime, animated }, typingMs: Math.round((900 + 1700 * this.rng()) * speed), pauseMs: at < plan.items.length ? Math.round(400 * speed) : 0 });
    }
    return plan;
  }

  _planText(bubbles, ctx) {
    const hh = localParts(this.now(), this.tz).hh;
    return planDelivery(bubbles, {
      cps: this.persona.typingCps,
      speed: this.cfg.humanize.speed,
      rhythm: ctx.rhythm,
      incomingChars: ctx.burst.chars,
      realism: this.cfg.humanize.realism,
      style: this.persona.style,
      hot: ctx.burst.hot,
      band: BANDS.find(([, , a, b]) => hh >= a && hh < b)[0],
      rng: this.rng,
    });
  }

  async _respond(peer, signal) {
    const channel = this.channels.get(this.state.get(peer).channel);
    if (!channel) return;
    const { bubbles, stickers, ctx, backfill } = await this._generate(peer, { stickers: !!channel.sendSticker });
    if (signal.aborted || !(bubbles.length + stickers.length)) return; // 生成期间对方又发了消息：这版作废，等下一轮
    backfill?.(); // 不等：边发消息边补心里话
    const plan = this._plan(bubbles, ctx, stickers);
    // TA 还没"拿起手机"时你又发了几条：不重新计时，到时候一起看到、一起回（像真人一样）
    const sess = this._session(peer);
    const now = this.now();
    if (sess.seeAt && sess.seeAt > now) plan.readDelayMs = sess.seeAt - now;
    else sess.seeAt = now + plan.readDelayMs;
    let sent = await this._deliver(peer, channel, plan, signal);
    this._settleStickers(peer, sent.count ? ctx.offer : null, sent.stickers);
    // 只回了一张表情包、偏偏没发出去：换成说话，别让对方干等着
    if (!sent.count && !signal.aborted && !bubbles.length) {
      const again = await this._generate(peer);
      if (!signal.aborted) sent = await this._deliver(peer, channel, { ...this._plan(again.bubbles, again.ctx), readDelayMs: 0 }, signal);
    }
    if (sent.count || !signal.aborted) sess.seeAt = 0;
  }

  /** 按节奏一条条发出去；被打断时停下，没发的气泡丢弃。返回实际发出的 { count: 一共几条, stickers: 其中几张表情包 }。 */
  async _deliver(peer, channel, plan, signal, meta = null) {
    const sent = { count: 0, stickers: 0 };
    await this.sleep(plan.readDelayMs, signal);
    for (const item of plan.items) {
      if (signal?.aborted) break;
      await Promise.resolve(channel.typing?.(peer, true)).catch(() => {});
      await this.sleep(item.typingMs, signal);
      if (signal?.aborted) break;
      if (item.sticker) {
        if (!(await this._sendSticker(peer, channel, item.sticker))) continue;
        sent.stickers++;
      } else await channel.send(peer, item.text);
      this._recordBot(peer, item, channel.id, meta);
      sent.count++;
      await this.sleep(item.pauseMs, signal);
    }
    await Promise.resolve(channel.typing?.(peer, false)).catch(() => {});
    return sent;
  }

  /** item：{ text, sticker? }。表情包在聊天记录里记成 [表情包：意思]，meta 里带着是哪一张。 */
  _recordBot(peer, { text, sticker = null }, channelId, meta = null) {
    const ts = this.now();
    this.store.addMessage({ peer, role: "assistant", content: text, ts, channel: channelId, meta: sticker ? { ...meta, sticker: sticker.id } : meta });
    if (sticker) this.store.markStickerUsed(sticker.id, ts);
    this.state.update(peer, (s) => {
      s.lastBotAt = ts;
    });
    this.emit("bubble", { peer, text, ts });
  }

  /**
   * 同步问答：给 HTTP 接口 / OpenClaw 用。调用方自己负责把气泡发出去，
   * 这里只生成、落库，并返回建议的发送节奏。stickers：调用方能不能显示表情包（设置台试聊能）；
   * 发的话在 plan.items 里（带 sticker 的那条），bubbles 始终只有文字。
   */
  async replyOnce(peer, text, { channelId = "api", stickers: canShow = false } = {}) {
    const content = String(text ?? "").trim();
    if (!content) return { bubbles: [], plan: null };
    const turn = this._recordUser(peer, content, this.now(), channelId, null);
    const { bubbles, stickers, ctx, thought: written, backfill } = await this._generate(peer, { stickers: canShow });
    const thought = written || (await backfill?.())?.thought;
    const plan = this._plan(bubbles, ctx, stickers);
    for (const item of plan.items) this._recordBot(peer, item, channelId);
    if (plan.items.length) this._settleStickers(peer, ctx.offer, stickers.length);
    this._afterTurn(peer);
    return { bubbles, plan, thought: thought ?? "", turn };
  }

  // ---------- 后台：记忆整理 / 日记 / 生活小事 ----------
  _job(key, fn) {
    if (this.jobs.has(key)) return this.jobs.get(key);
    const p = (async () => {
      try {
        await fn();
      } catch (err) {
        this.log.warn(`后台任务 ${key} 失败：${err.message}`);
      } finally {
        this.jobs.delete(key);
      }
    })();
    this.jobs.set(key, p);
    return p;
  }

  /** 等所有后台任务结束（测试、退出前用）。 */
  async idle() {
    while (this.jobs.size) await Promise.allSettled([...this.jobs.values()]);
  }

  _afterTurn(peer) {
    const state = this.state.get(peer);
    const pending = this.store.messagesAfter(peer, state.reflectedUpTo, 200).length;
    if (pending >= this.cfg.memory.reflectEvery) this._job(`reflect:${peer}`, () => this.reflect(peer));
  }

  async reflect(peer) {
    const state = this.state.get(peer);
    const msgs = this.store.messagesAfter(peer, state.reflectedUpTo, 80);
    if (!msgs.length) return null;
    const upTo = msgs.at(-1).id;
    let result = null;
    if (msgs.some((m) => m.role === "user")) {
      result = await this.memory.reflect(peer, { llm: this.utilityLlm, messages: msgs, personaName: this.persona.name, userLabel: this.userLabel(peer) });
    }
    const now = this.now();
    // 模型没给出能用的结果：这批消息不算整理过，下次再试；连着 3 次都不行才跳过，免得一直卡在这一批
    if (result?.invalid && (state.reflectFails ?? 0) < 2) {
      this.state.update(peer, (s) => {
        s.reflectFails = (s.reflectFails ?? 0) + 1;
      });
      return null;
    }
    if (result?.invalid) this.log?.warn?.("记忆整理连续 3 次失败，跳过这一批消息（聊天原文还在）");
    this.state.update(peer, (s) => {
      s.reflectedUpTo = upTo;
      s.reflectFails = 0;
      if (result?.mood) setMood(s, result.mood, now);
      if (result?.intimacyDelta) s.intimacy = clamp(s.intimacy + result.intimacyDelta, 0, 100);
    });
    if (result && !result.invalid) this.emit("reflect", { peer, ...result });
    return result?.invalid ? null : result;
  }

  /** 睡眠巩固：回放重要的事、把相似的经历归纳成认识、修剪长期不用的弱连接。 */
  async consolidate(peer) {
    const report = await this.memory.consolidate(peer, { llm: this.utilityLlm, personaName: this.persona.name, userLabel: this.userLabel(peer) });
    const summary = {
      at: report.at,
      replayed: report.replayed,
      schemas: report.schemas.map((s) => s.content).slice(0, 5),
      weakened: report.weakened,
      pruned: report.pruned,
    };
    this.state.update(peer, (s) => {
      s.lastSleep = summary;
    });
    this.emit("consolidate", { peer, ...summary });
    return summary;
  }

  async _writeDiary(peer, day) {
    const from = dayStartTs(day, this.tz);
    const msgs = this.store.messagesBetween(peer, from, from + DAY);
    if (msgs.filter((m) => m.role === "user").length < 2) return;
    const res = await this.utilityLlm.chat({
      system: [{ text: `你是「${this.persona.name}」，在写自己的私人日记。${SAME_LANG}` }],
      messages: [{ role: "user", content: buildDiaryPrompt({ personaName: this.persona.name, userLabel: this.userLabel(peer), day, messages: msgs, tz: this.tz }) }],
      purpose: "diary",
    });
    const text = String(res.text ?? "").trim().slice(0, 400);
    if (text) this.store.setDiary(peer, day, text, this.now());
  }

  async _ensureLife(peer, lp) {
    if (this.store.lifeOf(peer, lp.date).length) return;
    const previous = [1, 2].flatMap((n) => this.store.lifeOf(peer, localParts(this.now() - n * DAY, this.tz).date).map((l) => l.content));
    const res = await this.utilityLlm.chat({
      system: [{ text: "你是一个角色生活细节编剧，只输出 JSON 数组。" + SAME_LANG }],
      messages: [{ role: "user", content: buildLifePrompt({ personaName: this.persona.name, card: this.persona.card ?? "", day: lp.date, weekdayLabel: lp.weekdayLabel, previous }) }],
      purpose: "life",
    });
    for (const item of asArray(extractJson(res.text)).slice(0, 4)) {
      const content = String(item ?? "").trim().slice(0, 60);
      if (content) this.store.addLife(peer, lp.date, content, this.now());
    }
  }

  async _housekeep(peer) {
    const now = this.now();
    const state = this.state.get(peer);
    const lp = localParts(now, this.tz);
    const last = this.store.lastMessage(peer);
    if (!last) return;

    // 聊天停下一阵后整理记忆
    if (last.id > state.reflectedUpTo && now - last.ts >= this.cfg.memory.reflectIdleMinutes * MINUTE) {
      await this._job(`reflect:${peer}`, () => this.reflect(peer));
    }
    // 给上一个有聊天的日子补日记
    const lastDay = localParts(last.ts, this.tz).date;
    const yesterday = localParts(now - DAY, this.tz).date;
    for (const day of new Set([yesterday, lastDay])) {
      if (day < lp.date && !this.store.hasDiary(peer, day)) await this._job(`diary:${peer}:${day}`, () => this._writeDiary(peer, day));
    }
    // 最近两天聊过，才值得为今天生成"生活小事"
    if (state.lastUserAt && now - state.lastUserAt < 2 * DAY) await this._job(`life:${peer}:${lp.date}`, () => this._ensureLife(peer, lp));
    // 过期太久的惦记就放下
    for (const f of this.store.openFollowups(peer)) if (now - f.due_at > 3 * DAY) this.store.closeFollowup(f.id, now, "expired");
    // TA 睡着的时候整理记忆（一天一次）
    const sleeping = this.persona.noSleep ? localParts(now, this.tz).hh === 4 : rhythmAt(this.persona, now, this.tz).state === "asleep";
    if (sleeping && now - (state.lastSleep?.at ?? 0) > 20 * 60 * MINUTE && this.store.listMemories(peer).length) {
      await this._job(`sleep:${peer}`, () => this.consolidate(peer));
    }
  }

  // ---------- 主动消息 ----------
  _decide(peer) {
    const now = this.now();
    const lp = localParts(now, this.tz);
    const state = this.state.get(peer);
    return decideProactive({
      state,
      now,
      tz: this.tz,
      persona: this.persona,
      cfg: this._proactiveCfg(),
      rhythm: rhythmAt(this.persona, now, this.tz),
      followups: this.store.openFollowups(peer),
      lifeUnshared: this.store.lifeOf(peer, lp.date).filter((l) => !l.shared),
      reminisce: this.memory.pickReminiscence(peer, this.rng),
      rng: this.rng,
      tickMinutes: this.tickMinutes,
    });
  }

  /** 真实记录里 TA 很少主动找人的话，主动消息也相应少一些。 */
  /** 主动找你的频率：默认照 TA 以前主动开口的比例来；也可以调多一点、少一点。 */
  _proactiveCfg() {
    const base = this.cfg.proactive;
    const level = base.level ?? "data";
    if (level === "off") return { ...base, enabled: false };
    if (level === "more") return { ...base, maxPerDay: Math.max(base.maxPerDay, 3), minGapMinutes: Math.round(base.minGapMinutes * 0.6) };
    if (level === "less") return { ...base, maxPerDay: 1, minGapMinutes: base.minGapMinutes * 2 };
    const rate = this.persona.style?.initiateRate;
    if (rate === null || rate === undefined) return base;
    const cap = rate < 0.15 ? 1 : rate < 0.35 ? 2 : base.maxPerDay;
    return { ...base, maxPerDay: Math.min(base.maxPerDay, cap) };
  }

  /**
   * 纠正："TA 不会这么说，TA 会说 xxx"。
   * 存成一段高权重的真实对话，之后同样或差不多的话会照着它回；这一轮在对话里也换成改过的说法，接着聊就按改过的往下说。
   * turn：要纠正的那一轮里对方最后一句话的消息 id（试聊里每句回复都能单独纠正）；不传就纠正最近一次回复。
   */
  correct(peer, better, { turn = null } = {}) {
    const lines = String(better ?? "")
      .split(/\n+|\s*\/\s*/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return false;
    const rows = this.store.recentMessages(peer, 80);
    let end;
    if (turn != null) end = rows.findIndex((r) => r.id === Number(turn) && r.role === "user");
    else {
      end = rows.length - 1;
      while (end >= 0 && rows[end].role !== "assistant") end--;
      while (end >= 0 && rows[end].role === "assistant") end--;
    }
    if (end < 0) return false;
    let start = end;
    while (start > 0 && rows[start - 1].role === "user") start--;
    let stop = end + 1;
    while (stop < rows.length && rows[stop].role === "assistant") stop++;
    const userLines = rows.slice(start, end + 1).map((r) => r.content);
    const row = { before: "", prompt: userLines.slice(-4).join("\n"), reply: lines.join("\n"), ts: this.now(), source: "feedback", weight: 3 };
    this.store.addCorpus(row, this.now());
    this.corpus.add(row);
    // 对话里原来那几句换成改过的；原来一句没回（而且这是最近的一轮）就补上
    const said = rows.slice(end + 1, stop);
    if (said.length) this.store.rewriteReply(said.map((r) => r.id), lines);
    else if (stop === rows.length) for (const l of lines) this.store.addMessage({ peer, role: "assistant", content: l, ts: rows[end].ts, channel: rows[end].channel });
    this.emit("feedback", { peer, ...row });
    return true;
  }

  _commitProactive(peer, decision) {
    const now = this.now();
    const day = localParts(now, this.tz).date;
    this.state.update(peer, (s) => markProactive(s, decision, now, day));
    if (decision.followup) this.store.closeFollowup(decision.followup.id, now, "asked");
    if (decision.life) this.store.markLifeShared(decision.life.id);
    if (decision.memory) this.store.updateMemory(decision.memory.id, { last_used_at: now, use_count: (decision.memory.use_count ?? 0) + 1 });
  }

  /**
   * 生成一条主动消息但不发送（OpenClaw 的定时任务用）。没什么想说时返回空数组。
   * force 传入起因文本时跳过"要不要开口"的判断。
   */
  async proactiveOnce(peer, { force = null, channelId = "api" } = {}) {
    const decision = force ? { trigger: "manual", reason: force } : this._decide(peer);
    if (!decision) return { bubbles: [], trigger: null };
    const { bubbles } = await this._generate(peer, { reason: decision.reason, topic: recallTopic(decision) });
    if (!bubbles.length) return { bubbles: [], trigger: decision.trigger };
    for (const text of bubbles) this._recordBot(peer, { text }, channelId, { proactive: decision.trigger });
    this._commitProactive(peer, decision);
    return { bubbles, trigger: decision.trigger };
  }

  async _maybeProactive(peer) {
    const sess = this._session(peer);
    if (sess.running || sess.timer) return;
    const channel = this.channels.get(this.state.get(peer).channel);
    if (!channel || channel.canPush === false) return;
    const decision = this._decide(peer);
    if (!decision) return;
    sess.running = true;
    const ac = new AbortController();
    sess.abort = ac;
    try {
      const { bubbles, stickers, ctx } = await this._generate(peer, { reason: decision.reason, topic: recallTopic(decision), stickers: !!channel.sendSticker });
      if (ac.signal.aborted) return;
      if (!(bubbles.length + stickers.length)) {
        // 她觉得没什么想说的：这次机会也算用掉，避免每分钟都去问一遍模型
        this.state.update(peer, (s) => {
          s.lastProactiveAt = this.now();
        });
        return;
      }
      const plan = this._plan(bubbles, ctx, stickers);
      plan.readDelayMs = 0;
      const sent = await this._deliver(peer, channel, plan, ac.signal, { proactive: decision.trigger });
      if (sent.count) {
        this._settleStickers(peer, ctx.offer, sent.stickers);
        this._commitProactive(peer, decision);
        this.emit("proactive", { peer, trigger: decision.trigger, bubbles: plan.items.map((i) => i.text).slice(0, sent.count) });
      } else if (!ac.signal.aborted) {
        // 只想发一张表情包、又没发出去：这次机会也算用掉，别每分钟重来一遍
        this.state.update(peer, (s) => {
          s.lastProactiveAt = this.now();
        });
      }
    } finally {
      sess.running = false;
      sess.abort = null;
      // 她正要主动开口时对方先发来了消息：回到正常的回复流程
      if (sess.rerun) {
        sess.rerun = false;
        this._turn(peer).catch((err) => this._fail(peer, err));
      }
    }
  }

  /** 心跳：每分钟跑一次，做后台整理并判断要不要主动开口。 */
  async tick() {
    if (this._ticking) return;
    this._ticking = true;
    try {
      for (const peer of this.state.peers()) {
        try {
          const day = localParts(this.now(), this.tz).date;
          if (this.state.get(peer).proactive.day !== day) this.state.update(peer, (s) => syncProactiveDay(s, day));
          await this._housekeep(peer);
          await this._maybeProactive(peer);
        } catch (err) {
          this._fail(peer, err);
        }
      }
    } finally {
      this._ticking = false;
    }
  }

  /**
   * 重启前对方发来、还没来得及回的消息（等对方说完的计时只在内存里）：补上回复。
   * 只补这个渠道上、within 以内的；暂停着的、正在回的不补；从聊天记录导入的不算。返回补了几个对话。
   */
  resumePending(channel, { within = 12 * HOUR } = {}) {
    this.attach(channel);
    const now = this.now();
    let n = 0;
    for (const m of this.store.lastMessages()) {
      if (m.role !== "user" || m.channel !== channel.id || now - m.ts > within) continue;
      const sess = this._session(m.peer);
      if (this.state.get(m.peer).paused || sess.running || sess.timer) continue;
      this.state.update(m.peer, (s) => {
        s.channel = channel.id;
      });
      n++;
      this._turn(m.peer).catch((err) => this._fail(m.peer, err));
    }
    return n;
  }

  start({ tickMs = MINUTE } = {}) {
    if (this._ticker) return;
    this.tickMinutes = tickMs / MINUTE;
    this._ticker = setInterval(() => this.tick(), tickMs);
    this._ticker.unref?.();
  }

  async stop() {
    clearInterval(this._ticker);
    this._ticker = null;
    for (const s of this.sessions.values()) {
      clearTimeout(s.timer);
      s.abort?.abort();
    }
    await this.idle();
  }

  /** TA 此刻的状态：在做什么、心情、心里在想什么、惦记什么、今天发生了什么、和你的关系。 */
  mindState(peer) {
    const now = this.now();
    const state = this.state.get(peer);
    const mood = moodNow(state, now);
    const rhythm = rhythmAt(this.persona, now, this.tz);
    const last = this.store.lastMessage(peer);
    const since = state.firstMetAt ?? this.persona.since;
    return {
      name: this.persona.name,
      activity: rhythm.label,
      rhythm: rhythm.state,
      mood: { label: mood.label, reason: mood.reason, valence: Math.round(mood.valence * 100) / 100 },
      thoughts: (state.thoughts ?? []).slice(-5).reverse(),
      concerns: this.persona.brain?.concerns ?? [],
      followups: this.store.openFollowups(peer).map((f) => ({ topic: f.topic, due: f.due_at })),
      today: this.store.lifeOf(peer, localParts(now, this.tz).date).map((l) => ({ text: l.content, shared: !!l.shared })),
      working: (state.working ?? [])
        .filter((w) => now - w.ts < 30 * MINUTE)
        .map((w) => ({ ...w, content: this.store.getMemory(w.id)?.content }))
        .filter((w) => w.content)
        .reverse(),
      lastSleep: state.lastSleep ?? null,
      memory: this.memory.systems(peer),
      relationship: {
        label: this.persona.kind === "clone" ? this.persona.relation : relationshipStage(state.intimacy).name,
        days: since ? Math.floor((now - since) / DAY) + 1 : null,
        lastChatAt: last?.ts ?? null,
        messages: this.store.countMessages(peer),
        callsYou: this.userLabel(peer),
      },
      paused: !!state.paused,
    };
  }

  /** 网页控制台 / CLI 展示用的快照。 */
  snapshot(peer) {
    const now = this.now();
    const state = this.state.get(peer);
    return {
      peer,
      persona: { name: this.persona.name, relationship: this.persona.relationship },
      rhythm: rhythmAt(this.persona, now, this.tz),
      state,
      profile: this.store.getProfile(peer),
      memories: this.store.listMemories(peer).map(({ embedding, ...m }) => m),
      followups: this.store.openFollowups(peer),
      diary: this.store.recentDiary(peer, 5),
      life: this.store.lifeOf(peer, localParts(now, this.tz).date),
      messages: this.store.countMessages(peer),
    };
  }
}

/**
 * 原话对照时，哪些真实片段会把答案"漏"给 TA：这一段本身、同一段聊天里前后连着的片段
 * （它们的上下文里就有这几句原话），以及别处原样出现了这几句话的片段。
 */
function leaksAnswer(ex) {
  const lines = ex.reply.split("\n").map((l) => l.trim()).filter((l) => l.length >= 4);
  return (r) => {
    if (!r) return false;
    if (r === ex || r.reply === ex.reply) return true;
    if (ex.ts != null && r.ts != null && Math.abs(r.ts - ex.ts) < 2 * HOUR) return true;
    const text = `${r.before ?? ""}\n${r.prompt ?? ""}\n${r.reply ?? ""}`;
    return lines.some((l) => text.includes(l));
  };
}
