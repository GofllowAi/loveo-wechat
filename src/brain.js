// TA 的"脑子"：一个人之所以像一个人，不只是说话方式，还有 TA 是谁、在乎什么、身边有谁、
// 经历过什么、开心难过时什么样、怎么看你、最近在操心什么。
// 这里定义它的结构，负责：规整（模型输出和用户编辑都要过一遍）、渲染成提示词、和"每行一条"的编辑格式互转。

import { escapeRe } from "./util/text.js";

const MAX_ITEMS = 40;
const str = (v, max = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const list = (v, max = 120) =>
  (Array.isArray(v) ? v : [])
    .map((x) => str(typeof x === "string" ? x : (x?.text ?? x?.content ?? ""), max))
    .filter(Boolean)
    .slice(0, MAX_ITEMS);
const pairs = (v, a, b, max = 160) =>
  (Array.isArray(v) ? v : [])
    .map((x) => (x && typeof x === "object" ? { [a]: str(x[a], 40), [b]: str(x[b], max) } : null))
    .filter((x) => x && (x[a] || x[b]))
    .slice(0, MAX_ITEMS);

export const EMPTY_BRAIN = {
  basics: [], // [{ k: "职业", v: "护士" }]
  personality: [], // [{ trait: "嘴硬心软", evidence: "嘴上嫌对方记性差，转头就叮嘱他吃饭" }]
  values: [],
  likes: [],
  dislikes: [],
  habits: [],
  people: [], // [{ name, relation, note }]
  life: [], // [{ when, event }] TA 自己的经历
  emotions: [], // [{ k: "开心时", v: "连发好几条，哈哈哈哈哈" }]
  opinions: [], // TA 对事情的看法和态度
  speech: [],
  catchphrases: [], // 口头禅、语气词、常用表情，聊天记录里的原样
  reactions: [], // [{ k: "对方说加班到很晚", v: "先骂老板再催他点外卖：「你们老板是魔鬼吧」" }]
  relationship: { label: "", view: "", taCallsUser: "", userCallsTa: "", dynamics: "", moments: [], jokes: [], sensitive: [] },
  topics: [], // 两人常聊的话题
  chapters: [], // [{ when: "2023 年春", event: "刚在一起，天天聊到半夜" }] 你们一路走来的几个阶段，从早到晚
  concerns: [],
  never: [],
};

/** 把任意输入（模型输出、页面提交、旧数据）规整成合法的脑子结构。 */
export function normalizeBrain(input = {}) {
  const b = input && typeof input === "object" ? input : {};
  const r = b.relationship && typeof b.relationship === "object" ? b.relationship : {};
  return {
    basics: pairs(b.basics, "k", "v"),
    personality: (Array.isArray(b.personality) ? b.personality : [])
      .map((x) => (typeof x === "string" ? { trait: str(x, 60), evidence: "" } : { trait: str(x?.trait, 60), evidence: str(x?.evidence, 160) }))
      .filter((x) => x.trait)
      .slice(0, MAX_ITEMS),
    values: list(b.values),
    likes: list(b.likes, 60),
    dislikes: list(b.dislikes, 60),
    habits: list(b.habits),
    people: (Array.isArray(b.people) ? b.people : [])
      .map((x) => ({ name: str(x?.name, 30), relation: str(x?.relation, 40), note: str(x?.note, 120) }))
      .filter((x) => x.name)
      .slice(0, MAX_ITEMS),
    life: pairs(b.life, "when", "event"),
    emotions: pairs(b.emotions, "k", "v"),
    opinions: list(b.opinions),
    speech: list(b.speech),
    catchphrases: list(b.catchphrases, 30),
    reactions: pairs(b.reactions, "k", "v", 200),
    relationship: {
      label: str(r.label, 40),
      view: str(r.view, 300),
      taCallsUser: str(r.taCallsUser, 30),
      userCallsTa: str(r.userCallsTa, 30),
      dynamics: str(r.dynamics, 300),
      moments: pairs(r.moments, "when", "event"),
      jokes: list(r.jokes),
      sensitive: list(r.sensitive),
    },
    topics: list(b.topics, 40),
    chapters: pairs(b.chapters, "when", "event", 240),
    concerns: list(b.concerns),
    never: list(b.never),
  };
}

export function isEmptyBrain(b) {
  if (!b) return true;
  const n = normalizeBrain(b);
  return !Object.entries(n).some(([k, v]) => (k === "relationship" ? Object.values(v).some((x) => (Array.isArray(x) ? x.length : x)) : v.length));
}

// ---------- 称呼和口头禅实际多常用 ----------
// 整理人格时，模型会把只出现过一两次的叫法当成固定称呼（一个人 303 条短信里只叫过一次「Yo dawg」，复刻的每条都这么叫），
// 口头禅也不标常用程度。按 TA 自己的聊天记录数一数每个说法出现在多少条消息里，写进档案。
const USE_PUNCT = /[~～.。!！?？,，…、]+/g;
const useNorm = (s) => String(s).replace(USE_PUNCT, " ").replace(/\s+/g, " ").trim();
const USE_MIN = 30; // TA 的消息少于这么多条时不标（样本太小）

/** 「老婆、亲爱的」「da / dear」这种写在一起的几个称呼拆开。 */
export function splitNames(s) {
  return String(s ?? "")
    .split(/\s*(?:[、,，/;；|｜]|\bor\b|或者|或)\s*/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** 每个称呼、口头禅出现在 TA 多少条消息里：{ v, n: TA 的消息条数, counts: { 说法: 条数 } }。 */
export function phraseUse(texts, brain) {
  const b = normalizeBrain(brain);
  const raw = texts.map(String);
  const norm = raw.map(useNorm);
  const counts = {};
  for (const p of new Set([...splitNames(b.relationship.taCallsUser), ...b.catchphrases])) {
    const key = useNorm(p);
    if (!key || !/[\p{L}\p{N}]/u.test(key)) counts[p] = raw.filter((t) => t.includes(p)).length; // 颜文字、符号：原样找
    else if (/[A-Za-z]/.test(key)) {
      const re = new RegExp(`(?<![A-Za-z'’])${escapeRe(key)}(?![A-Za-z'’])`, "i"); // I'd 里的 d 不算
      counts[p] = norm.filter((t) => re.test(t)).length;
    } else counts[p] = norm.filter((t) => t.includes(key)).length;
  }
  return { v: 1, n: raw.length, counts };
}

/** 这个说法 TA 用了几条；没统计（预设角色、样本太小、记录里一次都没找到——多半是用户自己填的）返回 null。 */
function usedIn(use, p) {
  const c = use && use.n >= USE_MIN ? use.counts?.[p] : undefined;
  return c ? c : null;
}
/** 只出现过一次的，不算习惯。 */
const once = (use, p) => usedIn(use, p) === 1 && use.n >= 100;
const freq = (count, n, verb) => (count / n >= 0.5 ? `大多数消息里都${verb}` : `大约每 ${Math.max(2, Math.round(n / count))} 条${verb}一次`);

/** TA 怎么叫对方：带上实际多常叫；记录里几乎没叫过的不写。 */
export function callText(taCallsUser, use, meName = "对方") {
  const names = splitNames(taCallsUser);
  if (!names.length) return "";
  if (!names.some((x) => usedIn(use, x))) return `你平时叫${meName}「${taCallsUser}」`;
  const kept = names.filter((x) => !once(use, x));
  if (!kept.length) return `你平时基本不叫${meName}的称呼，有话直接说`;
  const parts = kept.map((x) => (usedIn(use, x) ? `「${x}」（${freq(usedIn(use, x), use.n, "叫")}）` : `「${x}」`));
  const often = kept.some((x) => (usedIn(use, x) ?? 0) / use.n >= 0.5);
  return `你平时叫${meName}${parts.join("、")}${often ? "" : "；多数消息不带称呼，有话直接说"}`;
}

/** 脑子 → 写给模型看的人格档案（第二人称"你"）。use：phraseUse 的结果，有就给称呼和口头禅标上实际多常用。 */
export function renderCard(brain, { name = "TA", meName = "对方", notes = "", use = null } = {}) {
  const b = normalizeBrain(brain);
  const out = [];
  const sec = (title, lines) => {
    const ls = lines.filter(Boolean);
    if (ls.length) out.push(`## ${title}\n${ls.map((l) => `- ${l}`).join("\n")}`);
  };
  sec("你是谁", [`你是${name}`, ...b.basics.map((x) => `${x.k}：${x.v}`), notes]);
  sec("性格", b.personality.map((x) => (x.evidence ? `${x.trait}（比如：${x.evidence}）` : x.trait)));
  sec("你在乎的", b.values);
  sec("你对事情的看法", b.opinions);
  sec("喜欢", b.likes);
  sec("讨厌", b.dislikes);
  sec("生活习惯", b.habits);
  sec("你生活里的人", b.people.map((p) => `${p.name}：${[p.relation, p.note].filter(Boolean).join("，")}`));
  sec("你自己的经历", b.life.map((x) => (x.when ? `${x.when}：${x.event}` : x.event)));
  const r = b.relationship;
  sec(`你和${meName}`, [
    r.label && `你们的关系：${r.label}`,
    r.view && `你怎么看${meName}：${r.view}`,
    r.taCallsUser && callText(r.taCallsUser, use, meName),
    r.userCallsTa && `${meName}叫你「${r.userCallsTa}」`,
    r.dynamics && `你们的相处方式：${r.dynamics}`,
    ...r.moments.map((m) => `${m.when ? `${m.when}，` : ""}${m.event}`),
  ]);
  sec(`你和${meName}一路走来（从早到晚，最后一段就是现在）`, b.chapters.map((x) => (x.when ? `${x.when}：${x.event}` : x.event)));
  sec("你们常聊的", b.topics);
  sec("你们之间的梗", r.jokes);
  sec("要小心的话题", r.sensitive);
  sec("你的情绪", b.emotions.map((x) => `${x.k}：${x.v}`));
  sec("说话方式", b.speech);
  const counted = b.catchphrases.some((c) => usedIn(use, c));
  sec(
    counted ? "口头禅（你真的这么说；括号里是你平时多久说一次，照这个频率来，别每条都用）" : "口头禅（你真的这么说；自然地用，别每句都用）",
    b.catchphrases.filter((c) => !once(use, c)).map((c) => (usedIn(use, c) ? `${c}（${freq(usedIn(use, c), use.n, "说")}）` : c)),
  );
  sec("遇到这些情况，你通常这样回", b.reactions.map((x) => (x.k ? `${x.k}：${x.v}` : x.v)));
  sec("你最近在操心、在期待的事", b.concerns);
  sec("你不会做的事", b.never);
  return out.join("\n\n");
}

// ---------- 页面上"每行一条"的编辑格式 ----------
const SEP = /\s*[｜|]\s*/;
const KV = /^\s*([^：:]{1,20})\s*[：:]\s*(.+)$/;

const lines = (text) =>
  String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-•·]\s*/, "").trim())
    .filter(Boolean);

