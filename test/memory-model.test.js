import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Memory, emotionOf, initialStability, retrievability, strengthen } from "../src/memory.js";
import { defaultState, rhythmAt } from "../src/mind.js";
import { decideProactive } from "../src/proactive.js";
import { buildVolatileSystem } from "../src/prompt.js";
import { Store } from "../src/store.js";
import { DAY, HOUR, MINUTE } from "../src/util/time.js";
import { TZ, at, makeEngine, persona, testConfig } from "./helpers.js";

function setup(start = at("2026-11-14 20:00")) {
  const clock = { t: start };
  const store = new Store(":memory:");
  const memory = new Memory({ store, now: () => clock.t, tz: TZ });
  return { clock, store, memory };
}
const FILLER = ["对方在一家游戏公司做策划", "对方不吃香菜", "对方的妹妹今年高考", "对方周末常去爬山", "对方最近在学吉他", "对方喜欢喝冰美式", "对方的老家在青岛", "对方讨厌下雨天"];

test("遗忘曲线：越久不想越模糊；情绪强烈的事忘得慢", () => {
  const now = at("2026-11-14 20:00");
  const calm = { importance: 5, arousal: 0, created_at: now };
  const vivid = { importance: 5, arousal: 0.9, created_at: now };
  assert.equal(retrievability(calm, now), 1);
  assert.ok(retrievability(calm, now + 3 * DAY) > retrievability(calm, now + 30 * DAY));
  assert.ok(retrievability(vivid, now + 30 * DAY) > retrievability(calm, now + 30 * DAY));
  assert.ok(initialStability(8, 0.8) > initialStability(5, 0));
});

test("间隔效应：快忘了的时候想起一次，比刚记住就重复记得更牢", () => {
  const S = 5;
  assert.ok(strengthen(S, 0.2) > strengthen(S, 0.9));
  assert.ok(strengthen(S, 0.9) > S);
});

test("情绪标记：从文字里估出开心/难过和强烈程度", () => {
  assert.ok(emotionOf("我们第一次一起看海，好开心！").valence > 0.4);
  assert.ok(emotionOf("我们第一次一起看海，好开心！").arousal > 0.5);
  assert.ok(emotionOf("吵架了，委屈得哭了").valence < -0.4);
  assert.ok(emotionOf("对方喜欢喝冰美式").arousal < 0.3);
});

test("回忆：想起一次会变牢；很久没想起的会标成「记不太清」，提示词里让 TA 说得不那么肯定", async () => {
  const { memory, store, clock } = setup();
  for (const content of FILLER) await memory.add("u", { content });
  const { id } = await memory.add("u", { content: "对方养了一只白色小猫叫年糕", importance: 5 });
  const S0 = store.getMemory(id).stability;
  await memory.recall("u", "年糕");
  assert.ok(store.getMemory(id).stability > S0);

  clock.t += 200 * DAY;
  const [hit] = await memory.recall("u", "年糕最近怎么样", { k: 3, touch: false });
  assert.equal(hit.fuzzy, true);
  assert.ok(hit.R < 0.35);
  const p = persona();
  const text = buildVolatileSystem({ persona: p, state: defaultState(clock.t, p), rhythm: rhythmAt(p, clock.t, TZ), now: clock.t, tz: TZ, userLabel: "阿伦", profile: [], diary: [], followups: [], life: [], gapMs: 0, memories: [hit] });
  assert.match(text, /记不太清了）对方养了一只白色小猫叫年糕/);
  assert.match(text, /说起来要带点不确定/);
});

test("心情一致：难过的时候，更容易想起难过的事", async () => {
  const { memory } = setup();
  for (const content of FILLER) await memory.add("u", { content });
  await memory.add("u", { content: "下雨那天我们在公园散步，很开心", valence: 0.7, arousal: 0.3 });
  await memory.add("u", { content: "下雨那天我们在公园吵了一架，很难过", valence: -0.7, arousal: 0.3 });
  const sad = await memory.recall("u", "下雨天公园", { k: 1, touch: false, mood: -0.7 });
  const happy = await memory.recall("u", "下雨天公园", { k: 1, touch: false, mood: 0.7 });
  assert.match(sad[0].content, /吵了一架/);
  assert.match(happy[0].content, /很开心/);
});

test("启动效应：刚想起过的事，接下来更容易再想起", async () => {
  const { memory, clock } = setup();
  for (const content of FILLER) await memory.add("u", { content });
  await memory.add("u", { content: "对方周三去上海出差" });
  await memory.add("u", { content: "对方周四去杭州出差" });
  await memory.recall("u", "杭州");
  clock.t += 5 * MINUTE;
  const [first] = await memory.recall("u", "出差", { k: 1, touch: false });
  assert.match(first.content, /杭州/);
});

