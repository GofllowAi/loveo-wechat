// 用大模型从聊天记录里"读懂"一个人。分四步，每一步都由大模型来做：
//   1. 逐段精读：每一段聊天都读，提取 TA 是谁、性格、身边的人、经历、口头禅、看法、情绪、
//      遇到事情时怎么回（带原话），以及关于你、关于你们的事；
//   2. 按时间线归纳：同一时期（大致按月）的段落合在一起，写出那段时间 TA 的生活、心情和你们的关系，
//      TA 因此知道自己是怎么一路变过来的、"现在"是什么状态；
//   3. 整合人物档案：所有材料合成一份档案，再逐句核对档案里引用的"原话"，聊天记录里找不到的去掉；
//   4. 整理长期记忆：同一件事合并、前后说法不一样的按时间合成一条，每条打上重要程度和情绪。
// 任何一步失败都有退路（直接用上一步的材料），不会让整合整个失败。
import { SAME_LANG, asArray, extractJson } from "../util/misc.js";
import { jaccard, tokenize } from "../util/text.js";
import { isEmptyBrain, normalizeBrain, renderCard } from "../brain.js";
import { localParts } from "../util/time.js";
import { tr } from "../i18n/index.js";


/** 把消息按时间切成若干段文字记录，每段不超过 maxChars，尽量在聊天间隙处切开。 */
/** 同一个人连着发的几条消息合成一行，用它隔开（名字和时间只写一次，模型要读的字少三成左右）。 */
export const BURST_SEP = "／";
const BURST_GAP = 3 * 60_000, BURST_SPAN = 10 * 60_000, BURST_MAX = 300;

export function chunkTranscript(messages, { taName, meName, tz, maxChars = CHUNK_CHARS, gapMs = 3 * 3_600_000 } = {}) {
  const chunks = [];
  let cur = null;
  let lastDay = "";
  let lastTs = null;
  let burst = null; // 当前这一行：谁说的、从几点开始、最后一条几点、多长
  const flush = () => {
    if (cur && cur.lines.length) chunks.push({ text: cur.lines.join("\n"), from: cur.from, to: cur.to, count: cur.count });
    cur = null;
    burst = null;
  };
  for (const m of messages) {
    const name = m.who === "ta" ? taName : m.who === "me" ? meName : m.sender;
    const text = m.text.replace(/\n/g, " ");
    const lp = m.ts ? localParts(m.ts, tz) : null;
    // 几分钟内同一个人连发的（同一天里），接在上一行后面
    if (cur && burst && burst.name === name && (!lp || lp.date === lastDay) && burst.len + text.length < BURST_MAX && cur.size + text.length + 1 <= maxChars &&
        (m.ts && burst.last ? m.ts - burst.last <= BURST_GAP && m.ts - burst.start <= BURST_SPAN : !m.ts && !burst.last)) {
      cur.lines[cur.lines.length - 1] += BURST_SEP + text;
      cur.size += text.length + 1;
      cur.count++;
      burst.len += text.length + 1;
      if (m.ts) {
        burst.last = m.ts;
        cur.to = m.ts;
        lastTs = m.ts;
      }
      continue;
    }
    const line = `${lp ? `[${lp.hm}] ` : ""}${name}：${text}`;
    const bigGap = m.ts && lastTs && m.ts - lastTs > gapMs;
    // 隔了好几个小时没聊、这一段也装得差不多了（七成半），就在这里断开，让一段尽量是完整的几次聊天
    if (cur && (cur.size + line.length > maxChars || (bigGap && cur.size > maxChars * 0.75))) flush();
    if (!cur) {
      cur = { lines: [], size: 0, from: m.ts ?? null, to: m.ts ?? null, count: 0 };
      lastDay = "";
    }
    if (lp && lp.date !== lastDay) {
      cur.lines.push(`—— ${lp.date} ${lp.weekdayLabel} ——`);
      lastDay = lp.date;
    }
    cur.lines.push(line);
    cur.size += line.length + 1;
    cur.count++;
    burst = { name, start: m.ts ?? null, last: m.ts ?? null, len: line.length };
    if (m.ts) {
      cur.to = m.ts;
      lastTs = m.ts;
    }
  }
  flush();
  return chunks;
}

// 默认"完整"：每一段聊天都读，不抽样。记录特别多、想先快速看看效果时，可以选"抽样"。
export const DEPTHS = {
  full: { label: "完整（全部读完）", chunks: Infinity },
  sample: { label: "抽样（快、省）", chunks: 24 },
};
const LEGACY_DEPTH = { quick: "sample", standard: "sample", deep: "full" };
export const depthKey = (d) => (DEPTHS[d] ? d : (LEGACY_DEPTH[d] ?? "full"));

/** 按深度挑要读的段落：一半给最近的聊天（最能代表现在的 TA），一半在更早的记录里均匀抽。 */
export function pickChunks(chunks, depth = "full") {
  const want = DEPTHS[depthKey(depth)].chunks;
  if (chunks.length <= want) return chunks.map((c, i) => ({ ...c, index: i }));
  const recentN = Math.ceil(want / 2);
  const picked = new Set();
  for (let i = chunks.length - recentN; i < chunks.length; i++) picked.add(i);
  const rest = want - recentN;
  const span = chunks.length - recentN;
  for (let k = 0; k < rest; k++) picked.add(Math.floor((k + 0.5) * (span / rest)));
  return [...picked].sort((a, b) => a - b).map((i) => ({ ...chunks[i], index: i }));
}


/** 时间线最多分几个时期；长期记忆每次交给模型整理多少条。 */
export const MAX_PERIODS = 18;
export const MEMORY_BATCH = 40;

