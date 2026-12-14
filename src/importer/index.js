// 导入整合流水线：聊天记录 → 风格统计 → 真实对话语料 → AI 逐段精读 → AI 按时间线归纳
// → AI 整合人物档案（并核对原话）→ AI 整理长期记忆 → 一个可以上微信的角色。
import fs from "node:fs";
import path from "node:path";
import { cloneDir, loadClone, newCloneId, saveClone, withPhraseUse } from "../clone.js";
import { Memory } from "../memory.js";
import { defaultState } from "../mind.js";
import { Store } from "../store.js";
import { localParts } from "../util/time.js";
import { buildExchanges, selectAnchors } from "./corpus.js";
import { CHUNK_CHARS, DEPTHS, chunkTranscript, depthKey, distill, estimateWork, pickChunks } from "./distill.js";
import { assignRoles, isPlaceholder, parseChat } from "./parse.js";
import { analyzeStyle, styleGuide, timingLines } from "./style.js";
import { tr } from "../i18n/index.js";
import { inLang } from "../util/misc.js";

export { parseChat, participants, assignRoles } from "./parse.js";
export { DEPTHS, depthKey } from "./distill.js";

export const OWNER = "owner";

// label 是简体中文原文，建任务时用 tr() 换成界面语言
export const STEPS = [
  { key: "parse", label: "读取聊天记录" },
  { key: "style", label: "统计说话习惯（长短、标点、表情、回复速度）" },
  { key: "corpus", label: "整理真实对话片段" },
  { key: "distill", label: "AI 逐段精读聊天记录" },
  { key: "periods", label: "AI 按时间线归纳（TA 怎么一路变过来、你们关系的走向）" },
  { key: "profile", label: "AI 整合人物档案，逐句核对原话" },
  { key: "memory", label: "AI 整理长期记忆（合并重复、理清前后变化、标出重要程度和情绪）" },
];
const PHASE_STEP = { map: "distill", periods: "periods", profile: "profile", memory: "memory" };

function spanLabel(style, tz) {
  if (!style?.span) return "";
  const a = localParts(style.span.from, tz).date;
  const b = localParts(style.span.to, tz).date;
  return a === b ? a : `${a} 至 ${b}`;
}

/** 聊天记录排成"[时间] 名字：内容"之后大约分成几段（按天分隔、长时间没聊会提前断开，所以按九成算）。 */
export function estimateChunks(transcriptChars, depth = "full") {
  return Math.min(Math.max(1, Math.ceil(transcriptChars / (CHUNK_CHARS * 0.9))), DEPTHS[depthKey(depth)].chunks);
}

/** 预估调用次数，给用户看：逐段精读 + 时间线归纳 + 整合档案 + 整理记忆（大致）。 */
export function estimateCalls(transcriptChars, depth = "full") {
  return estimateWork(estimateChunks(transcriptChars, depth)).calls;
}

/**
 * 跑一次导入整合。
 *   parsed：[{ name, messages }]（parseChat 的结果；为空时只用已有记录重新整合）
 *   cloneId：追加/重新整合已有角色；不传则新建
 * 返回角色对象（含 warnings）。
 */