/** 各字段在编辑框里的写法。 */
export const FIELD_FORMATS = {
  basics: { hint: "每行一条，写成「项目：内容」，例如：职业：护士", toText: (v) => v.map((x) => `${x.k}：${x.v}`).join("\n"), fromText: (t) => lines(t).map((l) => (KV.exec(l) ? { k: KV.exec(l)[1], v: KV.exec(l)[2] } : { k: "", v: l })) },
  personality: { hint: "每行一个特点，可以用「｜」接上依据，例如：嘴硬心软｜嘴上嫌他，转头就叮嘱他吃饭", toText: (v) => v.map((x) => (x.evidence ? `${x.trait}｜${x.evidence}` : x.trait)).join("\n"), fromText: (t) => lines(t).map((l) => { const [trait, ...rest] = l.split(SEP); return { trait, evidence: rest.join("，") }; }) },
  people: { hint: "每行一个人，写成「名字｜和 TA 的关系｜备注」，例如：可乐｜养的猫｜白色，爱咬耳机线", toText: (v) => v.map((p) => [p.name, p.relation, p.note].filter((x, i) => x || i < 2).join("｜")).join("\n"), fromText: (t) => lines(t).map((l) => { const [name, relation = "", ...note] = l.split(SEP); return { name, relation, note: note.join("，") }; }) },
  life: { hint: "每行一件事，写成「时间｜事情」，例如：2023 年｜从老家搬到杭州", toText: (v) => v.map((x) => (x.when ? `${x.when}｜${x.event}` : x.event)).join("\n"), fromText: (t) => lines(t).map((l) => { const parts = l.split(SEP); return parts.length > 1 ? { when: parts[0], event: parts.slice(1).join("，") } : { when: "", event: l }; }) },
  emotions: { hint: "每行一种情况，写成「情况：表现」，例如：生气时：不说话，只回「哦」", toText: (v) => v.map((x) => `${x.k}：${x.v}`).join("\n"), fromText: (t) => lines(t).map((l) => (KV.exec(l) ? { k: KV.exec(l)[1], v: KV.exec(l)[2] } : { k: "", v: l })) },
  reactions: { hint: "每行一种情况，写成「情况：怎么回」，最好带原话，例如：对方说加班：先骂老板，再催他点外卖「你们老板是魔鬼吧」", toText: (v) => v.map((x) => (x.k ? `${x.k}：${x.v}` : x.v)).join("\n"), fromText: (t) => lines(t).map((l) => (KV.exec(l) ? { k: KV.exec(l)[1], v: KV.exec(l)[2] } : { k: "", v: l })) },
  chapters: { hint: "每行一个阶段，从早到晚，写成「时间｜那段时间 TA 的生活和你们的关系」，例如：2023 年春｜刚在一起，天天聊到半夜", toText: (v) => v.map((x) => (x.when ? `${x.when}｜${x.event}` : x.event)).join("\n"), fromText: (t) => lines(t).map((l) => { const parts = l.split(SEP); return parts.length > 1 ? { when: parts[0], event: parts.slice(1).join("，") } : { when: "", event: l }; }) },
  moments: { hint: "每行一件事，写成「时间｜事情」", toText: (v) => v.map((x) => (x.when ? `${x.when}｜${x.event}` : x.event)).join("\n"), fromText: (t) => lines(t).map((l) => { const parts = l.split(SEP); return parts.length > 1 ? { when: parts[0], event: parts.slice(1).join("，") } : { when: "", event: l }; }) },
};
const PLAIN = { hint: "每行一条", toText: (v) => v.join("\n"), fromText: lines };
export const formatOf = (field) => FIELD_FORMATS[field] ?? PLAIN;