/**
 * 开始前估一下要多久：每段精读一次模型大约 25~60 秒（看服务商快慢），同时读 concurrency 段；
 * 之后还有时间线归纳、整合档案、整理记忆。返回 { calls, seconds: [少则, 多则] }。
 */
export function estimateWork(chunkCount, { concurrency = CONCURRENCY } = {}) {
  const chunks = Math.max(1, chunkCount);
  const periods = chunks >= 2 ? Math.min(MAX_PERIODS, Math.ceil(chunks / 3)) : 0;
  const memory = Math.min(45, Math.max(1, Math.ceil((chunks * 15) / MEMORY_BATCH)));
  const waves = (n) => Math.ceil(n / concurrency);
  const at = (mapSec) => waves(chunks) * mapSec + waves(periods) * mapSec * 0.35 + mapSec * 1.8 + waves(memory) * mapSec * 0.9 + 10;
  return { calls: chunks + periods + 1 + memory, seconds: [Math.round(at(25)), Math.round(at(60))] };
}
const PER_ARRAY = 16; // 每段读 8000 字左右，能提取的条数也相应多一些
/** 每段聊天大约多少字：越大调用次数越少、越快；8000 字对现在的模型都不算长。 */
export const CHUNK_CHARS = 8000;
/** 默认同时读几段。服务商限流（429）时会自动减半。 */
export const CONCURRENCY = 8;

// ---------------- 1. 逐段精读 ----------------
export function mapPrompt({ chunk, taName, meName }) {
  return `下面是「${meName}」和「${taName}」之间的一段真实微信聊天记录。我们要尽可能完整地还原「${taName}」这个人——不只是说话方式，还有 TA 是谁、在乎什么、身边有谁、经历过什么、怎么看事情、情绪上来时什么样、怎么看${meName}。请从这段记录里仔细提炼，宁可细一点。

【聊天记录】（方括号里是时间；同一个人几分钟内连着发的几条合在一行，用「${BURST_SEP}」隔开，每个「${BURST_SEP}」就是新的一条消息）
${chunk.text}

只输出 JSON（所有字段都可以留空）：
{
  "ta_basics": ["${taName}的基本情况，写成「项目：内容」，如「职业：护士」「城市：杭州」「家人：爸妈在老家」「住处：一个人租房」"],
  "ta_traits": ["性格特点｜记录里的依据，如「嘴硬心软｜嘴上嫌对方记性差，转头就叮嘱他吃饭」"],
  "ta_values": ["${taName}在乎什么、坚持什么、看重什么"],
  "ta_opinions": ["${taName}对事情的看法和态度（工作、感情、钱、家人、社会上的事、某个人…），写成「对什么：怎么看」，尽量带原话"],
  "ta_likes": ["喜欢的东西、吃的、做的事"],
  "ta_dislikes": ["讨厌、不吃、受不了的东西"],
  "ta_habits": ["生活习惯、作息、工作节奏"],
  "ta_people": ["${taName}生活里的人或宠物，写成「名字｜和${taName}的关系｜一句备注」"],
  "ta_life": [{"content": "${taName}自己经历的事（用「我」指代${taName}）", "date": "YYYY-MM-DD 或 null"}],
  "ta_emotions": ["情绪模式，写成「情况：表现」，如「开心时：连发好几条，哈哈哈哈哈」「生气时：……」「难过时：……」「关心人时：……」「闹别扭时：……」"],
  "ta_style": ["说话方式上的特点：用词、语气、怎么开玩笑、怎么撒娇或敷衍"],
  "ta_catchphrases": ["${taName}的口头禅、常用语气词、常用表情或颜文字，一字不改照抄原样，如「笑死」「啊这」「[旺柴]」"],
  "ta_reactions": ["遇到某种情况时${taName}的典型回法，写成「情况：怎么回，带上原话」，如「对方说加班到很晚：先骂老板，再催他点外卖——「你们老板是魔鬼吧」「快去点外卖」」"],
  "ta_concerns": ["这段时间${taName}在操心、期待或计划的事"],
  "ta_mood": "这段时间${taName}的状态和心情（一句话）",
  "ta_view_of_user": "${taName}怎么看${meName}、对${meName}是什么感情（一句话）",
  "ta_calls_user": ["${taName}对${meName}的称呼"],
  "user_calls_ta": ["${meName}对${taName}的称呼"],
  "user_facts": ["关于${meName}的事实，用「对方」指代${meName}，如「对方是程序员，经常加班」"],
  "events": [{"content": "两人之间发生的事、共同经历或约定，用「我」指代${taName}、「对方」指代${meName}", "date": "YYYY-MM-DD 或 null"}],
  "topics": ["这段两人在聊的话题，几个字一个"],
  "inside_jokes": ["两人之间的梗、外号、只有他们懂的说法"],
  "sensitive": ["两人之间敏感的话题、${taName}的雷区"],
  "relationship": "从这段看两人是什么关系、怎么相处（一句话）"
}

要求：只写记录里有依据的内容，不要推测和编造；每个数组最多 ${PER_ARRAY} 条，每条尽量简短（一般不超过 40 字）；ta_reactions、ta_style、ta_opinions 尽量引用原话，引用时一字不改，放在「」里；ta_catchphrases 只写${taName}真的说过的。`;
}

// ---------------- 2. 按时间线归纳 ----------------
const monthLabel = (a, b) => {
  const f = (k) => (/^\d{4}-\d{2}$/.test(k) ? `${k.slice(0, 4)} 年 ${Number(k.slice(5))} 月` : "");
  const x = f(a), y = b && b !== a ? f(b) : "";
  return x && y ? `${x} ~ ${y}` : x || "那段时间";
};

