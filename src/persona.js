// 人设 = 一个 Markdown 文件：开头的 front matter 写结构化信息（作息、打字速度等），正文自由发挥。
import fs from "node:fs";
import path from "node:path";

function parseValue(raw) {
  const s = raw.trim();
  if (/^\[.*\]$/.test(s)) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    }
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === "true") return true;
  if (s === "false") return false;
  return s.replace(/^["']|["']$/g, "");
}

export function parsePersona(text, fallbackName = "小念") {
  const meta = {};
  let body = String(text);
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(body);
  if (m) {
    body = m[2];
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_]\w*)\s*:\s*(.*)$/.exec(line.trim());
      if (kv) meta[kv[1]] = parseValue(kv[2]);
    }
  }
  return {
    name: String(meta.name ?? fallbackName),
    gender: meta.gender ?? "",
    age: meta.age ?? "",
    birthday: meta.birthday ?? "",
    occupation: meta.occupation ?? "",
    city: meta.city ?? "",
    relationship: meta.relationship ?? "刚认识不久的朋友",
    wake: String(meta.wake ?? "08:00"),
    sleep: String(meta.sleep ?? "23:30"),
    busy: Array.isArray(meta.busy) ? meta.busy.map(String) : [],
    busyOnWeekend: meta.busyOnWeekend === true,
    busyLabel: meta.busyLabel ?? "",
    typingCps: Number(meta.typingCps) > 0 ? Number(meta.typingCps) : 5.5,
    intimacy: Number.isFinite(Number(meta.intimacy)) ? Number(meta.intimacy) : 15,
    body: body.trim(),
  };
}

export function loadPersona(file) {
  return { ...parsePersona(fs.readFileSync(file, "utf8"), path.basename(file, path.extname(file))), file };
}

/** 人设的"名片"部分，拼进系统提示词。 */
export function personaCard(p) {
  const facts = [
    p.gender && `性别：${p.gender}`,
    p.age && `年龄：${p.age}`,
    p.birthday && `生日：${p.birthday}`,
    p.occupation && `职业：${p.occupation}`,
    p.city && `所在城市：${p.city}`,
    `作息：一般 ${p.wake} 起床，${p.sleep} 睡觉${p.busy.length ? `；${p.busyOnWeekend ? "每天" : "工作日"} ${p.busy.join("、")} 比较忙` : ""}`,
  ].filter(Boolean);
  return `${facts.join("\n")}\n\n${p.body}`;
}
