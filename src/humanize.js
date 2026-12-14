// 真人化：把模型的一段输出，变成"像 TA 本人那样、一条一条、有快有慢"发出来的微信消息。
import { charLen, clamp, escapeRe, wordCount } from "./util/text.js";
import { splitStart } from "./importer/style.js";

const SKIP_RE = /^\s*[[【(（]?\s*(skip|跳过|沉默|不发)\s*[\]】)）]?\s*$/i;
const PLACEHOLDER_LINE = /^(\[(图片|表情|动画表情|语音|视频|文件|位置|链接|名片|转账|红包|通话|消息)\]|\[(photo|image|picture|video|sticker|gif|voice message|audio|file|location|contact)\]|<media omitted>|(image|photo|video|audio|sticker|gif|document) omitted)$/i;
const EMOJI_RE = /\p{Extended_Pictographic}️?/gu;

// 模型在正式回复前先写一行 TA 的心里话，例如：（心里：又加班，心疼他。心情：心疼）
const THOUGHT_LINE = /^\s*(?:[（(【\[<]\s*)?(?:心里|内心|想法|心想)\s*[:：】\]>]\s*(.*?)\s*(?:[）)】\]>])?\s*$/;
// 外语聊天时模型有时把标记也翻成外语：(Thought: … Mood: …)。必须带括号，免得把"Thinking: pizza?"这种正常消息吞掉
const THOUGHT_LINE_EN = /^\s*[（(【\[<]\s*(?:thoughts?|thinking|inner(?:\s+thoughts?)?|inside)\s*[:：】\]>]\s*(.*?)\s*(?:[）)】\]>])?\s*$/i;

/** 从模型输出里拆出心里话和心情，其余是要发出去的内容。 */
export function extractThought(raw) {
  const lines = stripThink(raw).split(/\r?\n/);
  const kept = [];
  let thought = "";
  for (const line of lines) {
    const m = THOUGHT_LINE.exec(line) ?? THOUGHT_LINE_EN.exec(line);
    if (m && (!thought || !kept.length)) {
      thought = thought ? `${thought} ${m[1]}` : m[1];
      continue;
    }
    kept.push(line);
  }
  let mood = "";
  // 心情：中文两三个字，外语可能是 worried / a bit sad
  const mm = /[。；;，,.\s]*(?:心情|mood)\s*[:：]\s*([^。；;，,.)）]{1,20}?)\s*[。.]?$/i.exec(thought);
  if (mm) {
    mood = mm[1].trim();
    thought = thought.slice(0, mm.index).trim();
  }
  return { thought: thought.replace(/[（(）)]/g, "").trim().slice(0, 200), mood, text: kept.join("\n").trim() };
}

/** 去掉推理模型的 <think> 段。 */
export function stripThink(text) {
  return String(text ?? "").replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "").trim();
}

/** 模型表示"这次不说话"（只在主动消息里允许）。 */
export function isSkip(text) {
  return SKIP_RE.test(stripThink(text));
}

