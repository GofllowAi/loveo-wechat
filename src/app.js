// 应用层：把"模型设置 + 角色 + 微信 + 导入任务"组装在一起，给设置台和命令行共用。
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { OWNER_PEER, WechatChannel } from "./channels/wechat/index.js";
import { PRESETS, dataDirFor, deleteClone, listClones, loadClone, personaFromClone, personaFromPreset, saveClone, withPhraseUse } from "./clone.js";
import { PROJECT_ROOT, loadConfig, readUserConfig, resolveHome, writeUserConfig } from "./config.js";
import { Companion } from "./engine.js";
import { DEPTHS, STEPS, depthKey, estimateChunks, runImport } from "./importer/index.js";
import { CONCURRENCY, chunkTranscript, estimateWork } from "./importer/distill.js";
import { parseChat } from "./importer/parse.js";
import { STYLE_VERSION, analyzeStyle, latinMain, secondsLabel, styleChips, styleGuide, timingLines } from "./importer/style.js";
import { BRAIN_FIELDS, brainFromText, brainToText, formatOf, isEmptyBrain, normalizeBrain, renderCard } from "./brain.js";
import { createEmbedder, createLlm, createUtilityLlm } from "./llm/index.js";
import { ANTHROPIC_MODELS, PROVIDERS, fetchModels, reuseKey } from "./providers.js";
import { Store } from "./store.js";
import { rezone, syncCloneZones } from "./retime.js";
import { EXPORT_EXT, backupAll, exportClone, importCloneBytes, listBackups, removeBackupsOf } from "./backup.js";
import os from "node:os";
import { LEVELS, MAX_STICKERS_TOTAL, MAX_STICKER_BYTES, cleanName, habitLine, nameFromFile, sniffImage, stickerHabit } from "./stickers.js";
import { silentLogger } from "./util/misc.js";
import { isValidTimeZone } from "./util/time.js";
import { qrSvg } from "./util/qr.js";
import { LANGS, getLang, normLang, setLang, tr } from "./i18n/index.js";

const id8 = () => crypto.randomBytes(6).toString("hex");

/** 桌面外壳（菜单栏 / 托盘、系统菜单、通知）上的文字，按当前语言给好，外壳直接用。 */
export function desktopText(name = tr("TA")) {
  return {
    online: tr("{name} 在线，正在微信里回消息", { name }),
    paused: tr("已暂停回复"),
    expired: tr("微信登录失效了，需要重新扫码"),
    connecting: tr("微信正在连接…"),
    notConnected: tr("还没连接微信"),
    starting: tr("正在启动…"),
    restarting: tr("正在重新启动…"),
    startFailed: tr("启动失败"),
    stopped: tr("loveo 的服务停止了"),
    expiredTitle: tr("微信登录失效了"),
    expiredBody: tr("{name} 暂时回不了消息。点这里打开 loveo，重新扫码就好。", { name }),
    stillRunningTitle: tr("loveo 还在菜单栏里运行"),
    stillRunningBody: tr("关掉窗口后，TA 会继续在微信里回你的消息。点菜单栏的 loveo 图标可以重新打开；要彻底退出，选「退出 loveo」。"),
    stillRunningTitleWin: tr("loveo 还在右下角托盘里运行"),
    alreadyRunning: tr("loveo 已经在运行了，请在任务栏右下角的托盘里找到它。"),
    stillRunningBodyWin: tr("关掉窗口后，TA 会继续在微信里回你的消息。点托盘里的 loveo 图标可以重新打开；要彻底退出，右键图标选「退出 loveo」。"),
    gotIt: tr("知道了"),
    open: tr("打开 loveo"),
    quit: tr("退出 loveo"),
    about: tr("关于 loveo"),
    settings: tr("设置…"),
    hide: tr("隐藏 loveo"),
    edit: tr("编辑"),
    undo: tr("撤销"),
    redo: tr("重做"),
    cut: tr("剪切"),
    copy: tr("拷贝"),
    paste: tr("粘贴"),
    selectAll: tr("全选"),
    view: tr("显示"),
    pages: [tr("大模型"), tr("聊天记录"), tr("TA"), tr("表情包"), tr("连接微信"), tr("设置")],
    reload: tr("重新载入"),
    window: tr("窗口"),
    minimize: tr("最小化"),
    close: tr("关闭窗口"),
    ok: tr("好"),
    confirm: tr("确定"),
    cancel: tr("取消"),
    exitDetail: tr("退出码 {code}。日志在 {log}"), // {code}、{log} 由外壳填
  };
}

function mergeDeep(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch ?? {})) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && base?.[k] && typeof base[k] === "object" ? mergeDeep(base[k], v) : v;
  }
  return out;
}

