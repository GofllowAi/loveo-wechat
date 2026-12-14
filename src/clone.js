// 角色（复刻的人）管理。每个角色一个目录：
//   ~/.niannian/clones/<id>/clone.json   人格档案、说话风格统计、代表性对话
//   ~/.niannian/clones/<id>/data.db      导入的聊天记录、真实对话语料、和你在微信上的聊天、记忆
// 没有聊天记录时也可以先用自带的预设角色（personas/*.md）体验。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./config.js";
import { loadPersona, personaCard } from "./persona.js";
import { phraseUse, renderCard } from "./brain.js";

export const PRESETS = [
  { id: "preset:xiaonian", file: "xiaonian.md", name: "小念", desc: "24 岁插画师，嘴硬心软（预设角色）" },
  { id: "preset:azhe", file: "azhe.md", name: "阿澈", desc: "27 岁咖啡店主，话少靠谱（预设角色）" },
];

export function clonesRoot(home) {
  return path.join(home, "clones");
}

export function cloneDir(home, id) {
  if (!/^[a-z0-9-]{4,40}$/i.test(id)) throw new Error(`角色 id 不合法：${id}`);
  return path.join(clonesRoot(home), id);
}

export function newCloneId() {
  return `c-${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
}

export function loadClone(home, id) {
  try {
    return { ...JSON.parse(fs.readFileSync(path.join(cloneDir(home, id), "clone.json"), "utf8")), id };
  } catch {
    return null;
  }
}

export function saveClone(home, clone) {
  const dir = cloneDir(home, clone.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "clone.json");
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(clone, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return clone;
}

export function deleteClone(home, id) {
  fs.rmSync(cloneDir(home, id), { recursive: true, force: true });
}

export function listClones(home) {
  let dirs = [];
  try {
    dirs = fs.readdirSync(clonesRoot(home));
  } catch {
    return [];
  }
  return dirs
    .map((id) => loadClone(home, id))
    .filter(Boolean)
    .map((c) => ({ id: c.id, name: c.name, relation: c.relation, messages: c.counts?.history ?? 0, updatedAt: c.updatedAt }))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

/**
 * 按已导入的聊天记录，算出 TA 的称呼和口头禅实际多常用（brain.js 的 phraseUse），记在角色上；
 * 档案是按人格自动生成的（没被用户手改过）就顺带重写一遍，给称呼和口头禅标上用量。导入、改人格、旧角色打开时都走这里。
 */
export function withPhraseUse(clone, history) {
  if (!clone.brain) return clone;
  const use = phraseUse(history.filter((m) => m.who === "ta" && (m.type ?? "text") === "text" && m.text).map((m) => m.text), clone.brain);
  const ways = [clone.name, clone.sourceName].filter(Boolean).flatMap((name) => [clone.meName || "对方", clone.meName].map((meName) => ({ name, meName, notes: clone.notes ?? "" })));
  const plain = ways.find((w) => renderCard(clone.brain, w) === clone.card);
  return { ...clone, phraseUse: use, card: plain ? renderCard(clone.brain, { ...plain, use }) : clone.card };
}

/** 角色 → 引擎用的人设对象。 */
export function personaFromClone(clone) {
  const style = clone.style ?? null;
  return {
    kind: "clone",
    id: clone.id,
    name: clone.name,
    relation: clone.relation || "很熟的人",
    card: clone.card || "",
    brain: clone.brain ?? null,
    phraseUse: clone.phraseUse ?? null,
    asOf: style?.span?.to ?? null, // 导入的聊天记录到哪天为止：人格档案写的是那时候的情况
    meName: clone.meName || "",
    userCall: clone.taCallsUser || "",
    style,
    anchors: clone.anchors ?? [],
    wake: style?.wake ?? "08:00",
    sleep: style?.sleep ?? "00:00",
    busy: [],
    busyOnWeekend: false,
    busyLabel: "",
    typingCps: 5.5,
    intimacy: 80,
    since: style?.span?.from ?? null,
    totalMessages: clone.counts?.history ?? 0,
  };
}

export function personaFromPreset(id) {
  const preset = PRESETS.find((p) => p.id === id) ?? PRESETS[0];
  const p = loadPersona(path.join(PROJECT_ROOT, "personas", preset.file));
  return { ...p, kind: "preset", id: preset.id, card: personaCard(p), meName: "", userCall: "", style: null, anchors: [], since: null, totalMessages: 0 };
}

/** 角色数据目录：预设角色共用 presets/<名字>，复刻角色用自己的目录。 */
export function dataDirFor(home, id) {
  if (String(id).startsWith("preset:")) return path.join(home, "presets", id.slice("preset:".length));
  return cloneDir(home, id);
}