/** 把每一段的精读结果按时间（大致按月）分成几个时期；太多就把相邻的小时期合并，最多 max 个。 */
export function groupPeriods(digests, { tz = "Asia/Shanghai", max = MAX_PERIODS } = {}) {
  const groups = [];
  for (const d of [...digests].sort((a, b) => a.index - b.index)) {
    const key = d.to ? localParts(d.to, tz).date.slice(0, 7) : `#${Math.floor(d.index / 6)}`;
    const g = groups.at(-1);
    if (g && g.key === key) g.items.push(d);
    else groups.push({ key, items: [d] });
  }
  while (groups.length > max) {
    let best = 0, size = Infinity;
    for (let i = 0; i < groups.length - 1; i++) {
      const s = groups[i].items.length + groups[i + 1].items.length;
      if (s < size) { size = s; best = i; }
    }
    const [a, b] = groups.splice(best, 2);
    groups.splice(best, 0, { key: a.key, keyTo: b.keyTo ?? b.key, items: [...a.items, ...b.items] });
  }
  return groups.map((g) => ({ when: monthLabel(g.key, g.keyTo), items: g.items }));
}

export function periodPrompt({ taName, meName, period }) {
  const n = period.items.length > 12 ? 3 : 6; // 一个时期段落很多时，每段少列几条，控制长度
  const body = period.items.map((d) => {
    const parts = [
      d.mood && `${taName}的状态：${d.mood}`,
      d.topics.length && `聊的话题：${d.topics.slice(0, n).join("、")}`,
      d.life.length && `${taName}的经历：${d.life.slice(0, n).join("；")}`,
      d.events.length && `两人之间的事：${d.events.slice(0, n).join("；")}`,
      d.concerns.length && `${taName}在操心：${d.concerns.slice(0, n).join("；")}`,
      d.relationship && `相处：${d.relationship}`,
    ].filter(Boolean);
    return `· ${d.label}\n${parts.map((x) => `  - ${x}`).join("\n")}`;
  });
  return `下面是「${meName}」和「${taName}」在【${period.when}】这段时间的聊天里提炼出的要点（按时间先后）。请写出这段时间的小结，让${taName}以后记得"那时候的自己和我们"。

${body.join("\n")}

只输出 JSON：
{
  "summary": "这段时间${taName}的生活和心情，2~3 句，要具体：发生了什么、在忙什么、状态怎么样",
  "relationship": "这段时间两人的关系和相处，一句话（比如刚认识、热恋、冷战、异地、和好……）",
  "mood": "${taName}这段时间的整体情绪，几个字",
  "highlights": ["这段时间最重要的 1~3 件事"]
}
只根据要点写，不要编造。`;
}

function fallbackPeriod(p) {
  const pick = (k) => p.items.flatMap((d) => d[k]).slice(0, 3);
  return {
    when: p.when,
    summary: [...p.items.map((d) => d.mood).filter(Boolean).slice(-2), ...pick("life")].join("；"),
    relationship: p.items.map((d) => d.relationship).filter(Boolean).at(-1) ?? "",
    mood: p.items.map((d) => d.mood).filter(Boolean).at(-1) ?? "",
    highlights: pick("events"),
  };
}

// ---------------- 3. 整合人物档案 ----------------
export function reducePrompt({ taName, meName, relation, notes, material, styleLines, span }) {
  const block = (title, items) => (items?.length ? `【${title}】\n${items.map((x) => `- ${x}`).join("\n")}\n\n` : "");
  return `下面是从「${meName}」和「${taName}」的聊天记录里分段精读、再按时间归纳出的材料（括号里是在几段里出现过）。请把它们整合成「${taName}」的完整人物档案：合并重复、去掉矛盾和偶然的说法、多次出现的优先保留；前后有变化的，以时间线最后一段（最近）为准。只依据材料，不要编造新的事实。

${relation ? `【用户说明的关系】${relation}\n\n` : ""}${notes ? `【用户补充的背景】\n${notes}\n\n` : ""}${span ? `【聊天记录时间跨度】${span}\n\n` : ""}${block("时间线（从早到晚，最后一段是最近）", material.timeline)}${block("统计出的说话习惯", styleLines)}${block("基本情况", material.basics)}${block("性格（特点｜依据）", material.traits)}${block("在乎的", material.values)}${block("看法和态度", material.opinions)}${block("喜欢", material.likes)}${block("讨厌", material.dislikes)}${block("习惯", material.habits)}${block("身边的人（名字｜关系｜备注）", material.people)}${block(`${taName}自己的经历`, material.life)}${block("情绪模式", material.emotions)}${block("说话方式", material.style)}${block("口头禅（原样）", material.catchphrases)}${block("遇到事情时的典型回法（情况：怎么回）", material.reactions)}${block("最近在操心的事", material.concerns)}${block(`${taName}怎么看${meName}`, material.view)}${block(`${taName}对${meName}的称呼`, material.taCalls)}${block(`${meName}对${taName}的称呼`, material.userCalls)}${block("两人的相处", material.relationship)}${block("两人之间的事", material.events)}${block("常聊的话题", material.topics)}${block("梗", material.jokes)}${block("雷区", material.sensitive)}只输出 JSON：
{
  "basics": [{"k": "职业", "v": "护士"}],
  "personality": [{"trait": "嘴硬心软", "evidence": "一句具体的依据"}],
  "values": [], "opinions": ["对什么：怎么看（带原话更好）"], "likes": [], "dislikes": [], "habits": [],
  "people": [{"name": "", "relation": "", "note": ""}],
  "life": [{"when": "时间（可以是年份、月份或空）", "event": "${taName}自己经历的事"}],
  "emotions": [{"k": "开心时", "v": "具体表现"}, {"k": "生气时", "v": ""}, {"k": "难过时", "v": ""}, {"k": "关心人时", "v": ""}, {"k": "闹别扭时", "v": ""}],
  "speech": ["说话方式，具体到用词和语气"],
  "catchphrases": ["口头禅，照抄原样"],
  "reactions": [{"k": "对方说加班到很晚", "v": "先骂老板，再催他点外卖：「你们老板是魔鬼吧」「快去点外卖」"}],
  "relationship": {"label": "关系", "view": "${taName}怎么看${meName}", "taCallsUser": "最常用的称呼", "userCallsTa": "", "dynamics": "相处方式", "moments": [{"when": "", "event": "两人之间重要的事"}], "jokes": [], "sensitive": []},
  "topics": ["两人常聊的话题"],
  "chapters": [{"when": "时间", "event": "那段时间${taName}的生活和你们的关系，一两句"}],
  "concerns": ["聊天记录最后那段时间${taName}在操心、期待的事"],
  "never": ["和${taName}不符、${taName}不会做或不会说的事"]
}

要求：personality 6~12 条，每条都要有依据；reactions 10~24 条，覆盖日常里常见的情况（对方累了、难过、开心、开玩笑、说想你、迟回消息、问在干嘛、吵架、道歉、说晚安…），尽量带原话；emotions 尽量覆盖开心、生气、难过、关心人、闹别扭；catchphrases 只从「口头禅」和原话里挑，一字不改；chapters 3~10 条，按时间从早到晚，最后一条是最近的状态（没有时间线材料就留空）；concerns 以时间线最后一段为准；材料里没有的就留空数组，不要硬写。`;
}

