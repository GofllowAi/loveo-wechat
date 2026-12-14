import assert from "node:assert/strict";
import { test } from "node:test";
import { Memory } from "../src/memory.js";
import { Store } from "../src/store.js";
import { TZ, at } from "./helpers.js";

function setup(entities = []) {
  const clock = { t: at("2026-11-14 20:00") };
  const store = new Store(":memory:");
  const memory = new Memory({ store, now: () => clock.t, tz: TZ });
  memory.setEntities(entities);
  return { store, memory, clock };
}

const FILLER = ["对方在一家游戏公司做策划", "对方不吃香菜", "对方的妹妹今年高考", "对方周末常去爬山", "对方最近在学吉他", "对方喜欢喝冰美式", "对方的老家在青岛", "对方讨厌下雨天"];

test("记忆网络：提到同一个人、话题相近、同一天的记忆会连在一起", async () => {
  const { store, memory } = setup(["可乐"]);
  const a = await memory.add("u", { content: "我家可乐把耳机线咬断了", kind: "self" });
  const b = await memory.add("u", { content: "可乐上周生病了，带它去了宠物医院", kind: "self" });
  const c = await memory.add("u", { content: "宠物医院的王医生人很好", kind: "self" });
  const d = await memory.add("u", { content: "对方下周三去上海出差", date: "2026-11-18", kind: "plan" });
  const e = await memory.add("u", { content: "对方答应带蝴蝶酥回来", date: "2026-11-18", kind: "event" });
  const links = store.allLinks("u");
  const has = (x, y) => links.find((l) => (l.a === Math.min(x.id, y.id) && l.b === Math.max(x.id, y.id)));
  assert.equal(has(a, b).kind, "entity"); // 都提到可乐
  assert.ok(has(b, c)); // 都说宠物医院
  assert.equal(has(d, e).kind, "time"); // 同一天
  assert.equal(has(a, d), undefined); // 无关的不连
});

test("联想：想起一条记忆时，顺着连线把相关的也带起来", async () => {
  const { memory } = setup(["可乐"]);
  for (const content of FILLER) await memory.add("u", { content });
  await memory.add("u", { content: "可乐上周生病了，带它去了宠物医院", kind: "self", importance: 7 });
  await memory.add("u", { content: "宠物医院的王医生人很好，说可乐要少吃零食", kind: "self", importance: 6 });
  await memory.add("u", { content: "王医生建议每半年体检一次", kind: "self", importance: 5 });
  const hits = await memory.recall("u", "可乐最近还好吗", { k: 3 });
  const direct = hits.filter((h) => h.via === "direct").map((h) => h.content);
  const assoc = hits.filter((h) => h.via === "assoc").map((h) => h.content);
  assert.ok(direct.some((c) => c.includes("生病")));
  assert.ok(assoc.some((c) => c.includes("体检")), JSON.stringify(hits.map((h) => [h.via, h.content]))); // 字面上和"可乐"无关，靠联想想起
  assert.ok(!hits.some((h) => /高考|吉他/.test(h.content)));
});

test("越用越牢：一起被想起的记忆，连线会变强", async () => {
  const { store, memory } = setup();
  for (const content of FILLER) await memory.add("u", { content });
  const x = await memory.add("u", { content: "对方喜欢喝冰美式，每天早上一杯" });
  const y = await memory.add("u", { content: "对方早上不吃早饭" });
  const w = () => store.allLinks("u").find((l) => l.a === Math.min(x.id, y.id) && l.b === Math.max(x.id, y.id))?.weight ?? 0;
  const before = w();
  await memory.recall("u", "对方早上喝冰美式不吃早饭", { k: 3 });
  const after1 = w();
  await memory.recall("u", "对方早上喝冰美式不吃早饭", { k: 3 });
  assert.ok(after1 > before && w() > after1, `${before} → ${after1} → ${w()}`);
  await memory.recall("u", "早上", { k: 3, touch: false });
  assert.equal(store.allLinks("u").length > 0, true);
});

test("网络图：记忆节点 + 中枢（关于你 / TA 自己 / 你们之间 / 人名）+ 带强度的连线；删除记忆连线一起删", async () => {
  const { store, memory } = setup(["可乐", "妈妈"]);
  const a = await memory.add("u", { content: "我家可乐会自己开柜门偷猫粮", kind: "self" });
  await memory.add("u", { content: "可乐吃撑了躺在地上", kind: "self" });
  await memory.add("u", { content: "对方是程序员，经常加班", kind: "fact" });
  await memory.add("u", { content: "我们一起吃了火锅", kind: "event" });
  const g = memory.graph("u", { youLabel: "伦伦", selfLabel: "小雨" });
  const hubs = g.nodes.filter((n) => n.hub).map((n) => n.label);
  assert.deepEqual(hubs.sort(), ["伦伦", "可乐", "小雨", "你们"].sort()); // 妈妈没有被提到，不画
  assert.equal(g.nodes.filter((n) => !n.hub).length, 4);
  assert.ok(g.links.some((l) => l.target === "ent:可乐" && l.source === a.id));
  assert.ok(g.links.some((l) => l.target === "hub:self" && l.source === a.id));
  assert.ok(g.links.every((l) => l.weight > 0 && l.weight <= 1));
  store.deleteMemory(a.id);
  assert.ok(!store.allLinks("u").some((l) => l.a === a.id || l.b === a.id));
});

test("旧数据：没有连线的记忆在第一次用到时自动补上连线", async () => {
  const { store, memory } = setup(["可乐"]);
  const now = at("2026-11-14 20:00");
  store.addMemory({ peer: "u", content: "可乐把耳机线咬断了", now });
  store.addMemory({ peer: "u", content: "可乐吃撑了", now });
  assert.equal(store.countLinks("u"), 0);
  memory.graph("u");
  assert.equal(store.countLinks("u"), 1);
});
