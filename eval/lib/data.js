// 测评数据：公开的真人语料（NUS SMS，只放在本机缓存目录，不进仓库）。
// 每个角色统一成 { id, set, lang, tz, target, me, relation, messages, holdout }。
import fs from "node:fs";
import { parseTime } from "../../src/importer/parse.js";

const HOUR = 3_600_000;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => (e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e] ?? m)));

/**
 * NUS SMS 语料（新加坡国立大学，真人自愿捐出、已去标识）：只有发信人一方。
 * 挑同一个人发给同一个人、带时间的消息最多的几组，每组取最近 max 条，当成一个"只看得到 TA"的聊天。
 */
export function loadNus(file, lang, { pairs = 3, max = 600, minTimed = 300 } = {}) {
  if (!fs.existsSync(file)) return [];
  const xml = fs.readFileSync(file, "utf8");
  const groups = new Map();
  for (const m of xml.matchAll(/<message id="\d+">([\s\S]*?)<\/message>/g)) {
    const body = m[1];
    const text = decode(/<text>([\s\S]*?)<\/text>/.exec(body)?.[1] ?? "").trim();
    const src = /<srcNumber>(.*?)<\/srcNumber>/.exec(body)?.[1];
    const dest = /<destNumber>(.*?)<\/destNumber>/.exec(body)?.[1];
    const time = /<messageProfile[^>]*time="(\d{4})\.(\d{1,2})\.(\d{1,2}) (\d{1,2}):(\d{2})"/.exec(body);
    if (!text || !src || !dest || dest === "unknown" || !time) continue;
    const ts = parseTime(`${time[1]}-${time[2].padStart(2, "0")}-${time[3].padStart(2, "0")} ${time[4].padStart(2, "0")}:${time[5]}`, "Asia/Singapore");
    if (!ts) continue;
    const key = `${src}>${dest}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ sender: "A", self: false, text, ts, type: "text" });
  }
  return [...groups.values()]
    .filter((g) => g.length >= minTimed)
    .sort((a, b) => b.length - a.length)
    .slice(0, pairs)
    .map((g, i) => {
      g.sort((a, b) => a.ts - b.ts);
      const dedup = g.filter((m, j) => j === 0 || m.text !== g[j - 1].text || m.ts !== g[j - 1].ts);
      return { id: `nus-${lang}-${i + 1}`, set: "nus", lang, tz: "Asia/Singapore", target: "A", me: "B", relation: lang === "zh" ? "经常发短信的熟人（具体关系不知道）" : "someone they text a lot (relationship unknown)", messages: dedup.slice(-max), holdout: 0.2 };
    });
}

/** 按时间切开：前面导入，后面留作考题。切点挪到一段聊天的开头（隔了 3 小时以上），不把一段对话切成两半。 */
export function splitByTime(messages, holdout = 0.2) {
  let i = Math.floor(messages.length * (1 - holdout));
  while (i < messages.length && i > 0 && messages[i].ts - messages[i - 1].ts < 3 * HOUR) i++;
  return { train: messages.slice(0, i), test: messages.slice(i), cutoff: messages[i]?.ts ?? Infinity };
}
