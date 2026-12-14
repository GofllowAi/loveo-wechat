// 说话风格统计：从 TA 的真实消息里算出可量化的习惯。
// 这些数字有两个用处：写进提示词让模型照着说；以及直接驱动回复的长短、条数、标点和回复速度。
import { isPlaceholder } from "./parse.js";
import { STOP_CHARS, wordCount } from "../util/text.js";
import { localParts } from "../util/time.js";
import { fill } from "../i18n/index.js";
import { detectLang } from "../util/misc.js";
import { stickerHabit, stickerStats } from "../stickers.js";

// 这些"人话"既写进提示词（用中文原文），也显示在设置台上（传进 tr 按界面语言翻译）
const zh = (s, v) => fill(s, v);

const MIN = 60_000;
const HOUR = 60 * MIN;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;
const HAS_EMOJI = /\p{Extended_Pictographic}/u;
const WX_EMOJI_RE = /\[([一-龥A-Za-z]{1,6})\]/g;
const NOT_WX_EMOJI = new Set(["图片", "表情", "动画表情", "语音", "视频", "文件", "位置", "链接", "名片", "转账", "红包", "通话", "消息", "音乐", "小程序", "聊天记录"]);
const PARTICLES = ["呀", "啊", "呢", "嘛", "哦", "啦", "吧", "噢", "哇", "诶", "欸", "呗", "咯", "滴", "哒", "捏", "嗷", "喔", "哈"];
const LAUGHS = [
  ["哈哈", /哈{2,}/],
  ["嘿嘿", /嘿{2,}/],
  ["嘻嘻", /嘻{2,}/],
  ["hhh", /h{3,}/i],
  ["233", /2333*/],
  ["笑死", /笑死/],
  ["hahaha", /(ha){2,}/i],
  ["lol", /\blo+l\b/i],
  ["lmao", /\blmf?a+o+\b/i],
];
// 统计口径有变化就加一：旧角色打开时会用已导入的聊天记录重算一次（见 app.js）
export const STYLE_VERSION = 4;
// 英文等拉丁字母聊天里常见的网络缩写
const SLANG = new Set("lol lmao lmfao rofl omg idk idc rn ngl tbh imo imho btw u ur r ya yea ye ok k kk pls plz thx ty bc cuz bcuz gonna wanna gotta smh fr tho bruh nvm jk ily irl asap fyi".split(" "));
const LATIN_ONLY = (t) => /[A-Za-z]{2,}/.test(t) && !/[㐀-鿿぀-ヿ가-힯]/.test(t);
// 全大写强调：三个字母以上，或者 NO / OH 这种；不算 I、OK、TV 这类本来就大写的
const CAPS_RE = /\b(?:[A-Z]{3,}|NO|OH|SO|MY)\b/;
const STRETCH_RE = /\b\w*([a-zA-Z])\1{2,}\w*\b/;

/**
 * 拉丁字母（英文等）消息的书写习惯：句首大不大写、全小写、句号、网络缩写、全大写强调、拉长字母、每条几个词。
 * 这类消息太少（< 20 条）时返回 null，免得几条消息就定下规矩。
 */
export function latinHabits(texts) {
  const list = texts.filter(LATIN_ONLY).map((t) => t.trim());
  const n = list.length;
  if (n < 20) return null;
  const rate = (pred) => round(list.filter(pred).length / n, 3);
  const slang = new Map();
  const caps = new Map();
  const stretch = new Map();
  for (const t of list) {
    for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) if (SLANG.has(w)) slang.set(w, (slang.get(w) ?? 0) + 1);
    for (const w of t.match(/\b[A-Z]{2,}\b/g) ?? []) if (CAPS_RE.test(w)) caps.set(w, (caps.get(w) ?? 0) + 1);
    const s = STRETCH_RE.exec(t)?.[0];
    if (s) stretch.set(s.toLowerCase(), (stretch.get(s.toLowerCase()) ?? 0) + 1);
  }
  const words = list.map(wordCount).sort((a, b) => a - b);
  return {
    n,
    period: rate((t) => /(^|[^.])\.$/.test(t)), // 以一个英文句号结尾（不算省略号）
    lowerStart: rate((t) => /^[^A-Za-z]*[a-z]/.test(t)),
    allLower: rate((t) => !/[A-Z]/.test(t)),
    caps: rate((t) => CAPS_RE.test(t)),
    stretch: rate((t) => STRETCH_RE.test(t)),
    words: { p25: round(quantile(words, 0.25)), p50: round(quantile(words, 0.5)), p75: round(quantile(words, 0.75)), p90: round(quantile(words, 0.9)) },
    slang: topCounts(slang, 6, Math.max(2, Math.round(n * 0.01))),
    capsWords: topCounts(caps, 3, 1),
    stretchWords: topCounts(stretch, 3, 1),
  };
}

/** 主要用拉丁字母聊（一半以上的消息只有字母没有汉字假名）。 */
export const latinMain = (style) => !!style?.latin && style.latin.n >= (style.counts?.taText ?? Infinity) * 0.5;