/** 合并多段提炼结果：去掉重复，按出现次数排序。 */
function mergeList(target, items, max = 160) {
  for (const raw of asArray(items)) {
    const text = String(typeof raw === "string" ? raw : (raw?.content ?? "")).trim();
    if (!text || text.length > max) continue;
    const tokens = new Set(tokenize(text));
    const hit = target.find((x) => x.text === text || jaccard(x.tokens, tokens) >= 0.6);
    if (hit) hit.count++;
    else target.push({ text, tokens, count: 1, date: /^\d{4}-\d{2}-\d{2}$/.test(String(raw?.date)) ? raw.date : null });
  }
}

const top = (items, k) => [...items].sort((a, b) => b.count - a.count).slice(0, k).map((x) => (x.count > 1 ? `${x.text}（${x.count}）` : x.text));
const plainTop = (items, k) => [...items].sort((a, b) => b.count - a.count).slice(0, k).map((x) => x.text);
const str = (v, max = 300) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** 同时跑几路；gate.max 被调小（服务商限流）时，多出来的那几路先歇着。 */
async function pool(items, gate, fn) {
  if (typeof gate === "number") gate = { max: gate };
  let next = 0;
  const workers = Array.from({ length: Math.min(gate.max, items.length) }, async (_, w) => {
    while (next < items.length) {
      if (w >= gate.max) { await new Promise((r) => setTimeout(r, 300)); continue; }
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

/** 模型没给出整合结果时，直接用分段材料拼一个脑子。 */
function fallbackBrain(m, { relation, styleLines, periods }) {
  const split = (s, n) => {
    const parts = s.split(/\s*[｜|]\s*/);
    return Array.from({ length: n }, (_, i) => (i === n - 1 ? parts.slice(i).join("，") : (parts[i] ?? "")));
  };
  const kv = (s) => {
    const mm = /^([^：:]{1,20})[：:](.+)$/.exec(s);
    return mm ? { k: mm[1].trim(), v: mm[2].trim() } : { k: "", v: s };
  };
  return {
    basics: plainTop(m.basics, 12).map(kv),
    personality: plainTop(m.traits, 12).map((t) => { const [trait, evidence] = split(t, 2); return { trait, evidence }; }),
    values: plainTop(m.values, 8),
    opinions: plainTop(m.opinions, 10),
    likes: plainTop(m.likes, 12),
    dislikes: plainTop(m.dislikes, 10),
    habits: plainTop(m.habits, 8),
    people: plainTop(m.people, 15).map((t) => { const [name, rel, note] = split(t, 3); return { name, relation: rel, note }; }),
    life: m.life.slice(-20).map((e) => ({ when: e.date ?? "", event: e.text })),
    emotions: plainTop(m.emotions, 8).map(kv),
    speech: [...plainTop(m.style, 10), ...styleLines.slice(0, 4)],
    catchphrases: plainTop(m.catchphrases, 15),
    reactions: plainTop(m.reactions, 20).map(kv),
    relationship: {
      label: relation,
      view: plainTop(m.view, 1)[0] ?? "",
      taCallsUser: plainTop(m.taCalls, 1)[0] ?? "",
      userCallsTa: plainTop(m.userCalls, 1)[0] ?? "",
      dynamics: plainTop(m.relationship, 1)[0] ?? "",
      moments: m.events.slice(-12).map((e) => ({ when: e.date ?? "", event: e.text })),
      jokes: plainTop(m.jokes, 8),
      sensitive: plainTop(m.sensitive, 6),
    },
    topics: plainTop(m.topics, 15),
    chapters: chaptersFrom(periods),
    concerns: plainTop(m.concerns, 6),
    never: [],
  };
}
/** 时期小结 → 档案里的"一路走来"（太多就均匀挑，保留第一段和最后一段）。 */
function chaptersFrom(periods, max = 10) {
  const all = periods.filter((p) => p.summary || p.relationship);
  const idx = all.length <= max ? all.map((_, i) => i) : Array.from({ length: max }, (_, i) => Math.round((i * (all.length - 1)) / (max - 1)));
  return [...new Set(idx)].map((i) => ({ when: all[i].when, event: [all[i].summary, all[i].relationship].filter(Boolean).join(" ") }));
}

// ---------------- 核对原话 ----------------
const QUOTE = /「([^」]{1,80})」|“([^”]{1,80})”|"([^"]{1,80})"/g;
const normQ = (s) => String(s).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");

/** 返回一个判断函数：这句"原话"在 TA 的聊天记录里找不找得到（忽略标点、空格和表情；长句允许个别字不同）。 */
export function quoteChecker(taTexts) {
  const hay = normQ(taTexts.join("\n"));
  let grams = null;
  return (quote) => {
    const q = normQ(String(quote).replace(/（[^）]*）|\([^)]*\)/g, ""));
    if (q.length < 2) return true; // 只有表情或一个字，没法判断
    if (hay.includes(q)) return true;
    if (q.length < 6) return false;
    if (!grams) {
      grams = new Set();
      for (let i = 0; i + 3 <= hay.length; i++) grams.add(hay.slice(i, i + 3));
    }
    // 一个字不同最多影响 3 个三字组：允许差一个字，或者整体八成以上对得上
    let hit = 0, n = 0;
    for (let i = 0; i + 3 <= q.length; i++, n++) if (grams.has(q.slice(i, i + 3))) hit++;
    return hit >= n - 3 || hit / n >= 0.8;
  };
}

/** 逐句核对档案里引用的原话：聊天记录里找不到的去掉（只剩空壳的整条去掉）。 */
export function verifyQuotes(brain, taTexts) {
  const ok = quoteChecker(taTexts);
  let checked = 0, removed = 0;
  const clean = (text) => {
    const out = String(text ?? "").replace(QUOTE, (all, a, b, c) => {
      checked++;
      if (ok(a ?? b ?? c)) return all;
      removed++;
      return "";
    });
    return out.replace(/([，、；])\1+/g, "$1").replace(/[，、；：:—\s]+$/g, "").replace(/^[，、；：:\s]+/, "").replace(/\s{2,}/g, " ").trim();
  };
  const b = normalizeBrain(brain);
  b.reactions = b.reactions.map((x) => ({ ...x, v: clean(x.v) })).filter((x) => x.v.length >= 2);
  b.speech = b.speech.map(clean).filter((x) => x.length >= 2);
  b.emotions = b.emotions.map((x) => ({ ...x, v: clean(x.v) })).filter((x) => x.v);
  b.personality = b.personality.map((x) => ({ ...x, evidence: clean(x.evidence) }));
  b.opinions = b.opinions.map(clean).filter((x) => x.length >= 2);
  b.catchphrases = b.catchphrases.filter((p) => {
    const inner = [...p.matchAll(QUOTE)].map((mm) => mm[1] ?? mm[2] ?? mm[3]);
    const qs = inner.length ? inner : [p];
    checked += qs.length;
    const good = qs.every(ok);
    if (!good) removed += qs.length;
    return good;
  });
  return { brain: normalizeBrain(b), checked, removed };
}

// ---------------- 4. 整理长期记忆 ----------------
const KIND_TITLE = { fact: (t, m) => `关于${m}的事`, event: (t, m) => `${t}和${m}之间发生的事`, self: (t) => `${t}自己的经历` };
const KIND_VOICE = { fact: (t, m) => `用「对方」指代${m}`, event: (t, m) => `用「我」指代${t}、「对方」指代${m}`, self: (t) => `用「我」指代${t}` };

export function memoryPrompt({ kind, taName, meName, items, tz = "Asia/Shanghai" }) {
  const when = (x) => x.date || (x.ts ? localParts(x.ts, tz).date : "");
  return `下面是从「${meName}」和「${taName}」的聊天记录里摘出来的「${KIND_TITLE[kind](taName, meName)}」，按时间先后排列（括号里是在几段聊天里出现过、最后一次提到的日期）。请把它们整理成${taName}的长期记忆：

${items.map((x, i) => `${i + 1}. ${x.text}（${x.count} 次${when(x) ? `，${when(x)}` : ""}）`).join("\n")}

整理规则：
1. 说的是同一件事的，合并成一条，写得更完整具体；
2. 同一件事前后变了（换工作、搬家、分手又和好、改了主意……），合成一条带时间的说法，例如「对方以前在上海工作，2024 年 5 月起去了北京」，不要留下互相矛盾的两条；
3. 不要删掉任何一件事，琐碎的给低分就好；不要编造条目里没有的内容；
4. ${KIND_VOICE[kind](taName, meName)}，每条是一句独立完整的话。

只输出 JSON：
{"memories": [{"content": "一条记忆", "from": [用到的条目编号], "importance": 1到10, "valence": -1到1, "arousal": 0到1, "date": "YYYY-MM-DD 或 null"}]}
importance：10 = 人生大事或核心身份，7~9 = 重要的人和事、强烈的情绪，4~6 = 一般喜好和近况，1~3 = 琐事。valence：这件事的情绪色彩（-1 很难过 … 1 很开心）。arousal：情绪有多强烈（0 平淡 … 1 非常强烈）。`;
}

/** 把几乎一样的条目合并（次数相加，保留更长的说法和最近的时间）。 */
function dedupeCount(items) {
  const out = [];
  for (const it of items) {
    const tokens = it.tokens ?? new Set(tokenize(it.text));
    const hit = out.find((x) => x.text === it.text || jaccard(x.tokens, tokens) >= 0.6);
    if (hit) {
      hit.count += it.count ?? 1;
      if (it.text.length > hit.text.length) hit.text = it.text;
      if ((it.ts ?? 0) > (hit.ts ?? 0)) hit.ts = it.ts;
      hit.date = hit.date ?? it.date ?? null;
    } else out.push({ text: it.text, tokens, count: it.count ?? 1, ts: it.ts ?? null, date: it.date ?? null });
  }
  return out;
}

const fallbackImportance = (kind, count) => (kind === "fact" ? Math.min(8, 4 + count) : Math.min(8, 5 + Math.floor(count / 2)));

// ---------------- 主流程 ----------------
/**
 * 跑完整的提炼流程。返回
 *   { brain, card, taCallsUser, periods, userFacts, events, selfEvents, stats }
 *   userFacts / events / selfEvents：[{ text, ts, date, count, importance, valence, arousal }]
 * onProgress({ phase: "map"|"periods"|"profile"|"memory", status, done, total, message, eta（预计还要几秒）, parallel（同时读几段） })
 */
export async function distill({ llm, chunks, taName, meName, relation = "", notes = "", styleLines = [], span = "", taTexts = [], tz = "Asia/Shanghai", depthNote = "", concurrency = CONCURRENCY, onProgress = () => {}, log }) {
  // 每次调用模型都量一下用了多久，用来算"预计还要多久"；服务商说太快了（429），就少开几路
  const gate = { max: Math.max(1, concurrency) };
  const T = { cur: "", phaseStart: Date.now(), durs: { map: [], periods: [], profile: [], memory: [] }, periods: null, memory: null };
  const ask = async (kind, args) => {
    const t = Date.now();
    try {
      const res = await llm.chat({ ...args, stream: true });
      T.durs[kind].push(Date.now() - t);
      return res;
    } catch (err) {
      if (err.status === 429 && gate.max > 1) {
        gate.max = Math.max(1, Math.floor(gate.max / 2));
        log?.warn(`模型服务商限流了，改成同时读 ${gate.max} 段`);
      }
      throw err;
    }
  };
  /** 预计还要多少秒：这一步按实际速度算，后面几步按已经量到的单次耗时估。 */
  const etaFor = (name, done, total) => {
    const now = Date.now();
    if (name !== T.cur) { T.cur = name; T.phaseStart = now; }
    const avg = (k, d) => (T.durs[k].length ? T.durs[k].reduce((a, b) => a + b, 0) / T.durs[k].length : d);
    const mapAvg = avg("map", 40_000), perAvg = avg("periods", mapAvg * 0.35), redAvg = avg("profile", mapAvg * 1.8), memAvg = avg("memory", mapAvg * 0.9);
    const waves = (n, a) => (n / gate.max) * a;
    const plannedPeriods = T.periods ?? (chunks.length >= 2 ? Math.min(MAX_PERIODS, Math.ceil(chunks.length / 3)) : 0);
    const plannedMem = T.memory ?? Math.min(45, Math.max(1, Math.ceil((chunks.length * 15) / MEMORY_BATCH)));
    const el = now - T.phaseStart;
    const per = { map: mapAvg, periods: perAvg, memory: memAvg }[name] ?? mapAvg;
    let rest = name === "profile" ? Math.max(8000, redAvg - el) : done >= gate.max * 2 ? (el / done) * (total - done) : waves(total - done, per);
    if (name === "map") rest += waves(plannedPeriods, perAvg) + redAvg + waves(plannedMem, memAvg);
    if (name === "periods") rest += redAvg + waves(plannedMem, memAvg);
    if (name === "profile") rest += waves(plannedMem, memAvg);
    return Math.round(rest / 1000) + 5; // 最后写入记忆还要几秒
  };
  const phase = (name, status, extra = {}) => onProgress({ phase: name, status, ...extra, ...(status === "running" ? { eta: etaFor(name, extra.done ?? 0, extra.total ?? 0), parallel: gate.max } : {}) });

  // ---- 1. 逐段精读 ----
  const keys = ["basics", "traits", "values", "opinions", "likes", "dislikes", "habits", "people", "emotions", "style", "catchphrases", "reactions", "concerns", "view", "taCalls", "userCalls", "topics", "jokes", "sensitive", "relationship"];
  const m = Object.fromEntries(keys.map((k) => [k, []]));
  const raw = { fact: [], event: [], self: [] };
  const digests = [];
  let done = 0;
  let failed = 0;
  phase("map", "running", { done: 0, total: chunks.length });
  await pool(chunks, gate, async (chunk, i) => {
    let data = null;
    for (let attempt = 0; attempt < 2 && !data; attempt++) {
      try {
        const res = await ask("map", {
          system: [{ text: "你是一个细心的人物分析师，只根据聊天记录里的证据说话，只输出 JSON。" + SAME_LANG }],
          messages: [{ role: "user", content: mapPrompt({ chunk, taName, meName }) }],
          purpose: "distill-map",
          maxTokens: 6000,
        });
        data = extractJson(res.text);
        if (!data || typeof data !== "object" || Array.isArray(data)) data = null;
      } catch (err) {
        log?.warn(`精读第 ${(chunk.index ?? i) + 1} 段失败：${err.message}`);
        if (err.status === 401 || err.status === 403) throw err;
      }
    }
    if (data) {
      mergeList(m.basics, data.ta_basics);
      mergeList(m.traits, data.ta_traits);
      mergeList(m.values, data.ta_values);
      mergeList(m.opinions, data.ta_opinions);
      mergeList(m.likes, data.ta_likes);
      mergeList(m.dislikes, data.ta_dislikes);
      mergeList(m.habits, data.ta_habits);
      mergeList(m.people, data.ta_people);
      mergeList(m.emotions, data.ta_emotions);
      mergeList(m.style, data.ta_style);
      mergeList(m.catchphrases, data.ta_catchphrases, 40);
      mergeList(m.reactions, data.ta_reactions, 200);
      mergeList(m.concerns, data.ta_concerns);
      mergeList(m.view, data.ta_view_of_user ? [data.ta_view_of_user] : []);
      mergeList(m.taCalls, data.ta_calls_user);
      mergeList(m.userCalls, data.user_calls_ta);
      mergeList(m.topics, data.topics, 30);
      mergeList(m.jokes, data.inside_jokes);
      mergeList(m.sensitive, data.sensitive);
      mergeList(m.relationship, data.relationship ? [data.relationship] : []);
      const local = { fact: [], event: [], self: [] };
      mergeList(local.fact, data.user_facts);
      mergeList(local.event, data.events);
      mergeList(local.self, data.ta_life);
      for (const k of Object.keys(local)) for (const x of local[k]) raw[k].push({ text: x.text, tokens: x.tokens, count: 1, ts: chunk.to ?? null, date: x.date });
      const day = (ts) => (ts ? localParts(ts, tz).date : "");
      const label = chunk.from && chunk.to ? (day(chunk.from) === day(chunk.to) ? day(chunk.to) : `${day(chunk.from)} ~ ${day(chunk.to)}`) : `第 ${(chunk.index ?? i) + 1} 段`;
      const texts = (v) => asArray(v).map((x) => str(typeof x === "string" ? x : x?.content, 120)).filter(Boolean);
      digests.push({
        index: chunk.index ?? i, from: chunk.from ?? null, to: chunk.to ?? null, label,
        mood: str(data.ta_mood, 120), topics: texts(data.topics), life: texts(data.ta_life), events: texts(data.events),
        concerns: texts(data.ta_concerns), relationship: str(data.relationship, 120),
      });
    } else failed++;
    phase("map", "running", { done: ++done, total: chunks.length });
  });
  if (failed === chunks.length && chunks.length) throw new Error(tr("模型没有返回可用的结果，请检查模型设置后重试。"));
  const materialCount = keys.reduce((n, k) => n + m[k].length, 0) + raw.fact.length + raw.event.length + raw.self.length;
  phase("map", "done", { message: tr("读了 {chunks} 段聊天{depthNote}，提取出 {materialCount} 条材料{3}", { chunks: chunks.length, depthNote, materialCount, "3": failed ? tr("；{failed} 段没读成功", { failed }) : "" }) });

  // ---- 2. 按时间线归纳 ----
  // 段落变大以后，几段就可能跨好几个月：只要落在两个以上月份，就照样按时间线归纳
  const grouped = digests.length >= 2 ? groupPeriods(digests, { tz }) : [];
  const periods = grouped.length >= 2 || digests.length >= 4 ? grouped : [];
  T.periods = periods.length;
  const periodNotes = [];
  if (!periods.length) phase("periods", "done", { message: tr("聊天记录不长，不用分时期归纳") });
  else {
    let pd = 0;
    phase("periods", "running", { done: 0, total: periods.length });
    await pool(periods, gate, async (p, i) => {
      let data = null;
      try {
        const res = await ask("periods", {
          system: [{ text: "你在帮一个人整理回忆：具体、克制、不编造，只输出 JSON。" + SAME_LANG }],
          messages: [{ role: "user", content: periodPrompt({ taName, meName, period: p }) }],
          purpose: "distill-period",
          maxTokens: 1500,
        });
        data = extractJson(res.text);
      } catch (err) {
        log?.warn(`归纳「${p.when}」失败：${err.message}`);
      }
      periodNotes[i] = data && typeof data === "object" && !Array.isArray(data) && data.summary
        ? { when: p.when, summary: str(data.summary), relationship: str(data.relationship, 160), mood: str(data.mood, 30), highlights: asArray(data.highlights).map((x) => str(x, 120)).filter(Boolean).slice(0, 3) }
        : fallbackPeriod(p);
      phase("periods", "running", { done: ++pd, total: periods.length });
    });
    phase("periods", "done", { message: tr("按时间归成 {n} 个时期：{from} → {to}", { n: periods.length, from: periods[0].when, to: periods.at(-1).when }) });
  }

  // ---- 3. 整合人物档案 + 核对原话 ----
  phase("profile", "running");
  const datedTop = (items, k) => dedupeCount(items).sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0)).slice(-k).map((e) => (e.date ? `${e.date} ${e.text}` : e.text));
  const material = {
    timeline: periodNotes.map((p) => `${p.when}：${[p.summary, p.relationship && `关系：${p.relationship}`, p.mood && `心情：${p.mood}`, p.highlights.length && `要事：${p.highlights.join("；")}`].filter(Boolean).join("｜")}`),
    basics: top(m.basics, 24),
    traits: top(m.traits, 40),
    values: top(m.values, 16),
    opinions: top(m.opinions, 24),
    likes: top(m.likes, 24),
    dislikes: top(m.dislikes, 16),
    habits: top(m.habits, 16),
    people: top(m.people, 30),
    life: datedTop(raw.self, 80),
    emotions: top(m.emotions, 24),
    style: top(m.style, 30),
    catchphrases: top(m.catchphrases, 30),
    reactions: top(m.reactions, 60),
    concerns: top(m.concerns, 12),
    view: top(m.view, 6),
    taCalls: top(m.taCalls, 6),
    userCalls: top(m.userCalls, 6),
    relationship: top(m.relationship, 8),
    events: datedTop(raw.event, 60),
    topics: top(m.topics, 24),
    jokes: top(m.jokes, 14),
    sensitive: top(m.sensitive, 10),
  };
  // 兜底拼档案时用的经历/事件（按时间）
  m.life = dedupeCount(raw.self).sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  m.events = dedupeCount(raw.event).sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));

  let brain = null;
  try {
    const res = await ask("profile", {
      system: [{ text: "你是一个擅长理解人的传记作者：具体、克制、不编造，只输出 JSON。" + SAME_LANG }],
      messages: [{ role: "user", content: reducePrompt({ taName, meName, relation, notes, material, styleLines, span }) }],
      purpose: "distill-reduce",
      maxTokens: 8000,
    });
    const data = extractJson(res.text);
    if (data && typeof data === "object" && !Array.isArray(data)) brain = normalizeBrain(data);
  } catch (err) {
    log?.warn(`整合人格档案失败：${err.message}`);
  }
  if (!brain || isEmptyBrain(brain)) brain = normalizeBrain(fallbackBrain(m, { relation, styleLines, periods: periodNotes }));
  if (!brain.chapters.length && periodNotes.length) brain.chapters = chaptersFrom(periodNotes);
  if (!brain.catchphrases.length && m.catchphrases.length) brain.catchphrases = plainTop(m.catchphrases, 15);
  if (relation && !brain.relationship.label) brain.relationship.label = relation;
  const check = taTexts.length ? verifyQuotes(brain, taTexts) : { brain, checked: 0, removed: 0 };
  brain = check.brain;
  const taCallsUser = brain.relationship.taCallsUser || plainTop(m.taCalls, 1)[0] || "";
  brain.relationship.taCallsUser = taCallsUser;
  phase("profile", "done", {
    message: tr("{traits} 条性格、{reactions} 种回法、{phrases} 个口头禅、{people} 个身边的人；核对了 {checked} 句原话{5}", { traits: brain.personality.length, reactions: brain.reactions.length, phrases: brain.catchphrases.length, people: brain.people.length, checked: check.checked, "5": check.removed ? tr("，去掉 {removed} 句聊天记录里找不到的", { removed: check.removed }) : check.checked ? tr("，都对得上") : "" }),
  });

  // ---- 4. 整理长期记忆 ----
  const CAP = 600;
  const batches = [];
  const pools = {};
  for (const kind of ["fact", "event", "self"]) {
    const list = dedupeCount(raw[kind]);
    // 太多时留下提到次数多的和最近的
    const kept = list.length > CAP ? [...list].sort((a, b) => b.count - a.count || (b.ts ?? 0) - (a.ts ?? 0)).slice(0, CAP) : list;
    pools[kind] = kept.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
    for (let i = 0; i < pools[kind].length; i += MEMORY_BATCH) batches.push({ kind, items: pools[kind].slice(i, i + MEMORY_BATCH) });
  }
  const out = { fact: [], event: [], self: [] };
  let bd = 0;
  let organized = 0;
  T.memory = batches.length;
  phase("memory", "running", { done: 0, total: batches.length });
  await pool(batches, gate, async ({ kind, items }) => {
    let mems = null;
    try {
      const res = await ask("memory", {
        system: [{ text: "你在帮一个人整理长期记忆：合并重复、理清前后变化、不丢事、不编造，只输出 JSON。" + SAME_LANG }],
        messages: [{ role: "user", content: memoryPrompt({ kind, taName, meName, items, tz }) }],
        purpose: "distill-memory",
        maxTokens: 6000,
      });
      const data = extractJson(res.text);
      mems = asArray(Array.isArray(data) ? data : data?.memories).filter((x) => x && typeof x === "object" && str(x.content));
      if (!mems.length) mems = null;
    } catch (err) {
      log?.warn(`整理记忆失败：${err.message}`);
    }
    const used = new Set();
    for (const x of mems ?? []) {
      const src = asArray(x.from).map((n) => items[Number(n) - 1]).filter(Boolean);
      for (const s of src) used.add(s);
      const num = (v, lo, hi) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : undefined);
      out[kind].push({
        text: str(x.content, 200),
        ts: src.length ? Math.max(...src.map((s) => s.ts ?? 0)) || null : items.at(-1)?.ts ?? null,
        date: /^\d{4}-\d{2}-\d{2}$/.test(String(x.date)) ? x.date : (src.find((s) => s.date)?.date ?? null),
        count: Math.max(1, src.reduce((n, s) => n + s.count, 0)),
        importance: num(x.importance, 1, 10),
        valence: num(x.valence, -1, 1),
        arousal: num(x.arousal, 0, 1),
      });
    }
    if (mems) organized += items.length;
    // 模型漏掉的条目原样补上：宁可多记，不能丢
    for (const s of items) if (!used.has(s) && !(mems && mems.some((x) => asArray(x.from).length === 0 && jaccard(new Set(tokenize(str(x.content))), s.tokens) >= 0.5))) {
      out[kind].push({ text: s.text, ts: s.ts, date: s.date, count: s.count, importance: fallbackImportance(kind, s.count) });
    }
    phase("memory", "running", { done: ++bd, total: batches.length });
  });
  const byTime = (a, b) => (a.ts ?? 0) - (b.ts ?? 0);
  return {
    brain,
    card: renderCard(brain, { name: taName, meName, notes }),
    taCallsUser,
    periods: periodNotes,
    userFacts: out.fact.sort(byTime),
    events: out.event.sort(byTime),
    selfEvents: out.self.sort(byTime),
    stats: { chunks: chunks.length, failed, periods: periods.length, quotesChecked: check.checked, quotesRemoved: check.removed, memoryCandidates: batches.reduce((n, b) => n + b.items.length, 0), memoryOrganized: organized },
  };
}
