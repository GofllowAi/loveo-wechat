import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { App } from "../src/app.js";
import { brainFromText, brainToText, isEmptyBrain, normalizeBrain, renderCard, valenceOf } from "../src/brain.js";
import { PROJECT_ROOT } from "../src/config.js";
import { extractThought } from "../src/humanize.js";
import { buildVolatileSystem } from "../src/prompt.js";
import { createServer } from "../src/server.js";
import { defaultState, rhythmAt } from "../src/mind.js";
import { at, makeEngine, persona } from "./helpers.js";

const BRAIN = {
  basics: [{ k: "职业", v: "护士" }],
  personality: [{ trait: "嘴硬心软", evidence: "嘴上嫌他，转头叮嘱他吃饭" }, "爱较真"],
  likes: ["火锅"],
  people: [{ name: "可乐", relation: "养的猫", note: "爱咬耳机线" }, { relation: "没名字的会被丢掉" }],
  life: [{ when: "2023 年", event: "从老家搬到杭州" }],
  emotions: [{ k: "生气时", v: "只回「哦」" }],
  relationship: { label: "女朋友", view: "很在乎他", taCallsUser: "伦伦", moments: [{ when: "2024-05", event: "第一次一起看海" }], jokes: ["黄焖鸡成精"] },
  concerns: ["等他出差回来"],
  junk: "会被忽略",
};

test("脑子：规整、渲染成提示词、空判断", () => {
  const b = normalizeBrain(BRAIN);
  assert.equal(b.personality[1].trait, "爱较真");
  assert.equal(b.people.length, 1);
  assert.ok(!("junk" in b));
  assert.equal(isEmptyBrain({}), true);
  assert.equal(isEmptyBrain(b), false);
  const card = renderCard(b, { name: "小雨", meName: "阿伦" });
  for (const s of ["你是小雨", "职业：护士", "嘴硬心软（比如：嘴上嫌他", "可乐：养的猫，爱咬耳机线", "2023 年：从老家搬到杭州", "你平时叫阿伦「伦伦」", "生气时：只回「哦」", "等他出差回来"]) {
    assert.ok(card.includes(s), s);
  }
});

test("脑子：页面上「每行一条」的编辑格式可以来回转换", () => {
  const text = brainToText(BRAIN);
  assert.equal(text.people, "可乐｜养的猫｜爱咬耳机线");
  assert.equal(text.personality, "嘴硬心软｜嘴上嫌他，转头叮嘱他吃饭\n爱较真");
  assert.equal(text["relationship.taCallsUser"], "伦伦");
  assert.deepEqual(brainFromText(text, {}), normalizeBrain(BRAIN));
  const edited = brainFromText({ people: "可乐|养的猫\n- 妈妈｜家人｜总催相亲", basics: "职业：护士\n城市: 杭州", "relationship.view": "最在乎的人" }, BRAIN);
  assert.deepEqual(edited.people.map((p) => `${p.name}/${p.relation}/${p.note}`), ["可乐/养的猫/", "妈妈/家人/总催相亲"]);
  assert.deepEqual(edited.basics, [{ k: "职业", v: "护士" }, { k: "城市", v: "杭州" }]);
  assert.equal(edited.relationship.view, "最在乎的人");
  assert.deepEqual(edited.likes, ["火锅"]); // 没提交的字段保留
});

test("心里话：从模型输出里拆出来，不会发给对方", () => {
  assert.deepEqual(extractThought("（心里：又加班，心疼他。心情：心疼）\n又加班！！\n你们老板是魔鬼吧"), { thought: "又加班，心疼他", mood: "心疼", text: "又加班！！\n你们老板是魔鬼吧" });
  assert.deepEqual(extractThought("心里：有点想他\n在干嘛"), { thought: "有点想他", mood: "", text: "在干嘛" });
  assert.deepEqual(extractThought("【心里】累了，不太想说话。心情：累\n嗯"), { thought: "累了，不太想说话", mood: "累", text: "嗯" });
  assert.deepEqual(extractThought("哈哈哈哈\n笑死"), { thought: "", mood: "", text: "哈哈哈哈\n笑死" });
  assert.equal(extractThought("<think>推理过程</think>（心里：好呀。心情：开心）\n好").text, "好");
  assert.ok(valenceOf("开心") > 0.5 && valenceOf("委屈") < -0.5 && valenceOf("心疼") < 0 && valenceOf("说不清") === 0);
});

