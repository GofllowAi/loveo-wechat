// 界面语言：设置台、服务端提示、微信里的指令回复、桌面外壳共用一套。
// 词条以简体中文原文为键（代码里写的就是中文），每种语言一个 JSON 文件：locales/<语言>.json。
// 缺的词条先退回英文，再退回中文原文。占位符写成 {name}，翻译时原样保留。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "locales");

/** 支持的语言：code 是 BCP 47 标签，name 是这种语言自己的写法（菜单里给用户看）。 */
export const LANGS = [
  { code: "zh-CN", name: "简体中文" },
  { code: "en", name: "English" },
  { code: "zh-TW", name: "繁體中文" },
  { code: "ja", name: "日本語" },
  { code: "ko", name: "한국어" },
  { code: "es", name: "Español" },
  { code: "fr", name: "Français" },
  { code: "de", name: "Deutsch" },
  { code: "pt", name: "Português" },
  { code: "ru", name: "Русский" },
  { code: "it", name: "Italiano" },
  { code: "vi", name: "Tiếng Việt" },
  { code: "th", name: "ไทย" },
  { code: "id", name: "Bahasa Indonesia" },
];
export const DEFAULT_LANG = "zh-CN"; // 没设置过就用简体中文
const SOURCE_LANG = "zh-CN";

/** 任意语言标签 → 支持的语言（空 → 默认简体中文；zh-Hant / zh-HK → zh-TW，pt-BR → pt；认不出的外语 → 英文）。 */
export function normLang(tag) {
  const s = String(tag ?? "").trim().replace(/_/g, "-").toLowerCase();
  if (!s) return DEFAULT_LANG;
  if (s.startsWith("zh")) return /hant|tw|hk|mo/.test(s) ? "zh-TW" : "zh-CN";
  const exact = LANGS.find((l) => l.code.toLowerCase() === s);
  if (exact) return exact.code;
  const base = s.split("-")[0];
  return LANGS.find((l) => l.code.toLowerCase() === base)?.code ?? "en";
}

const cache = new Map();
/** 一种语言的词条表（不含退回）。 */
export function rawDict(lang) {
  lang = normLang(lang);
  if (lang === SOURCE_LANG) return {};
  if (!cache.has(lang)) {
    let dict = {};
    try {
      dict = JSON.parse(fs.readFileSync(path.join(DIR, `${lang}.json`), "utf8"));
    } catch {}
    cache.set(lang, dict);
  }
  return cache.get(lang);
}

/** 给页面用的完整词条表：这种语言 + 缺的用英文补上。 */
export function dictFor(lang) {
  lang = normLang(lang);
  if (lang === SOURCE_LANG) return {};
  return lang === "en" ? rawDict("en") : { ...rawDict("en"), ...rawDict(lang) };
}

/** 把 {name} 换成 vars 里的值；vars 是数组时按 {0} {1} 换。 */
export function fill(text, vars) {
  if (!vars) return text;
  return String(text).replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined || vars[k] === null ? m : String(vars[k])));
}

/** 指定语言翻译一句。 */
export function translate(lang, key, vars) {
  lang = normLang(lang);
  const text = lang === SOURCE_LANG ? key : (rawDict(lang)[key] ?? rawDict("en")[key] ?? key);
  return fill(text, vars);
}

// 当前语言：用户在设置台里选的（config.json 的 ui.lang），整个进程共用一个。
let current = DEFAULT_LANG;
export const getLang = () => current;
export function setLang(lang) {
  current = normLang(lang);
  return current;
}

/** 按当前语言翻译一句。键是简体中文原文。 */
export const tr = (key, vars) => translate(current, key, vars);