/** 从聊天记录统计出来的几项习惯，翻译成人话（设置页上用）。 */
export function habitsOf(style) {
  if (!style) return null;
  const rate = style.initiateRate;
  return {
    speed: timingLines(style.timing, tr),
    avgReply: style.timing ? secondsLabel(style.timing.avg, tr) : style.latency ? secondsLabel(style.latency.p50, tr) : "",
    length: latinMain(style) && style.latin.words?.p50
      ? tr("每条一般 {words} 个词，一次发 {lo}～{hi} 条", { words: style.latin.words.p50, lo: Math.round(style.turn?.p50 ?? 1), hi: Math.round(style.turn?.p90 ?? 1) })
      : style.len?.p50 ? tr("每条一般 {chars} 个字，一次发 {lo}～{hi} 条", { chars: style.len.p50, lo: Math.round(style.turn?.p50 ?? 1), hi: Math.round(style.turn?.p90 ?? 1) }) : "",
    schedule: style.sleep ? tr("一般 {sleep} 左右睡、{wake} 左右起", { sleep: style.sleep, wake: style.wake }) : "",
    initiate: rate === null || rate === undefined ? "" : rate < 0.15 ? tr("以前很少主动找你") : rate < 0.35 ? tr("以前偶尔主动找你") : rate < 0.6 ? tr("以前经常主动找你") : tr("以前大多是 TA 先开口"),
  };
}

/** 作息设置：默认按聊天记录推出来的；也可以自己定，或者让 TA 不睡觉、随时回。 */
export function applySchedule(persona, schedule = {}) {
  const ok = (v) => /^\d{1,2}:\d{2}$/.test(String(v ?? ""));
  if (schedule.mode === "custom" && ok(schedule.wake) && ok(schedule.sleep)) return { ...persona, wake: schedule.wake, sleep: schedule.sleep };
  if (schedule.mode === "always") return { ...persona, noSleep: true };
  return persona;
}

export class App extends EventEmitter {
  constructor({ home, overrides = {}, demo = false, log = silentLogger, fetchImpl = fetch, llmFactory = null } = {}) {
    super();
    this.demo = demo;
    this.home = demo ? path.join(resolveHome(home), "demo") : resolveHome(home);
    this.overrides = overrides;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.llmFactory = llmFactory ?? ((cfg) => createLlm(cfg));
    this.uploads = new Map();
    this.jobs = new Map();
    this.engine = null;
    this.store = null;
    this.running = false;
    this.wxState = { status: "idle", qr: "", message: "" };
    this.wxSeq = 0;
    this._loginAbort = null;
    this._verify = null;
    this._noticeSent = false;
    this.reload();
    this._makeWx();
    this.buildEngine();
  }

  _makeWx() {
    this.wx = new WechatChannel({ home: this.home, cfg: this.cfg.wechat, log: this.log.child?.("wechat") ?? this.log, fetchImpl: this.fetchImpl });
    this.wx.onExpired = () => this._setWx({ status: "expired", message: tr("微信登录已失效，请重新扫码") });
  }

  /** 离线演示第一次打开时，用自带的虚构样例（中文：小雨和阿伦；其它语言：Yu 和 Alan）建一个角色，打开就能试。 */
  async seedDemo() {
    if (!this.demo || this.cfg.activeClone) return;
    const zh = getLang().startsWith("zh");
    const file = zh ? "sample-chat.txt" : "sample-chat.en.txt";
    const up = this.addUpload(file, fs.readFileSync(path.join(PROJECT_ROOT, "examples", file)));
    const job = this.startImport({ uploadIds: [up.id], target: zh ? "小雨" : "Yu", me: zh ? "阿伦" : "Alan", relation: tr("女朋友"), depth: "full" });
    while (this.jobSnapshot(job.id).status === "running") await new Promise((r) => setTimeout(r, 50));
  }

  /**
   * 在设置台里切到离线演示（不用 API Key、不用充值、不用真实聊天记录），或者切回来。
   * 演示用单独的 demo 目录和内置假模型，正式的设置、角色、微信都不碰。
   */
  async setDemo(on) {
    on = !!on;
    if (on === this.demo) return this.status();
    if ([...this.jobs.values()].some((j) => j.status === "running")) throw new Error(tr("有整合任务在进行，等它完成再切换"));
    if (this.wx?._abort || this._loggingIn) throw new Error(tr("微信连着时不能切到演示，先断开微信"));
    const base = this.demo ? path.dirname(this.home) : this.home;
    const engine = this.engine;
    const store = this.store;
    this.engine = null;
    this.store = null;
    await engine?.stop().catch(() => {});
    store?.close();
    this.demo = on;
    this.home = on ? path.join(base, "demo") : base;
    this.uploads.clear();
    this.reload();
    this._makeWx();
    this.wxState = { status: "idle", qr: "", message: "" };
    this.buildEngine();
    await this.seedDemo();
    this.emit("status");
    return this.status();
  }

  // ---------------- 配置与模型 ----------------
  reload() {
    const user = readUserConfig(this.home) ?? {};
    // 离线演示：没选模型就用内置假模型；回复速度默认几乎秒回（按真实节奏可能要等好几分钟，新用户会以为坏了），用户自己改过就照用户的
    let overrides = this.overrides;
    if (this.demo && !user.llm?.provider) overrides = mergeDeep(overrides, { llm: { provider: "mock", preset: "mock" } });
    if (this.demo && !user.humanize?.realism) overrides = mergeDeep({ humanize: { realism: "fast" } }, overrides);
    this.cfg = loadConfig({ home: this.home, overrides });
    this.chosenTz = user.user?.timezone || ""; // 用户在设置里选的地区；空 = 跟随这台电脑
    setLang(this.cfg.ui?.lang);
    this.llm = null;
    this.llmError = "";
    if (this.cfg.llm.provider) {
      try {
        this.llm = this.llmFactory(this.cfg.llm);
      } catch (err) {
        this.llmError = err.message;
      }
    }
  }