/**
 * TA 主动开口时一次发几条、每条多长（中文按字，主要说英文的按词）。
 * 按 TA 以前隔了一阵主动找对方的那些记录算；这种记录不到 5 次就用 TA 平时的统计。都没有（预设角色）返回 null。
 * 返回 { lo, hi, len, unit }：一次 lo～hi 条，每条 len 个字/词左右。
 */
export function openerShape(openers = [], style = null) {
  const latin = latinMain(style);
  const unit = latin ? "词" : "字";
  const size = latin ? wordCount : charLen;
  const mid = (xs, q) => {
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  };
  const replies = openers.map((o) => String(o.reply ?? "").split("\n").map((l) => l.trim()).filter(Boolean)).filter((ls) => ls.length);
  if (replies.length >= 5) {
    const counts = replies.map((ls) => ls.length);
    const lo = Math.max(1, mid(counts, 0.5));
    return { lo, hi: Math.max(lo, mid(counts, 0.75)), len: Math.max(1, mid(replies.flat().map(size), 0.5)), unit };
  }
  return habitShape(style);
}

/** TA 平时（不分主动还是回话）一次发几条、每条多长，口径同 openerShape。没有统计（预设角色）返回 null。 */
export function habitShape(style) {
  if (!style?.turn?.p50) return null;
  const latin = latinMain(style);
  const lo = Math.max(1, Math.round(style.turn.p50));
  const len = latin ? style.latin.words?.p50 : style.len?.p50;
  if (!len) return null;
  return { lo, hi: Math.max(lo, Math.round(style.turn.p90 ?? lo)), len, unit: latin ? "词" : "字" };
}
// 太常见、单独看说明不了风格的二字组
const COMMON_BIGRAMS = new Set(
  "我们 你们 他们 什么 怎么 这个 那个 一个 没有 不是 就是 还是 可以 知道 时候 现在 今天 明天 自己 然后 因为 所以 但是 如果 已经 觉得 感觉 一下 一点 有点 真的 这么 那么 一起 还有 我的 你的 是不 不要 要不 的话 了吗 了吧 我也 你也 也是 都是".split(" "),
);

export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const round = (x, d = 0) => (x === null || x === undefined ? null : Math.round(x * 10 ** d) / 10 ** d);
const charLen = (s) => [...s].length;

const qs = (arr) => (arr.length ? { n: arr.length, p25: round(quantile(arr, 0.25)), p50: round(quantile(arr, 0.5)), p75: round(quantile(arr, 0.75)), p90: round(quantile(arr, 0.9)) } : null);
export const BANDS = [
  ["night", "深夜", 0, 6],
  ["morning", "上午", 6, 12],
  ["afternoon", "下午", 12, 18],
  ["evening", "晚上", 18, 24],
];
export const HOT_GAP = 10 * MIN; // 对方的消息离上一轮不到 10 分钟，算"聊得正热"

/**
 * 回复速度，全部从聊天记录里真实的时间算出来：
 *   avg / p25~p90：对方说完到 TA 开口，整体的平均数和分位数（秒）；
 *   hot：聊得正热时（对方这条离上一轮不到 10 分钟）TA 多久回；
 *   cold：隔了一阵对方才发来时（TA 多半没盯着手机）TA 多久回；
 *   bands：深夜 / 上午 / 下午 / 晚上，各时段比整体慢或快多少（倍数）；
 *   cps：TA 连发几条时的打字速度（字/秒）。
 */
export function analyzeTiming(turns, tz) {
  const all = [], hot = [], cold = [];
  const byBand = Object.fromEntries(BANDS.map(([k]) => [k, []]));
  for (let i = 1; i < turns.length; i++) {
    const t = turns[i], prev = turns[i - 1];
    if (t.who !== "ta" || prev.who === "ta" || !t.start || !prev.end) continue;
    const dt = (t.start - prev.end) / 1000;
    if (dt < 0 || dt > 2 * 3600) continue;
    all.push(dt);
    const before = turns[i - 2];
    (before?.end && prev.start && prev.start - before.end < HOT_GAP ? hot : cold).push(dt);
    const hh = localParts(prev.end, tz).hh;
    const band = BANDS.find(([, , a, b]) => hh >= a && hh < b)[0];
    byBand[band].push(dt);
  }
  if (all.length < 5) return null;
  const sorted = (a) => a.sort((x, y) => x - y);
  sorted(all);
  const median = quantile(all, 0.5) || 1;
  const bands = {};
  for (const [k] of BANDS) {
    const arr = sorted(byBand[k]);
    if (arr.length >= 6) bands[k] = round(Math.min(6, Math.max(0.25, quantile(arr, 0.5) / median)), 2);
  }
  // 打字速度：TA 连发时，后一条的字数 ÷ 和前一条的间隔
  const speeds = [];
  for (const t of turns) {
    if (t.who !== "ta") continue;
    for (let i = 1; i < t.msgs.length; i++) {
      const a = t.msgs[i - 1], b = t.msgs[i];
      if (!a.ts || !b.ts || isPlaceholder(b.text)) continue;
      const gap = (b.ts - a.ts) / 1000;
      const len = charLen(b.text);
      if (gap >= 1 && gap <= 90 && len >= 2) speeds.push(len / gap);
    }
  }
  sorted(speeds);
  return {
    ...qs(all),
    avg: round(all.reduce((x, y) => x + y, 0) / all.length),
    hot: hot.length >= 5 ? qs(sorted(hot)) : null,
    cold: cold.length >= 5 ? qs(sorted(cold)) : null,
    bands,
    cps: speeds.length >= 5 ? round(Math.min(12, Math.max(0.8, quantile(speeds, 0.5))), 1) : null,
  };
}

