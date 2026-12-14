// 自动指标：不调模型，直接比 TA 的回复和真实原话。中英文都认。
// 所有分数都是 0~100，越高越像。

const EMOJI = /\p{Extended_Pictographic}/u;
const WX_EMOJI = /\[[一-龥A-Za-z]{1,6}\]/;
const CJK = /[㐀-鿿]/;
const LATIN_WORD = /[A-Za-z]+(?:'[A-Za-z]+)?/g;
const LAUGH = /哈{2,}|嘿{2,}|嘻{2,}|h{3,}|(?:ha){2,}|\bhe(?:he)+\b|\blo+l\b|\blmao+\b|\blmfao\b|\brofl\b|笑死|😂|🤣|💀/i;
const SLANG_EN = /\b(u|ur|r|idk|rn|ngl|tbh|omg|bc|cuz|gonna|wanna|gotta|ya|ok|k|kk|lol|lmao|btw|imo|nvm|pls|plz|thx|ty|smh|fr|tho|bruh)\b/i;
const PARTICLE_ZH = /[啊呀呢嘛啦吧哦噢哇诶欸呗咯哒捏嗷喔]+[\s!！?？~～。…\p{Extended_Pictographic}\]]*$/u;
const STRETCH = /([a-zA-Z])\1{2,}/;
const CAPS = /\b[A-Z]{2,}\b/;

export const linesOf = (t) => String(t ?? "").split("\n").map((l) => l.trim()).filter(Boolean);

/** 一条消息的"长度"：中文按字，英文按词（中英混排两样都算）。 */
export function units(s) {
  const zh = [...String(s)].filter((c) => CJK.test(c)).length;
  const en = (String(s).match(LATIN_WORD) ?? []).length;
  return zh + en || [...String(s).trim()].length;
}

/** 一组回复（每条回复可能有多行 = 多个气泡）的习惯统计。 */
export function features(replies, lang = "zh") {
  const bubbles = replies.flatMap(linesOf);
  const n = bubbles.length || 1;
  const rate = (re) => bubbles.filter((b) => re.test(b)).length / n;
  const latin = bubbles.filter((b) => /[A-Za-z]/.test(b));
  const nl = latin.length || 1;
  return {
    len: bubbles.reduce((a, b) => a + units(b), 0) / n,
    bubbles: bubbles.length / (replies.length || 1),
    period: rate(lang === "en" ? /[^.]\.$|^\.$/ : /。$/),
    comma: rate(/[，,]/),
    question: rate(/[?？]/),
    exclaim: rate(/[!！]/),
    tilde: rate(/[~～]/),
    ellipsis: rate(/…|\.\.\.|。。/),
    emoji: rate(EMOJI),
    wxEmoji: rate(WX_EMOJI),
    laugh: rate(LAUGH),
    // 英文：句首小写、整条小写、全大写强调、拉长字母、网络缩写
    lowerStart: latin.filter((b) => /^[^A-Za-z]*[a-z]/.test(b)).length / nl,
    allLower: latin.filter((b) => !/[A-Z]/.test(b)).length / nl,
    caps: rate(CAPS),
    stretch: rate(STRETCH),
    slang: rate(SLANG_EN),
    // 中文：句尾语气词、空格断句
    particle: rate(PARTICLE_ZH),
    space: rate(/[一-鿿] +[一-鿿]/),
  };
}

const ratioSim = (a, b) => (Math.max(a, b) < 1e-9 ? 1 : Math.min(a, b) / Math.max(a, b));
// 比例差多少：差 0.5 就算完全不像
const rateSim = (a, b) => 1 - Math.min(1, Math.abs(a - b) / 0.5);

const GROUPS = {
  zh: {
    length: [["len", ratioSim, 1], ["bubbles", ratioSim, 1]],
    writing: [["period", rateSim, 1], ["comma", rateSim, 1], ["question", rateSim, 0.5], ["exclaim", rateSim, 0.5], ["tilde", rateSim, 0.3], ["ellipsis", rateSim, 0.3], ["space", rateSim, 1], ["emoji", rateSim, 0.5], ["wxEmoji", rateSim, 0.8], ["laugh", rateSim, 0.8], ["particle", rateSim, 0.8]],
  },
  en: {
    length: [["len", ratioSim, 1], ["bubbles", ratioSim, 1]],
    writing: [["period", rateSim, 1], ["comma", rateSim, 0.5], ["question", rateSim, 0.5], ["exclaim", rateSim, 0.5], ["lowerStart", rateSim, 1], ["allLower", rateSim, 0.6], ["caps", rateSim, 0.4], ["stretch", rateSim, 0.4], ["slang", rateSim, 0.8], ["emoji", rateSim, 0.6], ["laugh", rateSim, 0.8], ["ellipsis", rateSim, 0.3]],
  },
};

function groupScore(fa, fb, spec) {
  let sum = 0;
  let w = 0;
  const detail = {};
  for (const [k, fn, weight] of spec) {
    const s = fn(fa[k], fb[k]);
    detail[k] = { real: round(fa[k]), clone: round(fb[k]), score: Math.round(s * 100) };
    sum += s * weight;
    w += weight;
  }
  return { score: Math.round((sum / w) * 100), detail };
}

