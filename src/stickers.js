// 表情包：认图、从聊天记录统计 TA 多常发、每一轮决定发不发、让模型按意思挑一张。
// 图由用户自己放（设置台「表情包」页），只存在本机的角色数据库里；给模型看的只有每张的意思，不给图。
import { CRISIS } from "./voicecheck.js";
import { clamp } from "./util/text.js";

export const MAX_STICKER_BYTES = 5 * 1024 * 1024; // 一张最多多大
export const MAX_STICKERS_TOTAL = 60 * 1024 * 1024; // 一个角色一共最多多大（每天的自动备份里也有一份，不能没有上限）
export const MAX_NAME = 30;
const MAX_CHOICES = 40; // 一次最多给模型看几张的意思

// ---------------- 认图 ----------------
/** 看文件开头认格式，不信扩展名。认不出返回 null。 */
export function sniffImage(buf) {
  const b = Buffer.from(buf);
  const ascii = (from, to) => b.toString("latin1", from, to);
  if (b.length < 16) return null;
  if (b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return { mime: "image/png", animated: pngAnimated(b) };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", animated: false };
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return { mime: "image/gif", animated: gifFrames(b) > 1 };
  // WebP：动图在 VP8X 头里有一位标记
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return { mime: "image/webp", animated: ascii(12, 16) === "VP8X" && b.length > 20 && (b[20] & 0x02) !== 0 };
  return null;
}

/** 动态 PNG：图像数据（IDAT）之前有一块 acTL。 */
function pngAnimated(b) {
  for (let p = 8; p + 12 <= b.length; ) {
    const type = b.toString("latin1", p + 4, p + 8);
    if (type === "acTL") return true;
    if (type === "IDAT" || type === "IEND") return false;
    p += 12 + b.readUInt32BE(p);
  }
  return false;
}

/** GIF 有几帧（数到 2 就够了）。 */
function gifFrames(b) {
  const table = (flags) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const skipBlocks = (p) => {
    while (p < b.length && b[p] !== 0) p += b[p] + 1;
    return p + 1;
  };
  let p = 13 + table(b[10]);
  let frames = 0;
  while (p < b.length && frames < 2) {
    if (b[p] === 0x21) p = skipBlocks(p + 2); // 扩展块
    else if (b[p] === 0x2c) {
      frames++;
      p = skipBlocks(p + 10 + table(b[p + 9] ?? 0) + 1); // 图像描述 + 局部色表 + LZW 最小码长
    } else break; // 结尾或坏数据
  }
  return frames;
}

/** 意思：去掉换行和会跟标记混起来的括号，最多 30 个字。 */
export function cleanName(name) {
  return [...String(name ?? "").replace(/[[\]【】\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim()].slice(0, MAX_NAME).join("").trim();
}

// 手机、截图、聊天软件自动起的文件名，看不出意思
const AUTO_NAME = /^(img|image|photo|picture|pic|dsc|mmexport|wx_camera|wechat(img)?|screenshot|screen shot|gif|sticker|emoji|untitled|download|unnamed|图片|照片|截图|截屏|屏幕快照|微信图片|微信截图|表情包?|动画表情|未命名|下载)?[\s_\-–—.()（）:：\d年月日时分秒]*(at|copy|副本)?[\s_\-.()（）\d]*$/i;

/** 文件名 → 意思。「抱抱.gif」→ 抱抱；「IMG_0231.PNG」、一长串编号这种看不出意思的返回空，等用户自己写。 */
export function nameFromFile(filename) {
  const base = String(filename ?? "").replace(/^.*[\\/]/, "").replace(/\.(png|jpe?g|gif|webp|apng)$/i, "").trim();
  if (/^(6{2,}|23{2,}|520|1314|88+6?)$/.test(base)) return base; // 这几个数字本身就是话
  if (AUTO_NAME.test(base) || /^[0-9a-f-]{16,}$/i.test(base) || (/^[\w-]{16,}$/.test(base) && /\d/.test(base))) return "";
  return cleanName(base.replace(/[_]+/g, " ").replace(/\s*[（(]\d+[）)]$/, ""));
}

// ---------------- 统计 TA 多常发 ----------------
const CLEAR_MARKS = new Set(["voice", "video", "file", "location", "link", "card", "money", "call"]); // 一看就知道不是表情包的占位

/**
 * 按"一轮"（TA 连着发的几条算一次开口）统计。turns 来自 style.js。
 *   n / hit：TA 一共开口几次、其中几次带表情包；solo / before：只发表情包、先发表情包再说话的次数（其余是说完话再发）；
 *   multi：一次发了两张以上；back / plain：对方刚发表情包时、平时，各开口几次、带了几次；
 *   marks：这份记录分不分得清表情包——yes 有；never 有别的占位、就是没有表情包；no 看不出来（占位都丢了，或者只有分不清的 [图片]）；
 *   cues：对方说了什么之后 TA 发了表情包（最近的几句短话）。
 */
export function stickerStats(turns) {
  const isSticker = (m) => m.type === "sticker";
  const out = { n: 0, hit: 0, solo: 0, before: 0, multi: 0, back: [0, 0], plain: [0, 0], marks: "no", cues: [] };
  let any = false;
  let clear = 0;
  let images = 0;
  let total = 0;
  turns.forEach((t, i) => {
    for (const m of t.msgs) {
      total++;
      if (isSticker(m)) any = true;
      else if (m.type === "image") images++;
      else if (CLEAR_MARKS.has(m.type)) clear++;
    }
    if (t.who !== "ta") return;
    out.n++;
    const at = t.msgs.findIndex(isSticker);
    const prev = turns[i - 1];
    const replying = prev && prev.who !== "ta";
    if (replying) {
      const side = prev.msgs.some(isSticker) ? out.back : out.plain;
      side[0]++;
      if (at >= 0) side[1]++;
    }
    if (at < 0) return;
    out.hit++;
    if (t.msgs.every(isSticker)) out.solo++;
    else if (at === 0) out.before++;
    if (t.msgs.filter(isSticker).length > 1) out.multi++;
    const cue = replying ? prev.msgs.filter((m) => m.type === "text").at(-1)?.text?.trim() : "";
    if (cue && !cue.includes("\n") && [...cue].length <= 24) out.cues.push(cue);
  });
  // QQ 等导出把表情包也写成 [图片]：图片不少、却一张表情包都没有，就当分不清
  if (any) out.marks = "yes";
  else if (clear && images <= total * 0.03) out.marks = "never";
  out.cues = [...new Set(out.cues.reverse())].slice(0, 6);
  return out;
}

// 记录里看不出来时的默认：大约每回 10 次发一次。没有公开数据可依据，界面上能改（跟 TA 一样 / 少一点 / 多一点 / 不发）
export const DEFAULT_RATE = 0.1;
const FEW_TURNS = 50; // TA 开口不到这么多次：样本太少，和默认值折中
const SURE_NEVER = 200; // TA 开口这么多次都没发过，才当 TA 真的不发

/**
 * 统计 → 这个人的习惯。rate：平均每次开口带表情包的比例；back / plain：对方刚发表情包时、平时的比例。
 * source：data 按记录；few 样本少，折中；never TA 就是不发；unknown 看不出来，用默认值。
 */
export function stickerHabit(stats) {
  const unknown = { rate: DEFAULT_RATE, back: DEFAULT_RATE, plain: DEFAULT_RATE, solo: 0.3, before: 0, multi: 0, cues: [], source: "unknown" };
  if (!stats?.n || stats.marks === "no") return unknown;
  const { n, hit } = stats;
  if (!hit) {
    const rate = DEFAULT_RATE * Math.max(0, 1 - n / SURE_NEVER);
    return { ...unknown, rate, back: rate, plain: rate, source: rate > 0 ? "few" : "never" };
  }
  const rate = n >= FEW_TURNS ? hit / n : (hit + DEFAULT_RATE * (FEW_TURNS - n)) / FEW_TURNS;
  // 分开看的两种情况样本更少：各掺进 10 次"平均水平"，免得两三次就定下规矩
  const near = ([total, yes]) => (yes + rate * 10) / (total + 10);
  const share = (x) => (x + 1) / (hit + 4); // 同理：只见过一两次时别太绝对
  return { rate, back: near(stats.back), plain: near(stats.plain), solo: share(stats.solo), before: hit >= 5 ? stats.before / hit : 0, multi: hit >= 5 ? stats.multi / hit : 0, cues: stats.cues ?? [], source: n >= FEW_TURNS ? "data" : "few" };
}

/** 设置台上的一句话：TA 以前多常发。 */
export function habitLine(habit, t, { preset = false } = {}) {
  const n = habit.rate > 0 ? Math.max(1, Math.round(1 / habit.rate)) : 0;
  if (preset) return t("大约每回你 {n} 次发一次", { n });
  if (habit.source === "never") return t("TA 以前不发表情包");
  if (habit.source === "unknown") return t("聊天记录里看不出 TA 多常发，先按大约每回你 {n} 次发一次", { n });
  if (habit.source === "few") return t("聊天记录不多，先按大约每回你 {n} 次发一次", { n });
  return n === 1 ? t("TA 以前差不多每次开口都发") : t("TA 以前大约每说 {n} 次话发一次", { n });
}

// ---------------- 每一轮发不发 ----------------
export const LEVELS = ["data", "less", "more", "off"];

/** 这一轮平均该有多大可能发：TA 的习惯 × 用户选的"发得多不多"。 */
export function turnRate(habit, level = "data", { afterSticker = false } = {}) {
  if (level === "off") return 0;
  const p = afterSticker ? habit.back : habit.plain;
  if (level === "less") return p * 0.5;
  if (level === "more") return clamp(Math.max(p * 1.6, DEFAULT_RATE), 0, 0.9); // TA 从来不发、用户却选了多一点：按默认值来
  return p;
}

/**
 * 掷一次骰子。owed 是"欠着的张数"（该发没发的记正，刚发多了的记负）：欠得多就更容易发，刚发过就先歇歇，
 * 这样长期平均下来等于 TA 的比例，又不会死板地每隔几轮来一张。
 */
export function rollSticker(p, owed, rng) {
  return p > 0 && rng() < clamp(p * (1 + owed / 2), 0, Math.max(p, 0.95));
}

/** 这一轮说完之后记账。 */
export function settleOwed(owed, p, sent) {
  return clamp(owed + p - (sent ? 1 : 0), -2, 4);
}

// 对方难过、生病、吵架：这时候甩表情包不像话。只是抱怨两句（加班烦死了）不算
const HARD_TIMES =
  /难过|伤心|想哭|(?<!笑)哭了|心碎|崩溃|绝望|委屈|抑郁|生病|发烧|住院|急诊|手术|去世|过世|葬礼|流产|分手|离婚|吵架|冷战|别理我|别烦我|你根本不|生你的?气|好疼|好痛|疼死|痛死|(头|肚子|胃|胸口|腿|腰)(好|很|有点|特别)?[疼痛]|\b(?:heartbroken|devastated|depressed|in (?:the )?hospital|surgery|funeral|passed away|broke up|break ?up|divorce|leave me alone|mad at you|panic attack|fever|i'?m (?:so |really )?sad|feel(?:ing)? (?:sick|awful|terrible)|i'?m crying|(?:mom|dad|grand\w+|dog|cat|he|she) died)\b/i;

/** 最近这几句话里，对方是不是正难受、病着、在吵架，或者处在危机里。 */
export function isHardTime(text) {
  return HARD_TIMES.test(text) || CRISIS.test(text);
}

/** TA 自己正在气头上或难过。 */
export const isUpset = (label) => /生气|气愤|愤怒|火大|恼火|难过|伤心|委屈|崩溃|绝望|angry|furious|mad|upset|sad|heartbroken/i.test(String(label ?? ""));

// 微信发来的表情包认不出内容，通道里记成下面这几种占位；图片也常常就是表情包
const PEER_STICKER = /^\[(表情|动画表情|图片|表情包或其它消息)\]$/m;
export const peerSentSticker = (text) => PEER_STICKER.test(String(text ?? ""));

/** 这次给模型挑的那几张：有意思的、最近没发过的；太多就随机抽一部分。 */
export function pickChoices(list, rng) {
  const named = list.filter((s) => s.name);
  const rest = Math.min(5, Math.floor((named.length - 1) / 2)); // 最近发过的几张先不发
  const recent = new Set(named.filter((s) => s.last_used_at).sort((a, b) => b.last_used_at - a.last_used_at).slice(0, Math.max(0, rest)).map((s) => s.id));
  const pool = named.filter((s) => !recent.has(s.id));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(rng() * (i + 1)));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, MAX_CHOICES);
}

/** 怎么发：只发一张、先发再说话、说完再发；TA 习惯连发的话可以两张。 */
export function rollPlace(habit, rng, { alone = true } = {}) {
  const u = rng();
  const place = alone && u < habit.solo ? "solo" : u > 1 - habit.before ? "before" : "after";
  return { place, max: rng() < habit.multi ? 2 : 1 };
}

// ---------------- 和模型之间的约定 ----------------
export const OFFER_TITLE = "【这次可以发表情包】";
const PLACE_HINT = {
  solo: "这次可以只发表情包、不打字；但对方要是在问你事情，就先把话回了再发。",
  before: "先发表情包，再说话。",
  after: "先说话，表情包放在最后。",
};

/** 放进这次提示词的一段：手头有哪些、怎么写。choices 为空返回 ""。 */
export function offerPrompt({ choices = [], place = "after", max = 1, cues = [] } = {}) {
  if (!choices.length) return "";
  const list = choices.map((s, i) => `${i + 1}. ${s.name}`).join("\n");
  const before = cues.length ? `\n你以前在对方说完这些话之后发过表情包：${cues.map((c) => `「${c}」`).join("")}` : "";
  return `${OFFER_TITLE}你手头有这些，写的是每张的意思：\n${list}${before}\n哪张正合适，就在要发的地方单独写一行 [表情包:编号]，比如 [表情包:1]。${PLACE_HINT[place]}${max > 1 ? `最多 ${max} 张。` : "只发一张。"}没有合适的就别发，照常说话。`;
}

/** 发出去的表情包在聊天记录里记成这样。 */
export const stickerText = (s) => `[表情包：${s.name}]`;

const MARK = /[[【]\s*(?:表情包|sticker)\s*[:：#]?\s*([^\]】\n]{0,40})[\]】]/gi;

/**
 * 从模型的输出里拿出表情包标记：{ text: 剩下要说的话, picks: [{ sticker, at }], lines }。at：放在第几行话之后。
 * 没让它发（offer 为空）时标记照样拿掉——它有时会照着聊天记录里的样子自己写一个。marks：它一共写了几个标记。
 */
export function takeStickers(raw, offer = null) {
  const kept = [];
  const picks = [];
  let count = 0;
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const marks = [...line.matchAll(MARK)];
    count += marks.length;
    const rest = marks.length ? line.replace(MARK, " ").replace(/\s{2,}/g, " ").trim() : line;
    const lead = marks.length && rest && line.trim().startsWith(marks[0][0]); // 标记写在这行话的前面
    if (rest.trim() && !lead) kept.push(rest);
    for (const m of marks) {
      const want = m[1].trim();
      const choices = offer?.choices ?? [];
      const s = /^\d+$/.test(want) ? choices[Number(want) - 1] : choices.find((c) => c.name === want);
      if (s && picks.length < (offer.max ?? 1) && !picks.some((p) => p.sticker.id === s.id)) picks.push({ sticker: s, at: kept.length });
    }
    if (lead) kept.push(rest);
  }
  return { text: kept.join("\n"), picks, lines: kept.length, marks: count };
}

/** 话拆成气泡之后条数会变（并条、拆条）：把"第几行之后"换算成"第几条之后"。 */
export function placeStickers(picks, lines, bubbles) {
  return picks.map(({ sticker, at }) => ({ sticker, at: at <= 0 || !lines ? 0 : at >= lines ? bubbles : clamp(Math.round((at / lines) * bubbles), 1, bubbles) }));
}