/** 秒数 → 人话。 */
export function secondsLabel(sec, t = zh) {
  if (sec === null || sec === undefined) return "";
  if (sec < 60) return t("{n} 秒", { n: Math.max(1, Math.round(sec)) });
  if (sec < 3600) return t("{n} 分钟", { n: Math.round(sec / 60) });
  return t("{n} 小时", { n: Math.round((sec / 3600) * 10) / 10 });
}

/** 回复速度翻译成几句人话，设置台和整合结果里展示。 */
export function timingLines(timing, t = zh) {
  if (!timing) return [];
  const s = (x) => secondsLabel(x, t);
  const lines = [t("平均 {avg}回一次，一半的时候在 {p50}以内", { avg: s(timing.avg), p50: s(timing.p50) })];
  if (timing.hot && timing.cold) lines.push(t("聊得正热时一般 {hot}就回；隔了一阵再聊，一般 {cold}才回", { hot: s(timing.hot.p50), cold: s(timing.cold.p50) }));
  const slow = BANDS.filter(([k]) => (timing.bands?.[k] ?? 1) >= 1.5).map(([, label]) => t(label));
  const fast = BANDS.filter(([k]) => (timing.bands?.[k] ?? 1) <= 0.67).map(([, label]) => t(label));
  if (slow.length) lines.push(t("{bands}回得慢一些", { bands: slow.join(t("、")) }));
  if (fast.length) lines.push(t("{bands}回得快一些", { bands: fast.join(t("、")) }));
  if (timing.cps) lines.push(t("连着发的时候，大约每秒打 {cps} 个字", { cps: timing.cps }));
  return lines;
}

function turnsOf(msgs) {
  const turns = [];
  for (const m of msgs) {
    const last = turns.at(-1);
    const sameSpeaker = last && last.who === m.who && last.sender === m.sender;
    const close = !last || !m.ts || !last.end || m.ts - last.end <= 5 * MIN;
    if (sameSpeaker && close) {
      last.msgs.push(m);
      last.end = m.ts ?? last.end;
    } else turns.push({ who: m.who, sender: m.sender, msgs: [m], start: m.ts, end: m.ts });
  }
  return turns;
}

function topCounts(map, k, min = 1) {
  return [...map.entries()]
    .filter(([, c]) => c >= min)
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map(([text, count]) => ({ text, count }));
}

// 英文里太常见、单独看说明不了风格的词（口头禅不算它们；两个词连用时只要有一个不在这里就算）
const EN_STOP = new Set(
  "a an the and or but if so to of in on at for with from by about as is am are was were be been being do does did doing have has had having i me my mine you your yours he him his she her hers it its we us our they them their this that these those there here what which who whom whose when where why how all any some no not just very too also only then than now up down out over into again more most other such own same can will would should could may might must shall get got go going went come came make made know think see say said tell told want need like one two time day today tonight tomorrow yesterday really well yeah yes ok im it's i'm don't dont can't cant that's thats you're youre".split(" "),
);

function grams(text) {
  const out = new Set();
  const clean = text.replace(WX_EMOJI_RE, " ").toLowerCase();
  for (const run of clean.match(/[一-鿿]+/g) ?? []) {
    for (let n = 2; n <= 4; n++) for (let i = 0; i + n <= run.length; i++) out.add(run.slice(i, i + n));
  }
  // 英文：单个词（去掉常用词）和相邻两个词（比如 poor you、for real）
  const words = clean.match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.length >= 2 && (!EN_STOP.has(w) || SLANG.has(w))) out.add(w);
    const next = words[i + 1];
    if (next && !(EN_STOP.has(w) && EN_STOP.has(next))) out.add(`${w} ${next}`);
  }
  return out;
}

// 消息开头的语气词：英文的 uhh、erm、ok、lol…，中文的 嗯、哦、诶、哈哈…（拉长的、叠字的算同一个）
const START_WORDS = new Set("uh uhh um umm erm er hmm hm hrrm eh ah oh ooh aw aww yo hey hi ok okay k kk lol lmao haha hahaha hehe so well wow omg ya yah yea yeah yep yup nah nope ugh oops whoa".split(" "));
const START_LEAD = /^\s*(嗯+|哦+|噢+|喔+|诶+|欸+|呃+|额+|啊+|哈{2,}|嘿{2,}|呵{2,}|唉+|哎呀|哎+|好吧|好的|好嘞|行吧|[A-Za-z]+)(?=$|[\s，,.。!！?？~～…:：;；]|[^A-Za-z])[\s，,.。!！?？~～…:：;；]*/;
const squeeze = (w) => w.toLowerCase().replace(/([a-z])\1{2,}/g, "$1$1");