  get llmReady() {
    return !!this.llm;
  }

  _utility() {
    return this.llm ? createUtilityLlm(this.cfg, this.llm) : null;
  }

  saveSettings(patch) {
    const current = readUserConfig(this.home) ?? {};
    if (patch.user?.timezone && !isValidTimeZone(patch.user.timezone)) throw new Error(tr("不认识这个地区：{tz}", { tz: patch.user.timezone }));
    if (patch.ui?.lang !== undefined) patch = { ...patch, ui: { ...patch.ui, lang: normLang(patch.ui.lang) } };
    if (patch.stickers?.level !== undefined && !LEVELS.includes(patch.stickers.level)) throw new Error(tr("请求格式不对：{field}", { field: "stickers.level" }));
    if ("activeClone" in patch && patch.activeClone !== "" && !this._cloneExists(patch.activeClone)) throw new Error(tr("角色不存在"));
    const next = mergeDeep(current, patch);
    // 只换界面语言：不用重建模型和角色
    if (Object.keys(patch).every((k) => k === "ui")) {
      writeUserConfig(this.home, next);
      this.cfg.ui = { ...this.cfg.ui, ...next.ui };
      setLang(this.cfg.ui.lang);
      if (this.wxState.message) this._setWx({ message: "" });
      this.emit("status");
      return this.status();
    }
    if (patch.llm) {
      // 没填新 key 时沿用旧的（设置台不会把旧 key 回显到页面上）；换了服务商或接口地址就不沿用
      next.llm.apiKey = reuseKey(patch.llm, current.llm);
      if (patch.llm.provider === "openai" && !patch.llm.baseUrl) throw new Error(tr("请填写接口地址"));
      if (patch.llm.provider && patch.llm.provider !== "mock" && !patch.llm.model) throw new Error(tr("请填写模型名"));
    }
    writeUserConfig(this.home, next);
    this.reload();
    this.wx.cfg = this.cfg.wechat;
    this.buildEngine();
    this.emit("status");
    return this.status();
  }

  _llmFrom(input) {
    const saved = this.cfg.llm;
    return { ...saved, ...input, apiKey: reuseKey(input, saved) };
  }

