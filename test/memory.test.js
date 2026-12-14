import assert from "node:assert/strict";
import { test } from "node:test";
import { createMockLlm } from "../src/llm/mock.js";
import { Memory } from "../src/memory.js";
import { Store } from "../src/store.js";
import { DAY } from "../src/util/time.js";
import { TZ, at } from "./helpers.js";

function setup(start = at("2026-11-14 20:00")) {
  const clock = { t: start };
  const store = new Store(":memory:");
  const memory = new Memory({ store, now: () => clock.t, tz: TZ });
  return { clock, store, memory };
}

const FILLER = [
  "对方在一家游戏公司做策划",
  "对方不吃香菜",
  "对方的妹妹今年高考",
  "对方周末常去爬山",
  "对方最近在学吉他",
  "对方喜欢喝冰美式",
  "对方的老家在青岛",
  "对方讨厌下雨天",
];

test("写入：重复的记忆会合并而不是新增", async () => {
  const { memory, store } = setup();
  const a = await memory.add("u", { content: "对方养了一只猫叫年糕", importance: 5 });
  const b = await memory.add("u", { content: "对方养了一只猫，叫年糕", importance: 8 });
  assert.equal(b.merged, true);
  assert.equal(b.id, a.id);
  const all = store.listMemories("u");
  assert.equal(all.length, 1);
  assert.equal(all[0].importance, 8);
});

test("写入：supersedes 让旧事实退场但不删除", async () => {
  const { memory, store } = setup();
  const old = await memory.add("u", { content: "对方住在北京朝阳区" });
  await memory.add("u", { content: "对方上个月搬到了杭州西湖区", supersedes: [old.id] });
  assert.deepEqual(store.listMemories("u").map((m) => m.content), ["对方上个月搬到了杭州西湖区"]);
  assert.equal(store.listMemories("u", { includeSuperseded: true }).length, 2);
});

test("召回：相关的排前面，不相关的不进来", async () => {
  const { memory } = setup();
  for (const content of FILLER) await memory.add("u", { content });
  await memory.add("u", { content: "对方养了一只白色小猫叫年糕", importance: 7 });
  const hits = await memory.recall("u", "我家猫今天把花瓶打碎了", { k: 3 });
  assert.match(hits[0].content, /年糕/);
  assert.ok(!hits.some((h) => /高考|吉他/.test(h.content)), JSON.stringify(hits.map((h) => h.content)));
  assert.deepEqual(await memory.recall("u", "嗯嗯", { k: 3 }), []);
});

test("召回：用到的记忆会被强化（use_count / last_used_at）", async () => {
  const { memory, store } = setup();
  for (const content of FILLER) await memory.add("u", { content });
  const { id } = await memory.add("u", { content: "对方养了一只白色小猫叫年糕" });
  await memory.recall("u", "猫");
  assert.equal(store.getMemory(id).use_count, 1);
  await memory.recall("u", "猫", { touch: false });
  assert.equal(store.getMemory(id).use_count, 1);
});

test("召回：到日子的事不用提也会想起来", async () => {
  const { memory, clock } = setup();
  for (const content of FILLER) await memory.add("u", { content });
  await memory.add("u", { content: "对方 2026-11-20 要去上海出差", date: "2026-11-20", kind: "plan" });
  assert.ok(!(await memory.recall("u", "早", { k: 3 })).some((h) => /出差/.test(h.content)));
  clock.t = at("2026-11-20 09:00");
  assert.ok((await memory.recall("u", "早", { k: 3 })).some((h) => /出差/.test(h.content)));
});

test("召回：隔了一年，记忆还在", async () => {
  const { memory, clock } = setup();
  for (const content of FILLER) await memory.add("u", { content });
  await memory.add("u", { content: "对方养了一只白色小猫叫年糕" });
  clock.t += 400 * DAY;
  assert.match((await memory.recall("u", "你还记得我的猫吗", { k: 3 }))[0].content, /年糕/);
});

test("整理：从聊天里提炼档案、记忆和要惦记的事", async () => {
  const { memory, store, clock } = setup();
  const msgs = ["我叫阿伦", "我养了一只猫叫年糕", "我最喜欢吃糖炒栗子", "明天下午要去面试，有点紧张"].map((content, i) => ({ role: "user", content, ts: clock.t + i * 1000 }));
  const result = await memory.reflect("u", { llm: createMockLlm(), messages: msgs, personaName: "小念", userLabel: "对方" });
  assert.ok(result.added >= 3);
  assert.deepEqual(store.getProfile("u").map((p) => `${p.key}=${p.value}`), ["称呼=阿伦"]);
  const contents = store.listMemories("u").map((m) => m.content).join("|");
  assert.match(contents, /猫/);
  assert.match(contents, /糖炒栗子/);
  const [followup] = store.openFollowups("u");
  assert.match(followup.topic, /面试/);
  assert.equal(followup.due_at, at("2026-11-15 19:00"));
  // 同一段话再整理一遍，不会重复记
  await memory.reflect("u", { llm: createMockLlm(), messages: msgs, personaName: "小念", userLabel: "对方" });
  assert.equal(store.openFollowups("u").length, 1);
  assert.equal(store.listMemories("u").length, result.added);
});

test("整理：模型返回的不是 JSON 时安全跳过，并告诉引擎这批没整理成（下次再试）", async () => {
  const { memory, store, clock } = setup();
  const llm = { chat: async () => ({ text: "抱歉我不会" }) };
  const result = await memory.reflect("u", { llm, messages: [{ role: "user", content: "你好", ts: clock.t }], personaName: "小念", userLabel: "对方" });
  assert.deepEqual(result, { invalid: true });
  assert.equal(store.listMemories("u").length, 0);
});

test("向量检索：配置了 embedding 时语义相近也能召回", async () => {
  const { store, clock } = setup();
  // 假向量：按"宠物/食物"两个主题打分
  const embed = async (texts) => texts.map((t) => Float32Array.from([/猫|狗|宠物|毛孩子/.test(t) ? 1 : 0, /吃|喝|栗子|火锅/.test(t) ? 1 : 0, 0.05]));
  const memory = new Memory({ store, embedder: { embed }, now: () => clock.t, tz: TZ });
  for (const content of FILLER) await memory.add("u", { content });
  await memory.add("u", { content: "对方养了一只白色小猫叫年糕" });
  const hits = await memory.recall("u", "我家毛孩子又闯祸了", { k: 2 });
  assert.match(hits[0].content, /年糕/);
});