/**
 * 拆出一条消息开头的语气词：{ word: 统一后的写法（小写、拉长的压成两个字母、叠字压短），rest: 去掉它和后面标点之后剩下的 }。
 * 不是语气词开头时 word 为 ""。
 */
export function splitStart(text) {
  const s = String(text);
  const m = START_LEAD.exec(s);
  if (!m) return { word: "", rest: s };
  const lead = m[1];
  let word = "";
  if (/^[A-Za-z]/.test(lead)) {
    if (!/^[A-Za-z]+(?=$|[\s,.!?~:;…，。！？～：；])/.test(s.trimStart())) return { word: "", rest: s }; // 英文词后面紧跟着别的字母、数字、撇号（I'd）不算
    const k = squeeze(lead);
    word = START_WORDS.has(k) ? k : START_WORDS.has(k.replace(/(.)\1$/, "$1")) ? k.replace(/(.)\1$/, "$1") : "";
  } else word = /^(哈|嘿|呵)/.test(lead) ? lead.slice(0, 2) : /^(好|行|哎呀)/.test(lead) ? lead : lead[0];
  return word ? { word, rest: s.slice(m[0].length) } : { word: "", rest: s };
}
export const startWord = (text) => splitStart(text).word;

/** TA 的消息有多少是以各个语气词开头的：[{ text, rate }]，按比例从高到低。 */
function startWords(taTexts) {
  const counts = new Map();
  for (const t of taTexts) {
    const w = startWord(t);
    if (w) counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts]
    .map(([text, c]) => ({ text, rate: round(c / (taTexts.length || 1), 3) }))
    .filter((x) => x.rate >= 0.005)
    .sort((a, b) => b.rate - a.rate)
    .slice(0, 12);
}

function catchphrases(taTexts, meTexts) {
  const ta = new Map();
  const me = new Map();
  for (const t of taTexts) for (const g of grams(t)) ta.set(g, (ta.get(g) ?? 0) + 1);
  for (const t of meTexts) for (const g of grams(t)) me.set(g, (me.get(g) ?? 0) + 1);
  const nTa = taTexts.length || 1;
  const nMe = meTexts.length || 1;
  const minCount = Math.max(3, Math.round(nTa * 0.004));
  const scored = [];
  for (const [g, c] of ta) {
    if (c < minCount) continue;
    if (/^(.)\1+$/.test(g) || /^[哈嘿嘻h]+$/.test(g) || /^(ha)+h?$|^lo+l$|^lmf?a+o+$/.test(g)) continue; // 笑声单独统计
    if (SLANG.has(g)) continue; // 网络缩写单独统计
    if (g.length === 2 && (COMMON_BIGRAMS.has(g) || (STOP_CHARS.has(g[0]) && STOP_CHARS.has(g[1])))) continue;
    const other = me.get(g) ?? 0;
    const lo = Math.log((c + 0.5) / (nTa - c + 0.5)) - Math.log((other + 0.5) / (nMe - other + 0.5));
    if (meTexts.length && lo < 0.7) continue; // 对方也一样常用的，不算 TA 的口头禅
    scored.push({ text: g, count: c, score: lo * Math.sqrt(c) });
  }
  scored.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const s of scored) {
    // 被更长、次数相近的短语包含的，只留长的
    if (picked.some((p) => p.text.includes(s.text) && p.count >= s.count * 0.7)) continue;
    const longerIdx = picked.findIndex((p) => s.text.includes(p.text) && s.count >= p.count * 0.7);
    if (longerIdx >= 0) picked.splice(longerIdx, 1);
    picked.push(s);
    if (picked.length >= 15) break;
  }
  return picked.map(({ text, count }) => ({ text, count }));
}