export async function runImport({ home, parsed = [], cloneId = null, target = "", me = "", name = "", relation = "", notes = "", depth = "full", others, llm, tz = "Asia/Shanghai", log, onProgress = () => {} }) {
  const step = (key, status, extra = {}) => onProgress({ step: key, status, ...extra });
  const warnings = [];
  const existing = cloneId ? loadClone(home, cloneId) : null;
  if (cloneId && !existing) throw new Error(tr("要追加的角色不存在"));
  const id = existing?.id ?? newCloneId();
  const dir = cloneDir(home, id);
  fs.mkdirSync(dir, { recursive: true });
  const store = new Store(path.join(dir, "data.db"));

  try {
    // 1. 读取
    step("parse", "running");
    let taName = existing?.sourceName ?? target;
    let meName = existing?.meName ?? me;
    let added = 0;
    if (parsed.length) {
      const all = parsed.flatMap((p) => p.messages.map((m) => ({ ...m, source: p.name })));
      const roles = assignRoles(all, { target: target || taName, me: me || meName });
      taName = roles.target;
      meName = roles.me || meName || "我";
      const bySource = new Map();
      for (const m of roles.messages) {
        if (!bySource.has(m.source)) bySource.set(m.source, []);
        bySource.get(m.source).push(m);
      }
      for (const [src, rows] of bySource) added += store.addHistory(rows, src);
    }
    const history = store.allHistory();
    const taCount = history.filter((m) => m.who === "ta").length;
    // 群聊里除了你们俩的其他人：默认他们的话只存在本机，不交给模型（用户在「谁是谁」里打开开关才带上）
    const withOthers = others ?? existing?.withOthers ?? false;
    const otherMsgs = history.filter((m) => m.who === "other");
    const otherPeople = new Set(otherMsgs.map((m) => m.sender)).size;
    if (taCount < 5) throw new Error(tr("TA 的消息只有 {taCount} 条，太少了，至少需要几十条才能学出说话风格。", { taCount }));
    const othersNote = otherMsgs.length && !withOthers ? tr("；群里其他 {people} 人的 {count} 条消息只留在本机，不交给 AI", { people: otherPeople, count: otherMsgs.length }) : "";
    step("parse", "done", { message: tr("共 {total} 条消息，其中 TA 说了 {taCount} 条{2}", { total: history.length, taCount, "2": parsed.length ? tr("（本次新增 {added} 条）", { added }) : "" }) + othersNote });

    // 2. 风格
    step("style", "running");
    const style = analyzeStyle(history, { tz });
    const guide = styleGuide(style); // 给模型看的：用中文原文（提示词是中文写的）
    // 显示在设置台上的那份跟界面语言走
    const shown = styleGuide(style, "你", tr);
    step("style", "done", { message: [...shown.slice(0, 2), ...timingLines(style.timing, tr).slice(0, 2)].join(tr("；")) });

    // 3. 语料
    step("corpus", "running");
    const { exchanges, openers } = buildExchanges(history, { others: withOthers });
    store.replaceCorpus(["import", "opener"], [...exchanges.map((e) => ({ ...e, source: "import" })), ...openers.map((o) => ({ ...o, prompt: "", source: "opener" }))]);
    const lenRange = style.len.p50 ? [Math.max(1, style.len.p25 * 0.6), style.len.p90 * 1.6] : null;
    const anchors = selectAnchors(exchanges, { k: 16, lenRange });
    step("corpus", "done", { message: tr("{exchanges} 段真实对话、{openers} 次 TA 主动开口", { exchanges: exchanges.length, openers: openers.length }) });

    // 4~7. AI：逐段精读 → 按时间线归纳 → 整合档案（核对原话）→ 整理长期记忆
    const displayName = name || existing?.name || taName;
    const textOnly = history.filter((m) => m.who !== "other" || (withOthers && !isPlaceholder(m.text)));
    const chunks = pickChunks(chunkTranscript(textOnly, { taName: displayName, meName, tz }), depth);
    step("distill", "running", { done: 0, total: chunks.length });
    let result = null;
    let current = "distill";
    try {
      result = await distill({
        llm: inLang(llm, style.lang), // 非中文聊天：每一步都点名用那种语言写
        chunks,
        taName: displayName,
        meName,
        relation: relation || existing?.relation || "",
        notes: notes || existing?.notes || "",
        styleLines: guide,
        span: spanLabel(style, tz),
        taTexts: history.filter((m) => m.who === "ta" && !isPlaceholder(m.text)).map((m) => m.text),
        tz,
        depthNote: depthKey(depth) === "full" ? tr("（全部读完）") : tr("（抽样）"),
        log,
        onProgress: ({ phase, status, done, total, message, eta, parallel }) => {
          current = PHASE_STEP[phase] ?? current;
          step(current, status, { done, total, message, eta, parallel });
        },
      });
    } catch (err) {
      warnings.push(tr("AI 整合没有完成：{message}。已先用统计结果生成基础档案，检查模型设置后可以点\"重新整合\"。", { message: err.message }));
      step(current, "failed", { message: err.message });
      for (const k of ["periods", "profile"]) if (k !== current) step(k, "failed", { message: tr("没有进行") });
    }

    // 写入长期记忆：重要程度、情绪由 AI 打分；聊天里反复提到的事，TA 记得更牢（反复"复述"过）
    step("memory", "running");
    let clock = Date.now();
    const memory = new Memory({ store, now: () => clock, tz, log });
    memory.setEntities((result?.brain?.people ?? []).map((p) => p.name));
    let memCount = 0;
    const stability = (importance, count) => Math.round(120 * importance * (1 + 0.3 * Math.min(8, count - 1)));
    if (result) {
      const write = async (items, kind, extra = () => ({})) => {
        for (const x of items) {
          clock = x.ts ?? Date.now();
          const importance = x.importance ?? (kind === "fact" ? Math.min(8, 4 + x.count) : 6);
          const r = await memory.add(OWNER, { content: x.text, kind, importance, valence: x.valence, arousal: x.arousal, date: x.date, source: "import", stability: stability(importance, x.count ?? 1), ...extra(x) });
          if (r && !r.merged) memCount++;
        }
      };
      await write(result.userFacts, "fact", () => ({ lastUsedAt: style.span?.to ?? clock }));
      await write(result.events, "event");
      // TA 自己的经历：以后聊到时 TA 记得自己说过、做过什么，不会前后矛盾
      await write(result.selfEvents, "self");
    }
    const now = Date.now();
    const userCall = result?.taCallsUser || existing?.taCallsUser || "";
    if (userCall) store.setProfile(OWNER, "称呼", userCall, now);

    // 最近的一段真实聊天接到对话历史里：第一次在微信上聊天时，TA 记得你们上次聊到哪
    let seededUpTo = 0;
    if (store.countMessages(OWNER) === 0 && otherMsgs.length < history.length * 0.05) {
      for (const m of history.filter((x) => x.who !== "other").slice(-40)) {
        seededUpTo = store.addMessage({ peer: OWNER, role: m.who === "ta" ? "assistant" : "user", content: m.text, ts: m.ts ?? now, channel: "import" });
      }
    }
    const st = store.getState(OWNER) ?? defaultState(now, { intimacy: 80 });
    st.firstMetAt = style.span?.from ?? st.firstMetAt ?? now;
    st.intimacy = Math.max(st.intimacy ?? 0, 80);
    if (seededUpTo) st.reflectedUpTo = Math.max(st.reflectedUpTo ?? 0, seededUpTo);
    store.setState(OWNER, st);
    const organized = result?.stats?.memoryOrganized ?? 0;
    step("memory", "done", { message: tr("新增 {memCount} 条记忆{1}", { memCount, "1": organized ? tr("（AI 整理了 {organized} 条原始片段）", { organized }) : "" }) });

    const clone = saveClone(home, withPhraseUse({
      id,
      name: displayName,
      sourceName: taName,
      meName,
      relation: relation || existing?.relation || "",
      notes: notes || existing?.notes || "",
      brain: result?.brain ?? existing?.brain ?? null,
      periods: result?.periods ?? existing?.periods ?? [],
      card: result?.card || existing?.card || `## 说话方式\n${guide.map((l) => `- ${l}`).join("\n")}`,
      taCallsUser: userCall,
      withOthers, // 群聊里其他人的话有没有交给 AI；重新整合、追加时沿用
      style,
      anchors,
      depth,
      tz, // 聊天记录里的时间是按哪个地区理解的；设置里换了地区，会按新地区重新理解
      sources: [...(existing?.sources ?? []), ...parsed.map((p) => ({ name: p.name, messages: p.messages.length, format: p.format ?? "" }))],
      counts: { history: history.length, ta: taCount, exchanges: exchanges.length, openers: openers.length, memories: store.listMemories(OWNER).length },
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }, history));
    return { ...clone, warnings, incomplete: !result }; // incomplete：AI 整合没完成，只有统计出来的基础档案
  } finally {
    store.close();
  }
}

/** 解析多个上传的文件（给命令行用；网页端是逐个上传、逐个解析的）。 */
export function parseFiles(files, { tz } = {}) {
  return files.map((f) => {
    const r = parseChat(f.data, { filename: f.name, tz });
    return { name: f.name, format: r.format, messages: r.messages, participants: r.participants };
  });
}
