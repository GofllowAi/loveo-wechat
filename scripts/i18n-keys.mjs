// 收集界面上要翻译的全部词条（简体中文原文）。
//   node scripts/i18n-keys.mjs            列出全部词条
//   node scripts/i18n-keys.mjs --missing  列出各语言缺的词条
// 测试（test/i18n.test.js）也用它检查每种语言都翻全了。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HAN = /[㐀-鿿]/;
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const STR = String.raw`"((?:[^"\\]|\\.)*)"`;
const unq = (s) => JSON.parse(`"${s}"`);

function calls(src, fn) {
  const out = [];
  for (const m of src.matchAll(new RegExp(String.raw`(?<![\w.$])${fn}\(\s*${STR}`, "g"))) out.push(unq(m[1]));
  return out;
}
function fields(src, names) {
  const out = [];
  for (const m of src.matchAll(new RegExp(String.raw`\b(?:${names})\s*:\s*${STR}`, "g"))) if (HAN.test(m[1])) out.push(unq(m[1]));
  return out;
}

/** 页面里写死在 HTML 中的文字：文本、几个属性、data-i18n 整段。 */
function staticHtml(html) {
  const body = html.slice(html.indexOf("<body"), html.indexOf("<script>"));
  const out = [];
  const decode = (s) => s.replace(/&#10;/g, "\n").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
  for (const m of body.matchAll(/<(\w+)[^>]*\sdata-i18n[^>]*>([\s\S]*?)<\/\1>/g)) out.push(m[2].trim());
  const plain = body.replace(/<(\w+)[^>]*\sdata-i18n[^>]*>[\s\S]*?<\/\1>/g, "");
  for (const m of plain.matchAll(/>([^<>]+)</g)) {
    const t = decode(m[1]).trim();
    if (HAN.test(t) || t === "TA") out.push(t);
  }
  for (const m of plain.matchAll(/\s(?:placeholder|aria-label|title|data-title)="([^"]*)"/g)) {
    const t = decode(m[1]);
    if (HAN.test(t)) out.push(t);
  }
  return out;
}

export function collectKeys() {
  const keys = new Set();
  const add = (list) => list.forEach((k) => k && keys.add(k));
  const html = read("src/web/index.html");
  add(staticHtml(html));
  add(calls(html.slice(html.indexOf("<script>")), "T"));
  add(["TA"]);
  // 服务端：tr("…")
  const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".js") ? [path.join(dir, e.name)] : []));
  for (const f of [...walk("src"), "bin/niannian.js"]) add(calls(read(f), "tr"));
  // 命令行的帮助是一整段模板字符串，单独收
  const help = /const HELP_TEXT = `([\s\S]*?)`;/.exec(read("bin/niannian.js"));
  if (help) add([help[1]]);
  // 习惯统计：t("…") 既写提示词又上设置台
  const style = read("src/importer/style.js");
  add(calls(style, "t"));
  add(calls(read("src/stickers.js"), "t"));
  add([...style.matchAll(/\["\w+", "([^"]+)", \d+, \d+\]/g)].map((m) => m[1])); // BANDS：深夜 / 上午…
  // 服务端给页面的固定说法（页面用 TX() 翻译）
  add(fields(read("src/brain.js"), "label|hint"));
  add(fields(read("src/mind.js"), "label|name"));
  add(["平静", "在忙（抽空回消息）"]);
  add(["称呼", "生日", "所在城市", "职业"]); // 档案里常见的键：模型写的，页面用 TX() 翻译
  add(fields(read("src/providers.js"), "label"));
  add(fields(read("src/importer/index.js"), "label")); // 整合进度的步骤名
  add(["；"]);
  add(fields(read("src/importer/parse.js"), "format"));
  return [...keys].sort();
}

/** 一个词条里的占位符（{name}），翻译要原样保留。 */
export const placeholders = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

if (fileURLToPath(import.meta.url) === path.resolve(process.argv[1] ?? "")) {
  const keys = collectKeys();
  if (process.argv.includes("--missing")) {
    const dir = path.join(ROOT, "src/i18n/locales");
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
      const dict = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      const missing = keys.filter((k) => !(k in dict));
      console.log(`${f}: 缺 ${missing.length} 条`);
      if (process.argv.includes("--list")) for (const k of missing) console.log("  " + JSON.stringify(k));
    }
  } else {
    console.log(JSON.stringify(keys, null, 1));
    console.error(`共 ${keys.length} 条`);
  }
}