/** messages 需要带 who（见 assignRoles），按时间排好序。 */
export function analyzeStyle(messages, { tz = "Asia/Shanghai" } = {}) {
  const ta = messages.filter((m) => m.who === "ta");
  const me = messages.filter((m) => m.who === "me");
  const taText = ta.filter((m) => m.type === "text" && !isPlaceholder(m.text)).map((m) => m.text.trim()).filter(Boolean);
  const meText = me.filter((m) => m.type === "text" && !isPlaceholder(m.text)).map((m) => m.text.trim()).filter(Boolean);
  const n = taText.length;
  const rate = (pred) => (n ? round(taText.filter(pred).length / n, 3) : 0);

  const lens = taText.map(charLen).sort((a, b) => a - b);
  const turns = turnsOf(messages);
  const taTurns = turns.filter((t) => t.who === "ta");
  const perTurn = taTurns.map((t) => t.msgs.length).sort((a, b) => a - b);

  // 句尾习惯
  const endings = { 句号: 0, 感叹号: 0, 问号: 0, 波浪号: 0, 省略号: 0, 表情: 0, 无标点: 0 };
  for (const t of taText) {
    const s = t.replace(/\s+$/, "");
    if (/。$/.test(s)) endings.句号++;
    else if (/[!！]$/.test(s)) endings.感叹号++;
    else if (/[?？]$/.test(s)) endings.问号++;
    else if (/[~～]$/.test(s)) endings.波浪号++;
    else if (/(…|\.\.\.|。。)$/.test(s)) endings.省略号++;
    else if (/(\p{Extended_Pictographic}|\])$/u.test(s)) endings.表情++;
    else endings.无标点++;
  }
  for (const k of Object.keys(endings)) endings[k] = n ? round(endings[k] / n, 3) : 0;

  const emojiCount = new Map();
  const wxCount = new Map();
  for (const t of taText) {
    for (const e of t.match(EMOJI_RE) ?? []) emojiCount.set(e, (emojiCount.get(e) ?? 0) + 1);
    for (const m of t.matchAll(WX_EMOJI_RE)) if (!NOT_WX_EMOJI.has(m[1])) wxCount.set(`[${m[1]}]`, (wxCount.get(`[${m[1]}]`) ?? 0) + 1);
  }

  // 笑法
  const laughHits = LAUGHS.map(([label, re]) => ({ label, count: taText.filter((t) => re.test(t)).length })).sort((a, b) => b.count - a.count);
  const haRuns = taText.map((t) => Math.max(0, ...(t.match(/哈+/g) ?? []).map((r) => r.length))).filter((x) => x >= 2).sort((a, b) => a - b);

  // 语气词（看句尾）
  const particles = PARTICLES.map((p) => ({
    text: p,
    rate: rate((t) => new RegExp(`${p}[\\s!！?？~～。…\\p{Extended_Pictographic}\\]]*$`, "u").test(t)),
  }))
    .filter((p) => p.rate >= 0.03 && p.text !== "哈")
    .sort((a, b) => b.rate - a.rate)
    .slice(0, 6);

  // 高频短回复
  const shortCount = new Map();
  for (const t of taText) if (charLen(t) <= 6) shortCount.set(t, (shortCount.get(t) ?? 0) + 1);
  const shortReplies = topCounts(shortCount, 10, Math.max(2, Math.round(n * 0.003)));

  const latinCount = new Map();
  for (const t of taText) for (const w of t.toLowerCase().match(/[a-z]{2,}/g) ?? []) latinCount.set(w, (latinCount.get(w) ?? 0) + 1);

  // 回复速度：对方说完到 TA 开口；以及 TA 连发时条与条的间隔
  const latencies = [];
  const gaps = [];
  for (let i = 1; i < turns.length; i++) {
    const t = turns[i];
    const prev = turns[i - 1];
    if (t.who === "ta" && prev.who !== "ta" && t.start && prev.end) {
      const dt = t.start - prev.end;
      if (dt >= 0 && dt <= 2 * HOUR) latencies.push(dt / 1000);
    }
  }
  for (const t of taTurns) for (let i = 1; i < t.msgs.length; i++) if (t.msgs[i].ts && t.msgs[i - 1].ts) gaps.push((t.msgs[i].ts - t.msgs[i - 1].ts) / 1000);
  latencies.sort((a, b) => a - b);
  gaps.sort((a, b) => a - b);

  // 作息：TA 发消息的小时分布，找最安静的连续 7 小时当睡觉时间
  const hours = new Array(24).fill(0);
  const stamped = ta.filter((m) => m.ts);
  for (const m of stamped) hours[localParts(m.ts, tz).hh]++;
  let wake = null;
  let sleep = null;
  if (stamped.length >= 30) {
    let best = Infinity;
    let start = 0;
    for (let h = 0; h < 24; h++) {
      let sum = 0;
      for (let k = 0; k < 7; k++) sum += hours[(h + k) % 24];
      if (sum < best) {
        best = sum;
        start = h;
      }
    }
    sleep = `${String(start).padStart(2, "0")}:00`;
    wake = `${String((start + 7) % 24).padStart(2, "0")}:00`;
  }
  const total = stamped.length || 1;
  const peakHours = hours
    .map((c, h) => ({ h, c }))
    .sort((a, b) => b.c - a.c)
    .slice(0, 3)
    .filter((x) => x.c > 0)
    .map((x) => x.h);

  // 谁先开口：间隔 3 小时以上算一段新的聊天
  let sessions = 0;
  let taStarts = 0;
  let prevTs = null;
  for (const m of messages) {
    if (m.who === "other" || !m.ts) continue;
    if (prevTs === null || m.ts - prevTs > 3 * HOUR) {
      sessions++;
      if (m.who === "ta") taStarts++;
    }
    prevTs = m.ts;
  }

  const allTs = messages.filter((m) => m.ts).map((m) => m.ts);
  return {
    v: STYLE_VERSION,
    lang: detectLang([...taText, ...meText]), // 聊天用的语言：之后让模型写人格、记忆、日记时点名用它
    counts: { ta: ta.length, me: me.length, other: messages.length - ta.length - me.length, taText: n },
    span: allTs.length ? { from: Math.min(...allTs), to: Math.max(...allTs) } : null,
    len: { p25: round(quantile(lens, 0.25)), p50: round(quantile(lens, 0.5)), p75: round(quantile(lens, 0.75)), p90: round(quantile(lens, 0.9)) },
    turn: { p50: round(quantile(perTurn, 0.5)), p90: round(quantile(perTurn, 0.9)), mean: round(perTurn.reduce((a, b) => a + b, 0) / (perTurn.length || 1), 2) },
    rates: {
      period: rate((t) => /。/.test(t)),
      comma: rate((t) => /[，,]/.test(t)),
      space: rate((t) => /[一-鿿] +[一-鿿]/.test(t)),
      exclaim: rate((t) => /[!！]/.test(t)),
      question: rate((t) => /[?？]/.test(t)),
      tilde: rate((t) => /[~～]/.test(t)),
      ellipsis: rate((t) => /…|\.\.\.|。。/.test(t)),
      emoji: rate((t) => HAS_EMOJI.test(t)),
      wxEmoji: rate((t) => [...t.matchAll(WX_EMOJI_RE)].some((m) => !NOT_WX_EMOJI.has(m[1]))),
      latin: rate((t) => /[a-zA-Z]{2,}/.test(t)),
      sticker: ta.length ? round(ta.filter((m) => m.type === "sticker").length / ta.length, 3) : 0,
      image: ta.length ? round(ta.filter((m) => m.type === "image").length / ta.length, 3) : 0,
    },
    endings,
    latin: latinHabits(taText), // 英文等拉丁字母消息的书写习惯（太少时为 null）
    topEmoji: topCounts(emojiCount, 8, 2),
    topWxEmoji: topCounts(wxCount, 8, 2),
    laugh: laughHits[0]?.count ? { form: laughHits[0].label, rate: n ? round(laughHits[0].count / n, 3) : 0, haLen: round(quantile(haRuns, 0.5)) } : null,
    particles,
    shortReplies,
    catchphrases: catchphrases(taText, meText),
    starts: startWords(taText), // 消息开头的语气词各占多少（生成后按这个比例去掉多出来的，见 humanize.js 的 thinStarts）
    latinWords: topCounts(latinCount, 6, 3),
    latency: latencies.length >= 5 ? { n: latencies.length, p25: round(quantile(latencies, 0.25)), p50: round(quantile(latencies, 0.5)), p75: round(quantile(latencies, 0.75)), p90: round(quantile(latencies, 0.9)) } : null,
    timing: analyzeTiming(turns, tz),
    burstGap: gaps.length >= 5 ? { p50: round(quantile(gaps, 0.5)), p90: round(quantile(gaps, 0.9)) } : null,
    hours: hours.map((c) => round(c / total, 3)),
    wake,
    sleep,
    peakHours,
    initiateRate: sessions ? round(taStarts / sessions, 2) : null,
    stickers: stickerStats(turns), // TA 多常发表情包、单独发还是跟着话发（见 stickers.js）
  };
}