function cleanLine(line, name) {
  let s = line.trim();
  s = s.replace(/^#{1,6}\s+/, "").replace(/^[-*•·]\s+/, "").replace(/^\d+[.)]\s+/, "").replace(/^\d+、\s*/, "");
  s = s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/`([^`]+)`/g, "$1");
  if (name) s = s.replace(new RegExp(`^${escapeRe(name)}\\s*[:：]\\s*`), "");
  s = s.replace(/^(assistant|助手|ai|你)\s*[:：]\s*/i, "");
  s = s.replace(/^[（(【[]\s*(隔了|过了)[^）)】\]]{0,16}[）)】\]]\s*/, ""); // 模型学舌了时间间隔标记
  s = s.replace(/[（(][^）)]{1,12}[）)]$/, (m) => (/[笑哭叹摊手挠头眨眼脸红]/.test(m) ? "" : m)); // 去掉结尾的动作描写
  if (/^["“「].*["”」]$/s.test(s) && charLen(s) > 2) s = s.slice(1, -1);
  return s.trim();
}

function splitLong(s, maxLen) {
  if (charLen(s) <= maxLen) return [s];
  const parts = s.match(/[^。！？!?…~～]+[。！？!?…~～]*/g) ?? [s];
  const out = [];
  let cur = "";
  for (const p of parts) {
    if (cur && charLen(cur + p) > maxLen) {
      out.push(cur);
      cur = p;
    } else cur += p;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * 按 TA 的标点习惯修正一行。style 为空（预设角色）时只做最基本的处理：去掉句末句号。
 * 这些规则只在统计证据很强时生效（比如 TA 几乎从不用句号），宁可少改。
 */
export function tuneLine(line, style) {
  let s = line;
  const r = style?.rates;
  if (!r) return /[^。.]。$/.test(s) ? s.slice(0, -1) : s;
  if (r.period < 0.03) {
    s = s.replace(/。+$/, "");
    s = s.replace(/。(?=.)/g, r.space > 0.12 ? " " : "，");
  } else if ((style.endings?.句号 ?? 0) < 0.15) s = s.replace(/([^。])。$/, "$1");
  if (r.space > 0.15 && r.comma < 0.1) s = s.replace(/([一-鿿\w])[，,]\s*(?=[一-鿿\w])/g, "$1 ");
  if (r.emoji < 0.005) s = s.replace(EMOJI_RE, "");
  if (r.exclaim < 0.01) s = s.replace(/[!！]+$/, "");
  if (r.question < 0.04) s = s.replace(/[?？]+$/, "");
  if (r.tilde < 0.005) s = s.replace(/[~～]+$/, "");
  s = tuneLatin(s, style.latin);
  return s.replace(/\s{2,}/g, " ").trim();
}

/**
 * 英文等拉丁字母的一行：按 TA 的书写习惯改句号和大小写（统计见 style.js 的 latinHabits）。
 * 只改整行都是字母的（夹着汉字的不动）；TA 用全大写强调时，全大写的词保留。
 */
export function tuneLatin(line, L) {
  let s = line;
  if (!L || !/[A-Za-z]{2,}/.test(s) || /[㐀-鿿぀-ヿ가-힯]/.test(s)) return s;
  if (L.period < 0.05) {
    s = s.replace(/(^|[^.\d])\.$/, "$1"); // 句末的句号去掉，省略号和小数不动
    s = s.replace(/([A-Za-z)'"])\.\s+(?=[A-Za-z])/g, "$1 "); // 句中的句号换成空格
  }
  const isUrl = (w) => /^(https?:|www\.)/i.test(w);
  if (L.allLower > 0.85) {
    s = s.split(/(\s+)/).map((w) => (isUrl(w) || (L.caps > 0.02 && /^[^a-z]*[A-Z]{2,}[^a-z]*$/.test(w)) ? w : w.toLowerCase())).join("");
  } else if (L.lowerStart > 0.8) {
    s = s.replace(/^([^A-Za-z]*)([A-Z])(?=[a-z'])/, (m, pre, c) => pre + c.toLowerCase());
  }
  return s;
}

/**
 * 模型输出 → 气泡数组。约定模型"一行一条消息"，这里再兜底：
 * 清掉 Markdown/名字前缀/占位符、按 TA 的习惯修正标点、拆开过长的行、合并超量的条数。
 */
/**
 * 两条并成一条时中间用什么连。英文：上一条带标点就补空格，否则按 TA 用不用句号接「. 」或空格（接空格时下一条首字母改小写）；
 * 中文：上一条带标点直接接，否则 TA 爱用空格断句就接空格，不然接逗号。
 */
function joinPair(a, b, style) {
  const latin = /[A-Za-z]{2,}/.test(a + b) && !/[㐀-鿿぀-ヿ가-힯]/.test(a + b);
  if (latin) {
    if (/[.!?,;:…~)]$/.test(a)) return `${a} ${b}`;
    if ((style?.latin?.period ?? 0) >= 0.3) return `${a}. ${b}`;
    return `${a} ${/^[A-Z][a-z]/.test(b) && !/^I\b/.test(b) ? b[0].toLowerCase() + b.slice(1) : b}`;
  }
  const joiner = /[，,。！？!?…~～、\s]$/.test(a) ? "" : style?.rates?.space > 0.12 ? " " : "，";
  return `${a}${joiner}${b}`;
}

/**
 * 模型常把一句话拆成好几条更短的（真人一条 15 个字，它拆成 3 条、每条 8 个字）。
 * TA 平时一条说得更长时，把相邻最短的两条并起来，直到条数到了 TA 平时的条数、或者平均长度接近 TA 的习惯；
 * 并完会比 TA 平时一条长太多的不并。shape 见 style.js 的 openerShape / habitShape。
 */
export function mergeShort(list, shape, style = null) {
  if (!shape?.len || list.length <= shape.lo) return list;
  const size = shape.unit === "词" ? wordCount : charLen;
  let out = list;
  while (out.length > shape.lo) {
    const avg = out.reduce((a, s) => a + size(s), 0) / out.length;
    if (avg >= shape.len * 0.8) break;
    let at = 0;
    let best = Infinity;
    for (let i = 0; i < out.length - 1; i++) {
      const n = size(out[i]) + size(out[i + 1]);
      if (n < best) {
        best = n;
        at = i;
      }
    }
    if (best > shape.len * 1.6) break;
    out = [...out.slice(0, at), joinPair(out[at], out[at + 1], style), ...out.slice(at + 2)];
  }
  return out;
}

/**
 * 模型会抓住 TA 的某个开头语气词次次用（真人只有一成消息以「Uhh」开头，复刻的 20 条全是）。
 * 按 TA 的统计（style.starts），以语气词开头的每一条只按 TA 的比例留下，多出来的把语气词去掉、直接说事。
 * 只动 TA 统计里算得上「开头语气词」的词；整条就只有这个词（单独一句「嗯」「lol」）的不动。TA 的消息太少（不到 50 条）时不动。
 */
export function thinStarts(list, style, rng = Math.random) {
  if (!style?.starts || (style.counts?.taText ?? 0) < 50) return list;
  const rate = new Map(style.starts.map((s) => [s.text, s.rate]));
  return list.map((b) => {
    const { word, rest } = splitStart(b);
    if (!word || !/[\p{L}\p{N}]/u.test(rest) || rng() < (rate.get(word) ?? 0)) return b;
    // 原来首字母大写的，去掉语气词后剩下的也大写开头
    return /^\s*[A-Z]/.test(b) && /^[a-z]/.test(rest) ? rest[0].toUpperCase() + rest.slice(1) : rest;
  });
}

export function toBubbles(raw, { maxBubbles = 4, maxLen = 48, name = "", style = null, shape = null, rng = null } = {}) {
  const text = stripThink(raw);
  if (!text || isSkip(text)) return [];
  let list = [];
  for (const line of text.split(/\r?\n+/)) {
    const cleaned = cleanLine(line, name);
    if (!cleaned || PLACEHOLDER_LINE.test(cleaned)) continue;
    for (const piece of splitLong(cleaned, maxLen * 2)) {
      const p = tuneLine(cleanLine(piece, ""), style);
      if (p && !PLACEHOLDER_LINE.test(p)) list.push(p);
    }
  }
  if (rng) list = thinStarts(list, style, rng);
  list = mergeShort(list, shape, style);
  while (list.length > maxBubbles) {
    let at = 0;
    let best = Infinity;
    for (let i = 0; i < list.length - 1; i++) {
      const len = charLen(list[i]) + charLen(list[i + 1]);
      if (len < best) {
        best = len;
        at = i;
      }
    }
    list = [...list.slice(0, at), joinPair(list[at], list[at + 1], style), ...list.slice(at + 2)];
  }
  return list;
}

/** 由 TA 的统计习惯推出气泡上限。 */
export function bubbleLimits(style, fallback = { maxBubbles: 4, maxLen: 48 }) {
  if (!style?.turn?.p90) return fallback;
  return {
    maxBubbles: clamp(Math.round(style.turn.p90) + 1, 2, 6),
    maxLen: clamp(Math.round((style.len.p90 ?? 20) * 1.5), 10, 80),
  };
}

/** 按 p25/p50/p75/p90 四个分位点近似采样一个值（单位与输入相同）。 */
export function sampleQuantiles(q, rng = Math.random) {
  const pts = [
    [0, Math.max(0, q.p25 * 0.4)],
    [0.25, q.p25],
    [0.5, q.p50],
    [0.75, q.p75],
    [0.9, q.p90],
    [1, q.p90 * 1.6],
  ];
  const u = rng();
  for (let i = 1; i < pts.length; i++) {
    if (u <= pts[i][0]) {
      const [x0, y0] = pts[i - 1];
      const [x1, y1] = pts[i];
      return y0 + ((y1 - y0) * (u - x0)) / (x1 - x0);
    }
  }
  return q.p90;
}

/**
 * 回复速度的三档：
 *   data（默认）：跟聊天记录一样——按 TA 真实回你的时间采样，聊得正热时快、隔一阵再聊时慢、不同时段快慢不同；
 *   faster：照着 TA 的节奏，但整体快一些（最多等 3 分钟）；
 *   fast：几乎秒回。
 */
export const SPEEDS = {
  data: { scale: 1, cap: 2 * 3_600_000, typingCap: 30_000 },
  faster: { scale: 0.35, cap: 3 * 60_000, typingCap: 12_000 },
  fast: { scale: 0, cap: 3_000, typingCap: 4_000 },
};
const LEGACY_SPEED = { natural: "data", relaxed: "data", real: "data", immersive: "data" };
export const speedMode = (v) => (SPEEDS[v] ? v : (LEGACY_SPEED[v] ?? "data"));

/**
 * 发送节奏：先"看到消息"（read），再逐条"打字"（typing）并在条与条之间停顿（pause）。
 *   style.timing：从聊天记录算出的回复速度（见 importer/style.js 的 analyzeTiming）；
 *   hot：这次是不是聊得正热（对方离上一轮不到 10 分钟）；band：现在是深夜 / 上午 / 下午 / 晚上；
 *   speed：整体倍率（0 = 秒回，调试用）。
 */
export function planDelivery(bubbles, { cps = 5.5, speed = 1, rhythm = { state: "free", factor: 1 }, incomingChars = 0, realism = "data", style = null, hot = true, band = null, rng = Math.random } = {}) {
  const between = (a, b) => a + (b - a) * rng();
  const mode = speedMode(realism);
  const M = SPEEDS[mode];
  const timing = style?.timing ?? null;
  const dist = timing ? ((hot ? timing.hot : timing.cold) ?? timing) : (style?.latency ?? null);
  let read;
  if (dist && mode !== "fast") {
    read = sampleQuantiles(dist, rng) * 1000;
    // 不同时段的快慢：有数据就按数据（已经包含了 TA 睡觉、上班时回得慢），没有才按作息估
    if (band && timing?.bands?.[band]) read *= timing.bands[band];
    else read *= rhythm.factor ?? 1;
  } else {
    read = (between(500, 1600) + Math.min(incomingChars, 120) * 28) * (rhythm.factor ?? 1);
    // 没有聊天记录的预设角色：按作息，忙的时候、睡着的时候真的会晚回
    if (mode === "data" && rhythm.state === "busy") read += between(20_000, 180_000);
    if (mode === "data" && rhythm.state === "asleep") read += between(60_000, 600_000);
  }
  if (mode === "faster") read *= M.scale;
  read = Math.max(400, Math.min(read, M.cap));

  // 打字速度：有数据用 TA 真实的打字速度，没有用默认值
  const typingCps = mode !== "fast" && timing?.cps ? timing.cps : cps;
  const gap = style?.burstGap;
  const items = bubbles.map((text, i) => {
    const byChars = (charLen(text) / typingCps) * 1000 * between(0.8, 1.25) + between(150, 500);
    const byData = !timing?.cps && gap && mode !== "fast" ? gap.p50 * 1000 * between(0.6, 1.5) : 0;
    const typing = clamp(Math.max(byChars, byData) * (mode === "faster" ? 0.6 : 1), 650, M.typingCap);
    const pause = i === bubbles.length - 1 ? 0 : between(250, 900);
    return { text, typingMs: Math.round(typing * speed), pauseMs: Math.round(pause * speed) };
  });
  return { readDelayMs: Math.round(read * speed), items };
}
