// 杂项：可注入的随机数、可中断的 sleep、日志、宽松 JSON 解析。

/** 可复现的伪随机数（测试用）；生产默认 Math.random。 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** sleep，可被 AbortSignal 提前结束（不抛错，调用方自己检查 signal.aborted）。 */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function createLogger(scope = "niannian", { debug = !!process.env.NIANNIAN_DEBUG, sink = console } = {}) {
  const stamp = () => new Date().toISOString().slice(11, 19);
  const line = (level, args) => [`${stamp()} [${scope}] ${level}`, ...args];
  return {
    debug: (...a) => debug && sink.error(...line("·", a)),
    info: (...a) => sink.error(...line("-", a)),
    warn: (...a) => sink.error(...line("!", a)),
    error: (...a) => sink.error(...line("✗", a)),
    child: (name) => createLogger(`${scope}:${name}`, { debug, sink }),
  };
}

export const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silentLogger };

/** 从模型输出里抠出第一段 JSON（容忍 ```json 围栏、前后废话、尾逗号）。失败返回 null。 */
export function extractJson(text) {
  const s = String(text ?? "");
  const start = s.search(/[{[]/);
  if (start < 0) return null;
  const open = s[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) {
      const raw = s.slice(start, i + 1);
      try {
        return JSON.parse(raw);
      } catch {
        try {
          return JSON.parse(raw.replace(/,\s*([}\]])/g, "$1"));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function asArray(x) {
  return Array.isArray(x) ? x : [];
}

/** 让模型用聊天记录本身的语言写东西（人设、记忆、日记、心里话），不管设置台是什么语言。 */
export const SAME_LANG = "写出来的内容用聊天记录里两人平时用的语言（中文记录写中文，英文记录写英文，日文记录写日文，依此类推）；JSON 的键名保持原样。";

// 只有上面那一句时，提示词通篇是中文，有的模型（比如 deepseek-flash）还是会用中文写英文聊天的记忆。
// 所以先认出聊天记录是什么语言，非中文时把语言点名、放在最后一条消息末尾（离输出最近）。
const LANG_NAMES = { en: "英文", ja: "日文", ko: "韩文", es: "西班牙文", fr: "法文", de: "德文", pt: "葡萄牙文", ru: "俄文", it: "意大利文", vi: "越南文", th: "泰文", id: "印尼文" };
const LATIN_WORDS = {
  en: /\b(the|you|and|i'm|what|just|that|it's|don't|my)\b/g,
  es: /\b(que|el|los|las|estoy|pero|por|qué|muy|está)\b/g,
  fr: /\b(je|tu|le|les|est|pas|c'est|une|vous|mais)\b/g,
  de: /\b(ich|du|und|nicht|das|ist|ein|mit|auch|bin)\b/g,
  pt: /\b(você|não|que|eu|está|uma|muito|tô|isso|bem)\b/g,
  it: /\b(che|non|sono|io|il|della|anche|ciao|perché|molto)\b/g,
  id: /\b(aku|kamu|yang|tidak|ini|itu|sudah|dan|mau|nggak)\b/g,
};

/** 认出一堆聊天消息主要是什么语言：zh / ja / ko / th / ru / vi / en / es …；看不出来返回 ""。 */
export function detectLang(texts) {
  const s = (Array.isArray(texts) ? texts : [texts]).join("\n").slice(0, 40000);
  const count = (re) => (s.match(re) ?? []).length;
  const kana = count(/[\u3040-\u30ff]/g);
  const han = count(/[\u3400-\u9fff]/g);
  const hangul = count(/[\uac00-\ud7af]/g);
  const thai = count(/[\u0e00-\u0e7f]/g);
  const cyr = count(/[\u0400-\u04ff]/g);
  const latin = count(/[A-Za-z\u00c0-\u024f]/g);
  const total = kana + han + hangul + thai + cyr + latin;
  if (!total) return "";
  if (kana > total * 0.05) return "ja";
  const [top] = [["zh", han], ["ko", hangul], ["th", thai], ["ru", cyr], ["latin", latin]].sort((a, b) => b[1] - a[1]);
  if (top[0] !== "latin") return top[0];
  if (count(/[ơưđăạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/gi) > latin * 0.02) return "vi";
  const lower = s.toLowerCase();
  const [best] = Object.entries(LATIN_WORDS).map(([k, re]) => [k, (lower.match(re) ?? []).length]).sort((a, b) => b[1] - a[1]);
  return best[1] ? best[0] : "en";
}

/** 非中文聊天时接在最后一条消息后面的一句：点名用哪种语言写。中文或看不出来时是空串。 */
export function langDirective(lang) {
  const name = LANG_NAMES[lang];
  return name ? `（这份聊天记录是${name}的：下面要写的所有内容都用${name}写，除了 JSON 的键名，一个中文字也别写。）` : "";
}

/** 包一层模型：每次请求都在最后一条用户消息末尾加上 langDirective。中文聊天原样返回。 */
export function inLang(llm, lang) {
  const note = langDirective(lang);
  if (!note || !llm) return llm;
  return {
    ...llm,
    chat(req) {
      const messages = [...(req.messages ?? [])];
      const i = messages.findLastIndex((m) => m.role === "user");
      if (i >= 0) messages[i] = { ...messages[i], content: `${messages[i].content}\n\n${note}` };
      return llm.chat({ ...req, messages });
    },
  };
}