/**
 * 把统计翻译成人话：写进提示词，也显示在设置台上。
 * freq：口头禅后面标上大约每几条说一次（给模型看的；界面上的习惯总结不标）。
 * typingOnly：TA 现在发不了表情包（还没放图），告诉模型拿微信表情或 emoji 代替。
 */
export function styleGuide(style, name = "你", t = zh, { freq = false, typingOnly = false } = {}) {
  if (!style || !style.counts?.taText) return [];
  const r = style.rates;
  const lines = [];
  const { p50, p90 } = style.len;
  const q = (x) => t("「{0}」", [x]);
  // 主要用英文等拉丁字母聊天：长短按词说，句号看英文句号（中文句号的统计对它没意义）
  const lat = latinMain(style) ? style.latin : null;
  if (lat?.words?.p50) lines.push(t("每条消息一般 {p50} 个词左右，很少超过 {max} 个词", { p50: lat.words.p50, max: Math.max(lat.words.p90, lat.words.p50 + 2) }));
  else lines.push(t("每条消息一般 {p50} 个字左右，很少超过 {max} 个字", { p50, max: Math.max(p90, p50 + 2) }));
  if ((style.turn.p50 ?? 1) >= 2 || (style.turn.p90 ?? 1) >= 3) lines.push(t("习惯把话拆成几条连着发：一次通常 {p50} 条，多的时候 {p90} 条", { p50: Math.round(style.turn.p50), p90: Math.round(style.turn.p90) }));
  else lines.push(t("一般一次只发一条，不怎么连发"));
  if (lat) {
    if (lat.period < 0.05) lines.push(t("几乎不用句号，句子结尾一般什么标点都不加"));
    else if (lat.period > 0.3) lines.push(t("习惯用句号结尾"));
  } else if (r.period < 0.03) lines.push(t("几乎不用句号，句子结尾一般什么标点都不加"));
  else if (style.endings.句号 > 0.3) lines.push(t("习惯用句号结尾"));
  const L = style.latin;
  if (L) {
    if (L.allLower > 0.85) lines.push(t("几乎全用小写，句首也不大写"));
    else if (L.lowerStart > 0.7) lines.push(t("句子开头一般不大写"));
    if (L.slang?.length) lines.push(t("常用的网络缩写：{list}", { list: L.slang.map((s) => s.text).join(t("、")) }));
    if (L.caps > 0.04 && L.capsWords?.length) lines.push(t("激动时会把整个词大写，比如{list}", { list: L.capsWords.map((w) => q(w.text)).join("") }));
    if (L.stretch > 0.04 && L.stretchWords?.length) lines.push(t("会把字母拉长来加重语气，比如{list}", { list: L.stretchWords.map((w) => q(w.text)).join("") }));
  }
  if (r.space > 0.12) lines.push(t("一句话里停顿时用空格，不用逗号（例如「好的 那我先走了」）"));
  else if (r.comma < 0.05) lines.push(t("很少用逗号"));
  if (r.exclaim > 0.12) lines.push(t("感叹号用得多，激动时会连打「！！」"));
  else if (r.exclaim < 0.02) lines.push(t("基本不用感叹号"));
  if (r.question < 0.05) lines.push(t("问问题时也常常不打问号"));
  if (r.tilde > 0.06) lines.push(t("爱用「～」"));
  if (r.ellipsis > 0.08) lines.push(t("常用省略号"));
  if (style.laugh && style.laugh.rate > 0.03) {
    const ha = style.laugh.form === "哈哈" && style.laugh.haLen ? "哈".repeat(Math.round(style.laugh.haLen)) : style.laugh.form;
    lines.push(t("笑的时候一般打{ha}", { ha: q(ha) }));
  }
  if (style.particles.length) lines.push(t("句尾常带的语气词：{list}", { list: style.particles.map((p) => p.text).join(t("、")) }));
  if (style.topWxEmoji.length) lines.push(t("常用的微信表情：{list}", { list: style.topWxEmoji.slice(0, 5).map((e) => e.text).join(" ") }));
  if (style.topEmoji.length && r.emoji > 0.02) lines.push(t("常用的 emoji：{list}", { list: style.topEmoji.slice(0, 5).map((e) => e.text).join(" ") }));
  if (r.emoji < 0.01 && r.wxEmoji < 0.01) lines.push(t("几乎不发表情符号"));
  if (style.shortReplies.length) lines.push(t("高频的短回复：{list}", { list: style.shortReplies.slice(0, 6).map((s) => q(s.text)).join("") }));
  if (style.catchphrases.length && freq && style.counts.taText) {
    const every = (c) => Math.max(2, Math.round(style.counts.taText / Math.max(1, c.count ?? 1)));
    lines.push(`口头禅和常用说法（括号里是大约每几条说一次，照这个频率用，别每条都用、别每次拿来开头）：${style.catchphrases.slice(0, 8).map((s) => `「${s.text}」（每 ${every(s)} 条）`).join("")}`);
  } else if (style.catchphrases.length) lines.push(t("口头禅和常用说法：{list}", { list: style.catchphrases.slice(0, 8).map((s) => q(s.text)).join("") }));
  if (freq && style.starts?.length && style.counts.taText >= 50) {
    const pct = (r) => (r < 0.01 ? "不到 1%" : `${Math.round(r * 100)}%`);
    lines.push(`消息开头：大多直接说事；用语气词开头的只占这么多（括号里是占你全部消息的比例，照这个比例来，别每条都拿语气词开头）：${style.starts.slice(0, 6).map((s) => `「${s.text}」（${pct(s.rate)}）`).join("")}`);
  }
  if (style.latinWords.length && r.latin > 0.03 && !lat) lines.push(t("偶尔夹英文：{list}", { list: style.latinWords.map((w) => w.text).join(t("、")) }));
  if (r.sticker > 0.05 && typingOnly) lines.push("经常发表情包（这里只能打字，可以用一个常用的微信表情或 emoji 代替）");
  else if (r.sticker > 0.05) {
    const { rate } = stickerHabit(style.stickers);
    lines.push(t("经常发表情包，大约每说 {n} 次话发一次", { n: Math.max(1, Math.round(1 / rate)) }));
  }
  return lines;
}