/** 页面上可编辑的字段，按分组显示。fmt 对应上面的编辑格式；scalar 是单行文字。 */
export const BRAIN_FIELDS = [
  { key: "basics", label: "基本情况", group: "persona", fmt: "basics" },
  { key: "personality", label: "性格", group: "persona", fmt: "personality" },
  { key: "values", label: "在乎的", group: "persona" },
  { key: "likes", label: "喜欢", group: "persona" },
  { key: "dislikes", label: "讨厌", group: "persona" },
  { key: "habits", label: "生活习惯", group: "persona" },
  { key: "emotions", label: "情绪反应", group: "persona", fmt: "emotions" },
  { key: "opinions", label: "TA 的看法", group: "persona" },
  { key: "never", label: "TA 不会做的事", group: "persona" },
  { key: "people", label: "身边的人", group: "life", fmt: "people" },
  { key: "life", label: "TA 的经历", group: "life", fmt: "life" },
  { key: "concerns", label: "最近在操心的事", group: "life" },
  { key: "relationship.label", label: "你们的关系", group: "us", scalar: true },
  { key: "relationship.view", label: "TA 怎么看你", group: "us", scalar: true },
  { key: "relationship.taCallsUser", label: "TA 叫你", group: "us", scalar: true },
  { key: "relationship.userCallsTa", label: "你叫 TA", group: "us", scalar: true },
  { key: "relationship.dynamics", label: "相处方式", group: "us", scalar: true },
  { key: "chapters", label: "你们一路走来", group: "us", fmt: "chapters" },
  { key: "relationship.moments", label: "你们之间的事", group: "us", fmt: "moments" },
  { key: "topics", label: "你们常聊的", group: "us" },
  { key: "relationship.jokes", label: "你们的梗", group: "us" },
  { key: "relationship.sensitive", label: "要小心的话题", group: "us" },
  { key: "speech", label: "说话方式", group: "speech" },
  { key: "catchphrases", label: "口头禅", group: "speech" },
  { key: "reactions", label: "遇到事情时怎么回", group: "speech", fmt: "reactions" },
];