test("回复前先想：心里话和心情会更新状态，并带进下一轮", async () => {
  const llm = { provider: "x", model: "x", chat: async () => ({ text: "（心里：他又加班，有点委屈，说好今晚视频的。心情：委屈）\n哦\n那你忙吧" }) };
  const { engine, llm: spyLlm } = makeEngine({ llm });
  const r = await engine.replyOnce("u", "今晚又要加班");
  assert.deepEqual(r.bubbles, ["哦", "那你忙吧"]);
  assert.match(r.thought, /委屈/);
  const mind = engine.mindState("u");
  assert.equal(mind.mood.label, "委屈");
  assert.ok(mind.mood.valence < 0);
  assert.match(mind.thoughts[0].text, /说好今晚视频/);
  assert.match(spyLlm.calls[0].system[0].text, /【先想，再说】/);
  await engine.replyOnce("u", "怎么了");
  assert.match(spyLlm.calls[1].system[1].text, /【你刚才心里在想】他又加班/);
  assert.ok(!engine.store.recentMessages("u").some((m) => m.content.includes("心里")));
  await engine.stop();
});

test("提示词里 TA 自己的经历和关于对方的记忆分开放", () => {
  const p = persona();
  const now = at("2026-11-14 20:00");
  const text = buildVolatileSystem({
    persona: p, state: defaultState(now, p), rhythm: rhythmAt(p, now, "Asia/Shanghai"), now, tz: "Asia/Shanghai", userLabel: "阿伦",
    profile: [], diary: [], followups: [], life: [], gapMs: 0,
    memories: [{ kind: "self", content: "我上周去了青岛", created_at: now }, { kind: "fact", content: "对方是程序员", created_at: now }],
  });
  assert.match(text, /【和这次聊天相关的记忆】\n- （今天）对方是程序员/);
  assert.match(text, /【你自己的经历和说过的话】（要和这些保持一致）\n- （今天）我上周去了青岛/);
});

test("设置台接口：读写 TA 的脑子，修改马上进入提示词", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-brain-"));
  const app = new App({ home, overrides: { server: { host: "127.0.0.1", port: 0 }, humanize: { speed: 0 } } });
  const srv = createServer({ app });
  const { port } = await srv.listen();
  const call = async (p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
    return { status: res.status, data: await res.json() };
  };
  try {
    await call("/api/settings", { llm: { provider: "mock", preset: "mock" } });
    const up = await fetch(`http://127.0.0.1:${port}/api/import/upload?name=s.txt`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.txt")) }).then((r) => r.json());
    const { data: job } = await call("/api/import/start", { uploadIds: [up.id], target: "小雨", me: "阿伦", relation: "女朋友", depth: "quick" });
    for (let i = 0; i < 200 && (await call(`/api/import/job/${job.id}`)).data.status === "running"; i++) await new Promise((r) => setTimeout(r, 20));

    const { data: info } = await call("/api/brain");
    assert.equal(info.legacy, false);
    assert.ok(info.brain.people.some((p) => p.name === "可乐"));
    assert.equal(info.brain.relationship.taCallsUser, "伦伦");
    assert.ok(info.fields.some((f) => f.key === "people" && f.hint.includes("｜")));

    const saved = await call("/api/brain", { text: { ...info.text, people: `${info.text.people}\n闺蜜小周｜大学室友｜在上海做设计`, "relationship.taCallsUser": "猪猪" } });
    assert.equal(saved.status, 200);
    assert.ok(saved.data.brain.people.some((p) => p.name === "闺蜜小周"));
    assert.match(app.engine.stableSystem, /闺蜜小周：大学室友，在上海做设计/);
    assert.match(app.engine.stableSystem, /你平时叫阿伦「猪猪」/);

    const tried = await call("/api/try", { text: "今天又加班到十点，好累" });
    assert.ok(tried.data.thought.length > 0);
    assert.equal(tried.data.mind.mood.label, "心疼");
    const mind = await call("/api/mind");
    assert.equal(mind.data.relationship.callsYou, "猪猪");
    assert.ok(mind.data.relationship.days > 300);
  } finally {
    await srv.close();
    await app.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