/** 设置台上展示的几个关键数字。 */
export function styleChips(style, t = zh) {
  if (!style?.counts?.taText) return [];
  const lat = latinMain(style) ? style.latin : null;
  const chips = [lat?.words?.p50 ? t("平均每条 {n} 个词", { n: lat.words.p50 }) : t("平均每条 {n} 字", { n: style.len.p50 }), t("一次发 {lo}～{hi} 条", { lo: Math.round(style.turn.p50 ?? 1), hi: Math.round(style.turn.p90 ?? 1) })];
  if (lat ? lat.period < 0.05 : style.rates.period < 0.03) chips.push(t("不用句号"));
  if (lat && lat.allLower > 0.85) chips.push(t("全小写"));
  if (style.rates.space > 0.12) chips.push(t("空格断句"));
  if (style.laugh && style.laugh.rate > 0.03) chips.push(t("笑：{0}", [style.laugh.form === "哈哈" ? "哈".repeat(Math.round(style.laugh.haLen ?? 4)) : style.laugh.form]));
  for (const c of style.catchphrases.slice(0, 4)) chips.push(t("口头禅：{0}", [c.text]));
  for (const e of style.topWxEmoji.slice(0, 2)) chips.push(e.text);
  if (style.timing) chips.push(t("平均 {0}回复", [secondsLabel(style.timing.avg, t)]));
  else if (style.latency) chips.push(t("回复中位数 {0}", [secondsLabel(style.latency.p50, t)]));
  if (style.sleep) chips.push(t("作息 {wake} 起 · {sleep} 睡", { wake: style.wake, sleep: style.sleep }));
  return chips;
}