const getPath = (obj, key) => key.split(".").reduce((o, k) => o?.[k], obj);

/** 脑子 → 各字段的编辑文本。 */
export function brainToText(brain) {
  const b = normalizeBrain(brain);
  return Object.fromEntries(BRAIN_FIELDS.map((f) => [f.key, f.scalar ? getPath(b, f.key) ?? "" : formatOf(f.fmt).toText(getPath(b, f.key) ?? [])]));
}

/** 各字段的编辑文本 → 脑子。没提交的字段保留原值。 */
export function brainFromText(text, base = {}) {
  const b = structuredClone(normalizeBrain(base));
  for (const f of BRAIN_FIELDS) {
    if (!(f.key in (text ?? {}))) continue;
    const value = f.scalar ? String(text[f.key] ?? "") : formatOf(f.fmt).fromText(text[f.key]);
    const path = f.key.split(".");
    let o = b;
    for (const k of path.slice(0, -1)) o = o[k];
    o[path.at(-1)] = value;
  }
  return normalizeBrain(b);
}

/** 心情词 → 情绪效价（-1 难过 … 1 开心），用于心情随时间回落的计算。 */
const VALENCE = [
  [/幸福|甜|超开心|兴奋/, 0.8],
  [/开心|高兴|快乐|愉快|满足|得意/, 0.6],
  [/期待|害羞|感动|温暖|安心/, 0.45],
  [/放松|轻松|想念|好奇/, 0.25],
  [/平静|还行|一般/, 0.1],
  [/困|懒|无聊|心疼/, -0.1],
  [/无语|吃醋|担心|着急|紧张|焦虑|累/, -0.3],
  [/烦|不爽|郁闷|失落/, -0.45],
  [/委屈|难过|伤心|生气|气死|崩溃|害怕/, -0.6],
];
export function valenceOf(label) {
  const s = String(label ?? "");
  for (const [re, v] of VALENCE) if (re.test(s)) return v;
  return 0;
}
