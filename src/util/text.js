// 文本工具：面向中文的分词（英文按词、汉字按单字 + 相邻二字组），供记忆检索和去重使用。

const TOKEN_RE = /[a-z0-9_]+|[㐀-䶿一-鿿]+/g;

// 单独出现时没有区分度的高频字：不作为"单字"词项（它们参与的二字组仍然保留）。
// 这样"猫""狗""妈"这类单字名词还能命中，而"天""今""的"不会把无关记忆带进来。
export const STOP_CHARS = new Set(
  "的一是不了人我在有他这为之大来以个中上们到说和地也子时道出而要于就下得可你年生自会那后能对着事其里所去行过家十用发天如然作方成者多日都三小二无同么经当起与好看进种将还分此前面又定见只主没从很吧吗呢啊哦嗯啦哈呀嘛她它您今明昨月号点些最太再才把被给让跟向比更真想做已正别每各几两四五六七八九零什怎样因但或且虽并即便若及等却则仅总全整半双第某另该次回般约近刚啥哪谁挺较",
);

// 太常见、几乎不带意思的二字组：不作为检索词项
export const STOP_BIGRAMS = new Set(
  "我们 你们 他们 她们 什么 怎么 这个 那个 一个 没有 不是 就是 还是 可以 知道 时候 现在 今天 明天 昨天 最近 自己 然后 因为 所以 但是 如果 已经 觉得 感觉 一下 一点 有点 真的 这么 那么 一起 还有 我的 你的 他的 她的 是不 不要 要不 的话 了吗 了吧 我也 你也 也是 都是 好吗 还好 怎样 这样 那样 不过 而且 或者 其实 可能 应该 还是 一直 一样 东西 时间 事情 问题 吗吗 是的 对的 好的".split(" "),
);

/** 词项是不是汉字单字（检索时权重低于二字组）。 */
export function isCjkUnigram(term) {
  return term.length === 1 && term.charCodeAt(0) >= 0x3400;
}

// 英文里几乎每句都有的词：检索时只算一点点（不然 "are you ok" 会因为 you、are 匹配到一堆不相干的片段）
const EN_STOP = new Set(
  "a an the and or but if so to of in on at for with from by about as is am are was were be been do does did have has had i me my you your u ur he him his she her it its we us our they them their this that these those there here what which who when where why how all any some no not just very too also only then than now up out can will would should could get got go going know think like yeah yes ok okay oh s t m ll re ve d don im".split(" "),
);

/** 检索时这个词项算几分：汉字单字和英文常用词是弱证据。 */
export function termWeight(term, cjkUnigram = 0.5) {
  if (isCjkUnigram(term)) return cjkUnigram;
  return EN_STOP.has(term) ? 0.3 : 1;
}

export function tokenize(text) {
  const out = [];
  const s = String(text ?? "").toLowerCase();
  for (const m of s.matchAll(TOKEN_RE)) {
    const w = m[0];
    if (w.charCodeAt(0) < 0x3400) {
      out.push(w);
      continue;
    }
    for (let i = 0; i < w.length; i++) {
      if (!STOP_CHARS.has(w[i])) out.push(w[i]);
      if (i + 1 < w.length) {
        const bi = w.slice(i, i + 2);
        if (!STOP_BIGRAMS.has(bi)) out.push(bi);
      }
    }
  }
  return out;
}

/** 词频表 + 长度，BM25 用。 */
export function termStats(text) {
  const tf = new Map();
  let len = 0;
  for (const t of tokenize(text)) {
    tf.set(t, (tf.get(t) ?? 0) + 1);
    len++;
  }
  return { tf, len, set: new Set(tf.keys()) };
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const t of small) if (big.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

export function cosine(a, b) {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

/** 按"字"计数（emoji、汉字都算 1）。 */
export function charLen(s) {
  return [...String(s ?? "")].length;
}

/** 英文等拉丁字母的词数（数字算一个词）。 */
export function wordCount(s) {
  return (String(s).match(/[A-Za-zÀ-ɏ]+(?:'[A-Za-z]+)?|\d+/g) ?? []).length;
}

export function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function truncate(s, max) {
  const chars = [...String(s ?? "")];
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max).join("")}…`;
}