/**
 * 原话对照的打分：拿 TA 当时的原话和 loveo 的回复比几项看得见的习惯，给一个 0~100 的吻合度。
 * 只比"怎么说"（长短、条数、标点、笑法、表情），不比"说了什么"——内容本来就不会一模一样。
 */
export function styleMatch(realReplies, cloneReplies, t = zh) {
  const pairs = realReplies.map((r, i) => [r, cloneReplies[i] ?? ""]).filter(([r, c]) => r && c);
  if (!pairs.length) return null;
  const linesOf = (t) => t.split("\n").map((l) => l.trim()).filter(Boolean);
  // 原话主要是英文等拉丁字母：长短按词算，句号看英文句号，另外比句首大小写
  const realLines = pairs.flatMap(([r]) => linesOf(r));
  const latin = realLines.filter(LATIN_ONLY).length >= realLines.length * 0.5;
  const size = latin ? wordCount : charLen;
  const stat = (texts) => {
    const ls = texts.flatMap(linesOf);
    const n = ls.length || 1;
    const lat = ls.filter((l) => /[A-Za-z]/.test(l));
    return {
      len: ls.reduce((a, l) => a + size(l), 0) / n,
      bubbles: ls.length / (texts.length || 1),
      period: ls.filter((l) => (latin ? /(^|[^.])\.$/ : /。$/).test(l)).length / n,
      laugh: texts.filter((t) => /哈{2,}|嘿{2,}|嘻{2,}|h{3,}|(ha){2,}|\blo+l\b|\blmf?a+o+\b|笑死/i.test(t)).length / (texts.length || 1),
      emoji: texts.filter((t) => HAS_EMOJI.test(t) || /\[[一-龥A-Za-z]{1,6}\]/.test(t)).length / (texts.length || 1),
      lowerStart: lat.length ? lat.filter((l) => /^[^A-Za-z]*[a-z]/.test(l)).length / lat.length : 0,
    };
  };
  const a = stat(pairs.map(([r]) => r));
  const b = stat(pairs.map(([, c]) => c));
  const ratio = (x, y) => (Math.max(x, y) < 1e-9 ? 1 : Math.min(x, y) / Math.max(x, y));
  const near = (x, y) => 1 - Math.min(1, Math.abs(x - y));
  const fmt1 = (x) => Math.round(x * 10) / 10;
  const unit = (n) => (latin ? t("{n} 个词", { n }) : t("{n} 字", { n }));
  const checks = [
    { label: t("每条的长短"), real: unit(fmt1(a.len)), clone: unit(fmt1(b.len)), score: ratio(a.len, b.len) },
    { label: t("一次发几条"), real: t("{n} 条", { n: fmt1(a.bubbles) }), clone: t("{n} 条", { n: fmt1(b.bubbles) }), score: ratio(a.bubbles, b.bubbles) },
    { label: t("句号"), real: a.period > 0.2 ? t("常用") : t("基本不用"), clone: b.period > 0.2 ? t("常用") : t("基本不用"), score: near(a.period, b.period) },
    { label: t("笑"), real: a.laugh > 0.15 ? t("常笑") : t("很少"), clone: b.laugh > 0.15 ? t("常笑") : t("很少"), score: near(a.laugh, b.laugh) },
    { label: t("表情"), real: a.emoji > 0.15 ? t("常用") : t("很少"), clone: b.emoji > 0.15 ? t("常用") : t("很少"), score: near(a.emoji, b.emoji) },
    ...(latin ? [{ label: t("大小写"), real: a.lowerStart > 0.5 ? t("句首小写") : t("句首大写"), clone: b.lowerStart > 0.5 ? t("句首小写") : t("句首大写"), score: near(a.lowerStart, b.lowerStart) }] : []),
  ].map((c) => ({ ...c, ok: c.score >= 0.7 }));
  const weights = latin ? [0.25, 0.2, 0.15, 0.1, 0.1, 0.2] : [0.3, 0.25, 0.15, 0.15, 0.15];
  return { score: Math.round(checks.reduce((sum, c, i) => sum + c.score * weights[i], 0) * 100), checks };
}