  async testLlm(input = {}) {
    const started = Date.now();
    try {
      const llm = input.provider ? this.llmFactory(this._llmFrom(input)) : this.llm;
      if (!llm) throw new Error(tr("还没设置模型"));
      const res = await llm.chat({ system: [{ text: "你在做连通性测试。" }], messages: [{ role: "user", content: "只回复两个字：在的" }], maxTokens: 2000 });
      return { ok: true, reply: String(res.text ?? "").trim().slice(0, 40), ms: Date.now() - started, model: res.model };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async listModels(input = {}) {
    const cfg = this._llmFrom(input);
    if (cfg.provider === "anthropic") return ANTHROPIC_MODELS;
    return fetchModels(cfg, { fetchImpl: this.fetchImpl });
  }

  // ---------------- 角色 ----------------
  get activeId() {
    return this.cfg.activeClone || "";
  }

  activeClone() {
    const id = this.activeId;
    if (!id || !this._cloneExists(id)) return null;
    if (id.startsWith("preset:")) return { ...personaFromPreset(id), kind: "preset" };
    return loadClone(this.home, id);
  }

  buildEngine() {
    const old = this.engine;
    const oldStore = this.store;
    this.engine = null;
    this.store = null;
    // 旧引擎可能还在生成回复、写记忆：等它停完再关旧数据库（新引擎用自己新开的连接，不受影响）
    if (old) old.stop().catch(() => {}).finally(() => oldStore?.close());
    else oldStore?.close();
    // 地区改过（或者跟随的电脑换了时区）：导入的聊天记录按现在的地区重新理解
    const importing = [...this.jobs.values()].filter((j) => j.status === "running" && j.cloneId).map((j) => j.cloneId);
    try {
      syncCloneZones(this.home, this.cfg.user.timezone, { skip: importing, log: this.log });
    } catch (err) {
      this.log.error?.(`按新地区整理聊天记录的时间失败：${err.message}`);
    }
    const id = this.activeId;
    if (!id || !this.llm) return null;
    // 配置里记着的角色不在了（被删、手改错了）：当作还没选角色，照常打开，也不为它建空目录
    if (!this._cloneExists(id)) {
      this.log.warn?.(`配置里的当前角色 ${id} 不存在，先不上线`);
      return null;
    }
    let persona;
    this.store = new Store(path.join(dataDirFor(this.home, id), "data.db"));
    if (id.startsWith("preset:")) persona = personaFromPreset(id);
    else {
      let clone = loadClone(this.home, id);
      if (!clone) return null;
      // 旧版整合的角色统计口径旧（没有回复速度细分、没有英文书写习惯）：用已导入的聊天记录补算一次
      if (clone.style && (!("timing" in clone.style) || (clone.style.v ?? 1) < STYLE_VERSION)) {
        const history = this.store.allHistory();
        if (history.length) clone = saveClone(this.home, { ...clone, style: analyzeStyle(history, { tz: this.cfg.user.timezone }) });
      }
      // 旧角色没有称呼、口头禅的实际用量：补算一次
      if (clone.brain && !clone.phraseUse) {
        const history = this.store.allHistory();
        if (history.length) clone = saveClone(this.home, withPhraseUse(clone, history));
      }
      persona = personaFromClone(clone);
    }
    persona = applySchedule(persona, this.cfg.schedule);
    const engine = new Companion({
      cfg: this.cfg,
      store: this.store,
      llm: this.llm,
      utilityLlm: this._utility(),
      embedder: createEmbedder(this.cfg.embedding),
      persona,
      log: this.log,
    });
    for (const ev of ["user", "bubble", "proactive", "reflect", "feedback", "command", "thought", "recall", "consolidate"]) engine.on(ev, (e) => this.emit("activity", { type: ev, ...e }));
    engine.on("error", ({ peer, error }) => this.emit("activity", { type: "error", peer, message: error.message }));
    if (this.wx?.loggedIn) engine.attach(this.wx);
    this.engine = engine;
    if (this.running) engine.start();
    return engine;
  }

  _cloneExists(id) {
    if (typeof id !== "string" || !id) return false;
    if (id.startsWith("preset:")) return PRESETS.some((p) => p.id === id);
    return !!loadClone(this.home, id);
  }

  activate(id) {
    if (!id.startsWith("preset:") && !loadClone(this.home, id)) throw new Error(tr("角色不存在"));
    if (id.startsWith("preset:") && !PRESETS.some((p) => p.id === id)) throw new Error(tr("预设角色不存在"));
    return this.saveSettings({ activeClone: id });
  }

  cloneInfo() {
    const c = this.activeClone();
    if (!c) return null;
    const base = { id: this.activeId, kind: c.kind ?? "clone", name: c.name, relation: c.relation ?? c.relationship ?? "", card: c.card ?? "" };
    if (base.kind === "preset") return { ...base, chips: [tr("预设角色")], guide: [], counts: {} };
    return {
      ...base,
      meName: c.meName,
      chips: styleChips(c.style, tr),
      guide: styleGuide(c.style, "你", tr),
      counts: { ...c.counts, corpus: this.engine?.corpus.size ?? c.counts?.exchanges ?? 0, memories: this.store ? this.store.listMemories(OWNER_PEER).length : (c.counts?.memories ?? 0) },
      sources: c.sources ?? [],
      depth: c.depth,
      updatedAt: c.updatedAt,
      // 设置页上"跟 TA 一样"那一档的具体内容：都是从聊天记录算出来的
      habits: habitsOf(c.style),
    };
  }

  saveCard({ card, name, relation }) {
    const id = this.activeId;
    const c = loadClone(this.home, id);
    if (!c) throw new Error(tr("预设角色的档案不能在这里改，导入聊天记录后会生成你自己的角色"));
    if (typeof card === "string") c.card = card.trim();
    if (name) c.name = String(name).trim().slice(0, 20);
    if (typeof relation === "string") c.relation = relation.trim().slice(0, 40);
    c.updatedAt = Date.now();
    saveClone(this.home, c);
    this.buildEngine();
    this.emit("status");
    return this.cloneInfo();
  }

  /** 当前角色的"脑子"：结构化内容 + 每个字段的编辑文本。预设角色没有脑子。 */
  brainInfo() {
    const c = loadClone(this.home, this.activeId);
    if (!c) return null;
    const brain = normalizeBrain(c.brain ?? {});
    return {
      brain,
      text: brainToText(brain),
      fields: BRAIN_FIELDS.map((f) => ({ ...f, hint: f.scalar ? "" : formatOf(f.fmt).hint })),
      legacy: isEmptyBrain(c.brain),
      card: c.card ?? "",
    };
  }

  saveBrain({ text }) {
    const c = loadClone(this.home, this.activeId);
    if (!c) throw new Error(tr("预设角色不能在这里修改，导入聊天记录后会生成你自己的角色"));
    const brain = brainFromText(text, c.brain ?? {});
    c.brain = brain;
    c.card = renderCard(brain, { name: c.name, meName: c.meName || "对方", notes: c.notes });
    if (brain.relationship.label) c.relation = brain.relationship.label;
    if (brain.relationship.taCallsUser) c.taCallsUser = brain.relationship.taCallsUser;
    c.updatedAt = Date.now();
    saveClone(this.home, this.store ? withPhraseUse(c, this.store.allHistory()) : c);
    if (this.store && brain.relationship.taCallsUser) this.store.setProfile(OWNER_PEER, "称呼", brain.relationship.taCallsUser, Date.now());
    this.buildEngine();
    this.emit("status");
    return this.brainInfo();
  }

  memoryGraph() {
    const e = this.engine;
    if (!e) return null;
    return e.memory.graph(OWNER_PEER, { youLabel: e.userLabel(OWNER_PEER) === "对方" ? "你" : e.userLabel(OWNER_PEER), selfLabel: e.persona.name, usLabel: "你们" });
  }

  mindState() {
    return this.engine ? this.engine.mindState(OWNER_PEER) : null;
  }

  // ---------------- 原话对照 ----------------
  async rehearse(k = 6) {
    if (!this.engine) throw new Error(tr("还没有上线的角色"));
    if (this.engine.persona.kind !== "clone") throw new Error(tr("预设角色没有聊天记录，没法对照"));
    return this.engine.rehearse(OWNER_PEER, { k: Math.min(10, Math.max(1, Number(k) || 6)) });
  }

  rateRehearsal(id, like) {
    if (!this.engine) throw new Error(tr("还没有上线的角色"));
    return { ok: this.engine.rateRehearsal(Number(id), !!like) };
  }

  // ---------------- 表情包 ----------------
  /** 「表情包」页要的：放了哪些、TA 以前多常发。图走 stickerImage 单独取。 */
  stickersInfo() {
    if (!this.engine) throw new Error(tr("还没有上线的角色"));
    const { persona } = this.engine;
    return {
      items: this.store.listStickers().map(({ id, name, animated }) => ({ id, name, animated })),
      habit: habitLine(stickerHabit(persona.style?.stickers), tr, { preset: persona.kind !== "clone" }),
    };
  }

  /** 放一张进来。意思先用文件名，看不出意思的（IMG_0231 这种）留空，写上之前 TA 不会发。 */
  addSticker(filename, data) {
    if (!this.engine) throw new Error(tr("还没有上线的角色"));
    if (data.length > MAX_STICKER_BYTES) throw new Error(tr("图片太大了，一张最多 {mb} MB", { mb: MAX_STICKER_BYTES / 1024 / 1024 }));
    const kind = sniffImage(data);
    if (!kind) throw new Error(tr("只能放 PNG、JPG、GIF、WebP 图片"));
    if (kind.animated) throw new Error(tr("目前只支持静图，动图还不能放")); // 微信里按图片发，只显示第一帧
    const sha = crypto.createHash("sha256").update(data).digest("hex");
    const old = this.store.stickerBySha(sha);
    if (old) return { id: old.id, name: old.name, animated: old.animated, existed: true };
    if (this.store.stickerBytes() + data.length > MAX_STICKERS_TOTAL) throw new Error(tr("表情包一共最多放 {mb} MB，先删掉几张", { mb: MAX_STICKERS_TOTAL / 1024 / 1024 }));
    const { id, name, animated } = this.store.addSticker({ sha, name: nameFromFile(filename), ...kind, data, now: Date.now() });
    return { id, name, animated };
  }

  renameSticker(id, name) {
    if (!this.store?.renameSticker(Number(id), cleanName(name))) throw new Error(tr("没有这张表情包"));
    const s = this.store.getSticker(Number(id));
    return { id: s.id, name: s.name, animated: s.animated };
  }

  removeSticker(id) {
    if (!this.store?.deleteSticker(Number(id))) throw new Error(tr("没有这张表情包"));
  }

  /** 一张图：{ mime, data }。格式按内容重新认一遍，导入的文件里写的不算数。 */
  stickerImage(id) {
    const data = this.store?.stickerData(Number(id));
    const kind = data && sniffImage(data);
    return kind ? { mime: kind.mime, data } : null;
  }

  // ---------------- 长期保存 ----------------
  autoBackup({ force = false } = {}) {
    const b = this.cfg.backup ?? {};
    if (!b.enabled && !force) return null;
    try {
      const r = backupAll(this.home, { keep: Number(b.keep) || 14, tz: this.cfg.user.timezone, force });
      if (r.made.length) this.log.info?.(`已备份 ${r.made.length} 个角色到 ${path.join(this.home, "backups", r.day)}`);
      // 没备上的：记下来给设置页看，一小时后自动再试
      this._backupFailed = r.failed;
      for (const f of r.failed) this.log.warn?.(`自动备份「${f.name}」失败：${f.error}`);
      return r;
    } catch (err) {
      this.log.warn?.(`自动备份失败：${err.message}`);
      return null;
    }
  }

  backupInfo() {
    const list = listBackups(this.home);
    // 上次备份那天备上了几个角色、一共几个角色：设置页据此说「全部已备份」还是「x 个没备上」
    const clones = listClones(this.home).length;
    return { enabled: !!this.cfg.backup?.enabled, keep: Number(this.cfg.backup?.keep) || 14, dir: path.join(this.home, "backups"), last: list[0]?.day ?? null, count: list.length, lastFiles: list[0]?.files.length ?? 0, clones, failed: (this._backupFailed ?? []).map((f) => f.name) };
  }

  /** 把当前角色导出成一个文件，放到"下载"文件夹（没有就放数据目录下的 exports）。 */
  exportActive() {
    const id = this.activeId;
    if (!id || id.startsWith("preset:")) throw new Error(tr("预设角色不需要导出"));
    const clone = loadClone(this.home, id);
    if (!clone) throw new Error(tr("角色不存在"));
    const downloads = path.join(os.homedir(), "Downloads");
    const dir = !this.demo && fs.existsSync(downloads) ? downloads : path.join(this.home, "exports");
    const day = new Date().toISOString().slice(0, 10);
    const base = `${String(clone.name || "TA").replace(/[\\/:*?"<>|\s]+/g, "_")}-${day}`;
    let file = path.join(dir, `${base}${EXPORT_EXT}`);
    for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${base}-${i}${EXPORT_EXT}`);
    exportClone(this.home, id, file);
    return { file, size: fs.statSync(file).size };
  }

  /** 导入一个 .loveo 文件（改名前导出的 .niannian 也行），变成一个新角色并上线。 */
  importCloneFile(buf) {
    const clone = importCloneBytes(this.home, buf);
    this.saveSettings({ activeClone: clone.id });
    return this.status();
  }

  /** 删除角色。backups：连同它的自动备份一起删（默认留着，误删了还能从备份恢复）。 */
  async removeClone(id, { backups = false } = {}) {
    if (!loadClone(this.home, id)) throw new Error(tr("角色不存在"));
    if (this.activeId === id) {
      const engine = this.engine;
      const store = this.store;
      this.engine = null;
      this.store = null;
      await engine?.stop().catch(() => {}); // 等正在写的回复、记忆写完，再关数据库
      store?.close();
      this.saveSettings({ activeClone: "" });
    }
    deleteClone(this.home, id);
    if (backups) removeBackupsOf(this.home, id);
    this.emit("status");
  }

  // ---------------- 导入 ----------------
  addUpload(name, data) {
    const parsed = parseChat(data, { filename: name, tz: this.cfg.user.timezone });
    const id = id8();
    const chars = parsed.messages.reduce((n, m) => n + m.text.length, 0);
    // 按整合时的切法先切一遍，开始前就知道要读几段、大概要多久（3 万条消息约 0.1 秒）
    const chunkCount = chunkTranscript(parsed.messages, { tz: this.cfg.user.timezone }).length;
    this.uploads.set(id, { id, name, ...parsed, chars, chunkCount, tz: this.cfg.user.timezone, createdAt: Date.now() });
    if (this.uploads.size > 20) this.uploads.delete(this.uploads.keys().next().value);
    return this.uploadPreview(id);
  }

  uploadPreview(id) {
    const u = this.uploads.get(id);
    if (!u) return null;
    return {
      id,
      name: u.name,
      format: u.format,
      count: u.messages.length,
      chars: u.chars,
      participants: u.participants.slice(0, 30),
      sample: u.messages.slice(-6).map((m) => ({ sender: m.sender, text: m.text.slice(0, 60) })),
    };
  }

  removeUpload(id) {
    return this.uploads.delete(id);
  }

  /** 开始前的预估：要读几段、调用几次模型、大概多久。追加到已有角色时，原来的记录也要一起重读。 */
  estimate(uploadIds, depth, appendTo = "") {
    const ups = uploadIds.map((id) => this.uploads.get(id)).filter(Boolean);
    let chars = ups.reduce((n, u) => n + u.chars, 0);
    let all = ups.reduce((n, u) => n + (u.chunkCount ?? estimateChunks(u.chars * 1.6)), 0);
    const clone = appendTo && !appendTo.startsWith("preset:") ? loadClone(this.home, appendTo) : null;
    if (clone) {
      const own = appendTo === this.activeId && this.store;
      const store = own ? this.store : new Store(path.join(dataDirFor(this.home, appendTo), "data.db"));
      try {
        const history = store.allHistory();
        chars += history.reduce((n, m) => n + m.text.length, 0);
        all += chunkTranscript(history, { taName: clone.name, meName: clone.meName || "我", tz: this.cfg.user.timezone }).length;
      } finally {
        if (!own) store.close();
      }
    }
    const chunks = Math.min(all, DEPTHS[depthKey(depth)].chunks);
    const { calls, seconds } = estimateWork(chunks);
    return { calls, chars, chunks, parallel: CONCURRENCY, seconds };
  }

  /** 开始一次整合。返回任务 id，进度通过 "import" 事件推送。 */
  startImport({ uploadIds = [], target = "", me = "", name = "", relation = "", notes = "", depth = "full", appendTo = "", others } = {}) {
    if (!this.llm) throw new Error(tr("请先在第 1 步接入大模型"));
    if ([...this.jobs.values()].some((j) => j.status === "running")) throw new Error(tr("已经有一个整合任务在进行了"));
    const tz = this.cfg.user.timezone;
    const parsed = uploadIds.map((id) => this.uploads.get(id)).filter(Boolean).map((u) => {
      if (!u.tz || u.tz === tz) return u;
      const shift = rezone(u.tz, tz);
      return { ...u, tz, messages: u.messages.map((m) => (m.ts ? { ...m, ts: shift(m.ts) } : m)) };
    });
    if (!parsed.length && !appendTo) throw new Error(tr("请先上传聊天记录"));
    depth = depthKey(depth);
    const job = { id: id8(), seq: 0, status: "running", steps: STEPS.map((s) => ({ ...s, label: tr(s.label), status: "pending", message: "" })), progress: null, error: "", result: null, startedAt: Date.now(), cloneId: appendTo && !appendTo.startsWith("preset:") ? appendTo : null };
    this.jobs.set(job.id, job);
    const emit = () => {
      job.seq++;
      this.emit("import", this.jobSnapshot(job.id));
    };
    emit();
    const appendExisting = appendTo && !appendTo.startsWith("preset:") ? appendTo : null;
    runImport({
      home: this.home,
      parsed,
      cloneId: appendExisting,
      target,
      me,
      name,
      relation,
      notes,
      depth,
      others: typeof others === "boolean" ? others : undefined, // 没传：新角色不带，已有角色沿用上次的选择
      llm: this._utility(),
      tz: this.cfg.user.timezone,
      log: this.log,
      onProgress: (p) => {
        const s = job.steps.find((x) => x.key === p.step);
        if (s) {
          s.status = p.status;
          if (p.message) s.message = p.message;
        }
        // 进度条只属于当前这一步（逐段精读、时间线归纳、整理记忆各有自己的 n/总数）
        if (p.total) job.progress = { step: p.step, done: p.done, total: p.total, parallel: p.parallel };
        else if (p.status !== "running" && job.progress?.step === p.step) job.progress = null;
        // 预计还要多久（秒）：AI 那几步按实际速度实时算；最后写入记忆只剩几秒
        if (p.eta != null) { job.eta = p.eta; job.etaAt = Date.now(); }
        else if (p.step === "memory" && p.status === "running" && !p.total) { job.eta = 5; job.etaAt = Date.now(); }
        emit();
      },
    })
      .then((clone) => {
        job.status = "done";
        job.finishedAt = Date.now();
        // 整合完自动切到这个角色；如果正在用的就是它，重建引擎以载入新的档案和语料。
        // 新建的角色 AI 整合没完成（只有基础档案）、而你正在用别的角色时，不换掉正在用的，让你自己决定要不要先用着
        const keep = clone.incomplete && !appendExisting && this.activeId && this.activeId !== clone.id;
        job.result = { id: clone.id, name: clone.name, warnings: clone.warnings, counts: clone.counts, incomplete: !!clone.incomplete, switched: !keep };
        for (const u of uploadIds) this.uploads.delete(u);
        if (!keep) this.saveSettings({ activeClone: clone.id });
        emit();
      })
      .catch((err) => {
        job.status = "failed";
        job.finishedAt = Date.now();
        job.error = err.message;
        const running = job.steps.find((s) => s.status === "running");
        if (running) running.status = "failed";
        this.log.error?.(`整合失败：${err.stack ?? err.message}`);
        emit();
      });
    return this.jobSnapshot(job.id);
  }

  rebuild(depth = "full") {
    const id = this.activeId;
    if (!id || id.startsWith("preset:")) throw new Error(tr("当前没有可以重新整合的角色"));
    return this.startImport({ appendTo: id, depth });
  }

  jobSnapshot(id) {
    const j = this.jobs.get(id);
    return j ? { id: j.id, seq: j.seq, status: j.status, steps: j.steps.map((s) => ({ ...s, label: tr(s.label) })), progress: j.progress, error: j.error, result: j.result, startedAt: j.startedAt, finishedAt: j.finishedAt ?? null, eta: j.eta ?? null, etaAt: j.etaAt ?? null, now: Date.now() } : null;
  }

  // ---------------- 微信 ----------------
  _setWx(patch) {
    this.wxSeq++;
    this.wxState = { ...this.wxState, ...patch };
    this.emit("wechat", this.wechatStatus());
  }

  /** 告诉桌面外壳的状态：菜单栏 / 托盘上显示在不在线，要不要开机自启、要不要阻止电脑睡眠。 */
  desktopState() {
    const w = this.wechatStatus();
    const name = this.engine?.persona.name || tr("TA");
    return {
      name: this.engine?.persona.name ?? "",
      lang: getLang(),
      text: desktopText(name),
      online: w.status === "online" && !w.paused,
      paused: w.status === "online" && !!w.paused,
      loggedIn: !!w.loggedIn,
      expired: w.status === "expired",
      autoStart: this.cfg.desktop?.autoStart !== false,
      keepAwake: this.cfg.desktop?.keepAwake !== false,
      clear: this.desktopBackground() === "clear",
    };
  }

  /** 桌面版窗口背景：clear 透明（透出桌面），frosted 磨砂（只透出一点桌面的颜色）。 */
  desktopBackground() {
    return this.cfg.desktop?.background === "frosted" ? "frosted" : "clear";
  }

  wechatStatus() {
    const online = !!this.wx?._abort && !this.wx.expired;
    return { seq: this.wxSeq, loggedIn: !!this.wx?.loggedIn, online, ...this.wxState, status: online ? "online" : this.wxState.status, paused: !!this.engine?.state.get(OWNER_PEER).paused, ownerUnknown: !!this.wx?.ownerUnknown };
  }

  /** 生成二维码并等待扫码；状态通过 "wechat" 事件推送。 */
  wechatLogin({ relogin = false } = {}) {
    if (this._loggingIn && !relogin) return this.wechatStatus();
    this._loginAbort?.abort();
    if (relogin) {
      this.wx.stop().catch(() => {});
      this.wx.logout();
    }
    this._loggingIn = true;
    const ac = new AbortController();
    this._loginAbort = ac;
    this._setWx({ status: "loading", qr: "", message: tr("正在获取二维码…") });
    this.wx
      .login({
        onQr: (content) => this._setWx({ status: "qr", qr: qrSvg(content, { scale: 5 }), message: tr("请用手机微信扫码") }),
        onStatus: (s) => {
          if (s === "scaned") this._setWx({ status: "scaned", message: tr("已扫码，请在手机上确认") });
          if (s === "expired") this._setWx({ message: tr("二维码过期了，正在刷新…") });
        },
        askVerifyCode: () =>
          new Promise((resolve) => {
            this._verify = resolve;
            this._setWx({ status: "verify", message: tr("请输入手机微信上显示的验证码") });
          }),
        signal: ac.signal,
      })
      .then(() => {
        this._setWx({ status: "online", qr: "", message: tr("微信已连接") });
        this.startWechat();
      })
      .catch((err) => {
        if (ac.signal.aborted) return; // 被新的扫码或断开取代了
        this._setWx({ status: "error", qr: "", message: err.message });
      })
      .finally(() => {
        if (this._loginAbort === ac) {
          this._loggingIn = false;
          this._loginAbort = null;
        }
      });
    return this.wechatStatus();
  }

  wechatVerify(code) {
    if (!this._verify) throw new Error(tr("现在不需要验证码"));
    this._verify(String(code ?? "").trim());
    this._verify = null;
    this._setWx({ status: "scaned", message: tr("已提交验证码，请稍候") });
  }

  async wechatLogout() {
    this._loginAbort?.abort();
    this._loggingIn = false;
    await this.wx.stop();
    this.wx.logout();
    this._setWx({ status: "idle", qr: "", message: tr("已断开微信") });
  }

  startWechat() {
    if (!this.wx.loggedIn || this.wx._abort) return;
    this.engine?.attach(this.wx);
    // 上次退出前对方发来、还没回的：补上
    const resumed = this.engine?.resumePending(this.wx) ?? 0;
    if (resumed) this.log.info?.(`补回上次没来得及回的 ${resumed} 个对话`);
    this.wx.start(async (msg) => {
      this.emit("activity", { type: "inbound", peer: msg.peer, text: msg.text });
      if (this.engine) return this.engine.receive({ channel: this.wx, ...msg });
      if (!this._noticeSent) {
        this._noticeSent = true;
        await this.wx.send(msg.peer, tr("〔loveo〕还没设置好角色。请在电脑上打开设置台，接入模型并导入聊天记录。")).catch(() => {});
      }
    });
    this._setWx({ status: "online", message: tr("在线") });
  }

  setPaused(paused) {
    if (!this.engine) throw new Error(tr("还没有上线的角色"));
    this.engine.state.update(OWNER_PEER, (s) => {
      s.paused = !!paused;
    });
    this.emit("wechat", this.wechatStatus());
  }

  // ---------------- 汇总 ----------------
  status() {
    const llm = this.cfg.llm;
    const running = [...this.jobs.values()].filter((j) => j.status === "running").at(-1);
    return {
      demo: this.demo,
      home: this.home,
      lang: getLang(),
      langs: LANGS,
      llm: { ready: this.llmReady, provider: llm.provider, preset: llm.preset || (llm.provider === "anthropic" ? "anthropic" : llm.provider === "mock" ? "mock" : ""), baseUrl: llm.baseUrl, model: llm.model, hasKey: !!llm.apiKey, error: this.llmError },
      providers: PROVIDERS,
      depths: Object.fromEntries(Object.entries(DEPTHS).map(([k, v]) => [k, v.label])),
      clone: this.cloneInfo(),
      clones: [...listClones(this.home), ...PRESETS.map((p) => ({ id: p.id, name: p.name, relation: p.desc, preset: true }))],
      uploads: [...this.uploads.keys()].map((id) => this.uploadPreview(id)),
      job: running ? this.jobSnapshot(running.id) : null,
      wechat: this.wechatStatus(),
      settings: {
        humanize: { realism: this.cfg.humanize.realism, speed: this.cfg.humanize.speed, length: this.cfg.humanize.length, debounceMs: this.cfg.humanize.debounceMs },
        proactive: { ...this.cfg.proactive },
        schedule: { ...this.cfg.schedule },
        memory: { forgetting: this.cfg.memory.forgetting },
        mind: { innerThought: this.cfg.mind?.innerThought !== false },
        stickers: { level: LEVELS.includes(this.cfg.stickers?.level) ? this.cfg.stickers.level : "data" },
        timezone: { chosen: this.chosenTz ?? "", effective: this.cfg.user.timezone, system: Intl.DateTimeFormat().resolvedOptions().timeZone || "" },
        backup: this.backupInfo(),
        desktop: { autoStart: this.cfg.desktop?.autoStart !== false, keepAwake: this.cfg.desktop?.keepAwake !== false, background: this.desktopBackground() },
      },
      ready: !!this.engine,
    };
  }

  start({ wechat = true } = {}) {
    this.running = true;
    this.engine?.start();
    // 每小时看一眼，今天还没备份就备份一次
    clearTimeout(this._backupFirst);
    clearInterval(this._backupTimer);
    this._backupFirst = setTimeout(() => this.autoBackup(), 20_000);
    this._backupTimer = setInterval(() => this.autoBackup(), 3_600_000);
    this._backupFirst.unref?.();
    this._backupTimer.unref?.();
    if (wechat && this.wx.loggedIn) this.startWechat();
  }

  async stop() {
    this.running = false;
    clearTimeout(this._backupFirst);
    clearInterval(this._backupTimer);
    this._loginAbort?.abort();
    await this.wx.stop().catch(() => {});
    await this.engine?.stop();
    this.store?.close();
    this.store = null;
  }

  /** 首次运行时目录里什么都没有，写一个空配置，免得每次都提示"还没配置"。 */
  ensureHome() {
    fs.mkdirSync(this.home, { recursive: true });
    if (!readUserConfig(this.home)) writeUserConfig(this.home, {});
  }
}