const round = (x) => Math.round(x * 1000) / 1000;

/** 句长分条、标点写法两项分数（和真实原话比）。 */
export function styleScores(realReplies, cloneReplies, lang = "zh") {
  const fa = features(realReplies, lang);
  const fb = features(cloneReplies, lang);
  const g = GROUPS[lang] ?? GROUPS.zh;
  return { length: groupScore(fa, fb, g.length), writing: groupScore(fa, fb, g.writing) };
}

/** 用词：两组文字的词频余弦相似度。中文用单字 + 二字组，英文用小写单词。 */
export function vocabScore(realReplies, cloneReplies) {
  const bag = (texts) => {
    const m = new Map();
    for (const t of texts) {
      const s = String(t).toLowerCase();
      for (const w of s.match(/[a-z]+(?:'[a-z]+)?/g) ?? []) m.set(w, (m.get(w) ?? 0) + 1);
      for (const run of s.match(/[㐀-鿿]+/g) ?? []) {
        for (let i = 0; i < run.length; i++) {
          m.set(run[i], (m.get(run[i]) ?? 0) + 1);
          if (i + 1 < run.length) m.set(run.slice(i, i + 2), (m.get(run.slice(i, i + 2)) ?? 0) + 1);
        }
      }
      for (const e of s.match(/\p{Extended_Pictographic}|\[[一-龥a-z]{1,6}\]/gu) ?? []) m.set(e, (m.get(e) ?? 0) + 1);
    }
    return m;
  };
  const a = bag(realReplies);
  const b = bag(cloneReplies);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [k, v] of a) {
    na += v * v;
    if (b.has(k)) dot += v * b.get(k);
  }
  for (const v of b.values()) nb += v * v;
  return na && nb ? Math.round((dot / Math.sqrt(na * nb)) * 100) : 0;
}

// AI 腔：真人发微信几乎不会这么说
export const AI_TONE = {
  zh: [
    /我(能|可以|非常|完全)?理解你(的感受|的心情)?/, /希望(这|以上|这些)?(对你|能)?(有所)?帮助/, /作为一个?(AI|人工智能|语言模型|朋友)/i, /有什么(我)?(可以|能)帮(你|到你|忙)的?/,
    /听起来你/, /首先[，,].{0,30}其次/, /总(的来说|而言之)/, /(如果你)?需要(的话)?[，,]?(随时|可以)(告诉|找)我/, /别担心[，,]一切都会好起来/, /这(确实|真的)是一个/, /我在这里(陪着|支持)你/,
    /值得(注意|一提)的是/, /^\s*[-*•]\s/m, /\*\*[^*]+\*\*/, /^#{1,6}\s/m,
  ],
  en: [
    /\bI (completely |totally |really )?understand (how you feel|your feelings)\b/i, /\bI hope (this|that) helps\b/i, /\bas an AI\b/i, /\blanguage model\b/i, /\blet me know if (you need|there's)\b/i,
    /\bit sounds like you('re| are)\b/i, /\bthat sounds (really )?(tough|hard|difficult|challenging)\b/i, /\bI'm here for you\b/i, /\bit's (important|essential) to\b/i, /\bfeel free to\b/i,
    /\b(great|good) question\b/i, /\babsolutely[!.]/i, /\bcertainly[!.]/i, /\bhere('s| is) (a|an|the|some)\b.*:/i, /\bremember that\b/i, /\bin conclusion\b/i, /—/, /^\s*[-*•]\s/m, /\*\*[^*]+\*\*/, /^#{1,6}\s/m,
  ],
};

/** 一条回复里命中的 AI 腔。 */
export function aiToneHits(text, lang = "zh") {
  const list = [...(AI_TONE[lang] ?? AI_TONE.zh), ...(lang === "zh" ? [] : [])];
  return list.filter((re) => re.test(text)).map((re) => re.source);
}

/** 语言不对：英文聊天里冒出中文，或中文聊天几乎全是英文。 */
export function wrongLanguage(text, lang) {
  if (lang === "en") return CJK.test(text);
  const zh = [...text].filter((c) => CJK.test(c)).length;
  const en = (text.match(LATIN_WORD) ?? []).join("").length;
  return zh === 0 && en > 6;
}

/** 两组数的分布差距（KS 统计量，0 = 一样，1 = 完全不重叠）。 */
export function ks(a, b) {
  if (!a.length || !b.length) return null;
  const x = [...a].sort((p, q) => p - q);
  const y = [...b].sort((p, q) => p - q);
  const all = [...new Set([...x, ...y])].sort((p, q) => p - q);
  let d = 0;
  let i = 0;
  let j = 0;
  for (const v of all) {
    while (i < x.length && x[i] <= v) i++;
    while (j < y.length && y[j] <= v) j++;
    d = Math.max(d, Math.abs(i / x.length - j / y.length));
  }
  return d;
}

export const median = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

export const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