test("睡眠巩固：回放重要的事、把相关经历归纳成一条认识、修剪长期不用的弱连接", async () => {
  const { memory, store, clock } = setup();
  const ids = [];
  for (const content of ["对方周一加班到十点", "对方周三又加班到很晚", "对方周五加班没吃晚饭"]) ids.push((await memory.add("u", { content, kind: "event", importance: 7 })).id);
  const lone = await memory.add("u", { content: "对方喜欢喝冰美式", kind: "preference" });
  const other = await memory.add("u", { content: "对方周末常去爬山", kind: "fact" });
  store.linkMemories("u", lone.id, other.id, 0.1, "assoc", clock.t - 60 * DAY);
  const S0 = store.getMemory(ids[0]).stability;
  const llm = { chat: async ({ messages }) => ({ text: /加班/.test(messages[0].content) ? "对方工作很忙，经常加班到很晚" : "[SKIP]" }) };
  const report = await memory.consolidate("u", { llm, personaName: "小雨", userLabel: "阿伦" });
  assert.equal(report.schemas.length, 1);
  assert.equal(report.schemas[0].content, "对方工作很忙，经常加班到很晚");
  const schema = store.getMemory(report.schemas[0].id);
  assert.equal(schema.layer, "semantic");
  assert.equal(schema.source, "consolidation");
  assert.ok(store.linksOf(schema.id).filter((l) => l.kind === "schema").length === 3);
  assert.ok(ids.every((id) => store.getMemory(id).consolidated_at));
  assert.ok(store.getMemory(ids[0]).stability > S0); // 重要的事被回放
  assert.equal(report.weakened + report.pruned, 1); // 60 天没用的弱连接被削弱
  // 已经归纳过的不会再归纳
  assert.equal((await memory.consolidate("u", { llm })).schemas.length, 0);
  assert.equal(memory.systems("u").semantic, 3);
});

test("TA 睡着时自动整理记忆；「此刻」里能看到工作记忆和上次睡眠的结果", async () => {
  const { engine, clock } = makeEngine({ cfg: testConfig() });
  for (const content of ["对方周一加班到十点", "对方周三又加班到很晚", "对方周五加班没吃晚饭"]) await engine.memory.add("u", { content, kind: "event", importance: 7 });
  await engine.replyOnce("u", "今天又加班了");
  const mind = engine.mindState("u");
  assert.ok(mind.working.length >= 1 && mind.working.every((w) => w.content));
  assert.equal(mind.memory.episodic, 3);
  clock.t = at("2026-11-15 03:00"); // 小念 00:30 睡、09:00 起
  await engine.tick();
  await engine.idle();
  const after = engine.mindState("u");
  assert.ok(after.lastSleep && after.lastSleep.at === clock.t);
  assert.equal(after.memory.semantic, 1); // 演示模型归纳出一条
  await engine.tick(); // 同一晚不会再整理
  assert.equal(engine.mindState("u").lastSleep.at, after.lastSleep.at);
  await engine.stop();
});

test("自发回忆：纪念日那天，TA 会突然想起并主动提起", async () => {
  const { memory, clock } = setup(at("2026-05-20 15:00"));
  await memory.add("u", { content: "我们第一次一起去看海", kind: "event", importance: 8, date: "2025-05-20" });
  const { store } = memory;
  store.updateMemory(1, { created_at: at("2025-05-20 20:00"), last_used_at: at("2025-06-01 12:00") });
  const pick = memory.pickReminiscence("u", () => 0);
  assert.equal(pick.why, "anniversary");
  const p = persona();
  const now = clock.t;
  const state = { ...defaultState(now, p), lastUserAt: now - 5 * HOUR };
  const d = decideProactive({ state, now, tz: TZ, persona: p, cfg: testConfig().proactive, rhythm: { state: "free", label: "" }, reminisce: pick, rng: () => 0 });
  assert.equal(d.trigger, "reminisce");
  assert.match(d.reason, /纪念日.*第一次一起去看海/);
});

test("旧数据库：打开时自动补上新的记忆字段，原有记忆不丢", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-mig-"));
  const file = path.join(dir, "data.db");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE memories(id INTEGER PRIMARY KEY AUTOINCREMENT, peer TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'fact', content TEXT NOT NULL,
    importance REAL NOT NULL DEFAULT 5, event_date TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER,
    use_count INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'auto', superseded_by INTEGER, embedding BLOB)`);
  old.prepare("INSERT INTO memories(peer, content, created_at, updated_at) VALUES ('u', '对方不吃香菜', 1, 1)").run();
  old.close();
  const store = new Store(file);
  const [m] = store.listMemories("u");
  assert.equal(m.content, "对方不吃香菜");
  assert.ok("stability" in m && "arousal" in m && "layer" in m);
  assert.ok(m.stability >= 30); // 旧记忆补上宽松的稳定度，不会一升级就"记不清"
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
