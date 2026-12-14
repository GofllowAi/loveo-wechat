// 真实度：条数和长短跟 TA 的习惯走（模型拆得太碎时并起来）、称呼和口头禅按实际用量写进档案、主动消息别重复问
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { App } from "../src/app.js";
import { callText, phraseUse, renderCard } from "../src/brain.js";
import { loadClone, personaFromClone, saveClone, withPhraseUse } from "../src/clone.js";
import { PROJECT_ROOT } from "../src/config.js";
import { Companion } from "../src/engine.js";
import { mergeShort, thinStarts, toBubbles } from "../src/humanize.js";
import { assignRoles, parseChat } from "../src/importer/parse.js";
import { analyzeStyle, habitShape, splitStart, startWord, styleGuide } from "../src/importer/style.js";
import { createMockLlm } from "../src/llm/mock.js";
import { proactiveDirective } from "../src/prompt.js";
import { recallTopic } from "../src/proactive.js";
import { Store } from "../src/store.js";
import { mulberry32 } from "../src/util/misc.js";
import { DAY } from "../src/util/time.js";
import { TZ, at, makeEngine, spy, testConfig } from "./helpers.js";

const sample = assignRoles(parseChat(fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.txt"))).messages, { target: "小雨", me: "阿伦" }).messages;
const style = analyzeStyle(sample, { tz: TZ });

function scripted(replies) {
  let i = 0;
  return { provider: "fake", model: "fake", async chat() { return { text: replies[Math.min(i++, replies.length - 1)], usage: { input: 0, output: 0 } }; } };
}

test("拆得太碎就并起来：并到 TA 平时的条数为止；TA 本来就一条条发短句的不动", () => {
  const zh = { lo: 2, hi: 3, len: 16, unit: "字" };
  assert.deepEqual(mergeShort(["头还疼不疼呀?", "我刚从君姐那回来啦~", "你在干嘛呀?"], zh), ["头还疼不疼呀?", "我刚从君姐那回来啦~你在干嘛呀?"]);
  assert.deepEqual(mergeShort(["我也是", "今天好累", "你呢"], { lo: 2, len: 3, unit: "字" }), ["我也是", "今天好累", "你呢"]);
  // 并完会比 TA 平时一条长太多的不并
  assert.deepEqual(mergeShort(["今天医院里来了好几个急诊病人", "我一直跑到现在都没坐下过"], { lo: 1, len: 10, unit: "字" }), ["今天医院里来了好几个急诊病人", "我一直跑到现在都没坐下过"]);
  // 中间没标点：接逗号；TA 爱用空格断句就接空格
  assert.deepEqual(mergeShort(["好", "知道了"], { lo: 1, len: 6, unit: "字" }), ["好，知道了"]);
  assert.deepEqual(mergeShort(["好", "知道了"], { lo: 1, len: 6, unit: "字" }, { rates: { space: 0.3 } }), ["好 知道了"]);
  assert.deepEqual(mergeShort(["好"], { lo: 1, len: 6, unit: "字" }), ["好"]);
  assert.deepEqual(mergeShort(["a", "b"], null), ["a", "b"]);
});

test("英文并起来：标点后补空格；不用句号的人接空格、后半句首字母小写；用句号的人接句号", () => {
  const en = { lo: 1, hi: 2, len: 8, unit: "词" };
  assert.deepEqual(mergeShort(["Yo", "How's the robot going"], en, { latin: { period: 0 } }), ["Yo how's the robot going"]);
  assert.deepEqual(mergeShort(["you up?", "wanna grab food"], en), ["you up? wanna grab food"]);
  assert.deepEqual(mergeShort(["Got home", "Going to sleep"], en, { latin: { period: 0.6 } }), ["Got home. Going to sleep"]);
  assert.deepEqual(mergeShort(["ok", "I think so"], en, { latin: { period: 0 } }), ["ok I think so"]);
  // 条数超上限时的合并也不再把英文粘在一起
  assert.deepEqual(toBubbles("you up?\nwanna eat\nmy treat", { maxBubbles: 2 }), ["you up? wanna eat", "my treat"]);
  assert.deepEqual(toBubbles("头还疼不疼呀?\n我刚回来~\n你在干嘛呀?", { shape: { lo: 1, len: 20, unit: "字" } }), ["头还疼不疼呀?我刚回来~你在干嘛呀?"]);
});

test("回话也按 TA 平时的条数和长短来：复刻角色并起来，预设角色不动", async () => {
  const shape = habitShape(style);
  assert.ok(shape.lo >= 1 && shape.len > 0 && shape.unit === "字");
  const reply = "（心里：他终于下班了。心情：开心）\n嗯\n好\n知道啦\n你也是";
  const store = new Store(":memory:");
  const persona = personaFromClone({ id: "c-merge", name: "小雨", relation: "女朋友", meName: "阿伦", card: "## 你是谁\n- 你是小雨", style, anchors: [], counts: { history: sample.length } });
  const engine = new Companion({ cfg: testConfig(), store, llm: scripted([reply]), persona, now: () => at("2025-11-01 20:00"), rng: mulberry32(1) });
  const r = await engine.replyOnce("owner", "我下班啦");
  assert.equal(r.bubbles.length, shape.lo);
  assert.equal(r.bubbles.join("").replace(/[，\s]/g, ""), "嗯好知道啦你也是");
  await engine.stop();
  const { engine: preset } = makeEngine({ llm: scripted([reply]) });
  assert.deepEqual((await preset.replyOnce("owner", "我下班啦")).bubbles, ["嗯", "好", "知道啦", "你也是"]);
  await preset.stop();
});

test("称呼和口头禅的实际用量：只叫过一次的不算称呼；口头禅标上多久说一次；记录里找不到的（用户自己填的）照旧", () => {
  const texts = [...Array.from({ length: 10 }, () => "亲爱的 在干嘛呀？"), "老婆早", "在干嘛呀~", "=^_^=", "I'd go", ...Array.from({ length: 106 }, (_, i) => `今天第${i}件事`)];
  const brain = { relationship: { taCallsUser: "老婆、亲爱的" }, catchphrases: ["在干嘛呀?", "=^_^=", "好不好啦?", "我问问再说"] };
  const use = phraseUse(texts, brain);
  assert.equal(use.n, 120);
  assert.deepEqual(use.counts, { 老婆: 1, 亲爱的: 10, "在干嘛呀?": 11, "=^_^=": 1, "好不好啦?": 0, 我问问再说: 0 });
  assert.equal(callText("老婆、亲爱的", use, "阿伦"), "你平时叫阿伦「亲爱的」（大约每 12 条叫一次）；多数消息不带称呼，有话直接说");
  assert.equal(callText("老婆", use, "阿伦"), "你平时基本不叫阿伦的称呼，有话直接说");
  assert.equal(callText("猪猪", use, "阿伦"), "你平时叫阿伦「猪猪」");
  assert.equal(callText("亲爱的", { n: 20, counts: { 亲爱的: 1 } }, "阿伦"), "你平时叫阿伦「亲爱的」"); // 样本太小不标
  assert.equal(phraseUse(["I'd go", "d u free"], { relationship: { taCallsUser: "d" } }).counts.d, 1);

  const card = renderCard(brain, { name: "小雨", meName: "阿伦", use });
  assert.match(card, /- 在干嘛呀\?（大约每 11 条说一次）/);
  assert.match(card, /照这个频率来，别每条都用/);
  assert.doesNotMatch(card, /=\^_\^=/); // 只出现过一次，不算口头禅
  assert.match(card, /- 好不好啦\?\n/); // 找不到的照旧写着，不标用量
  assert.match(renderCard(brain, { name: "小雨", meName: "阿伦" }), /你平时叫阿伦「老婆、亲爱的」/); // 没有用量时和以前一样
});

test("自动生成的档案标上用量，用户手改过的档案不动；关系那行也按用量写", async () => {
  const brain = { relationship: { taCallsUser: "伦伦、猪猪" }, catchphrases: ["笑死", "你说的哦"] };
  const base = { id: "c-use", name: "小雨", sourceName: "小雨", meName: "阿伦", notes: "", brain, taCallsUser: "伦伦、猪猪", style, anchors: [] };
  const auto = withPhraseUse({ ...base, card: renderCard(brain, { name: "小雨", meName: "阿伦", notes: "" }) }, sample);
  assert.equal(auto.phraseUse.counts.伦伦, 4);
  assert.match(auto.card, /你平时叫阿伦「伦伦」（大约每 29 条叫一次）、「猪猪」/);
  assert.match(auto.card, /- 笑死（大约每 29 条说一次）/);
  const hand = withPhraseUse({ ...base, card: "## 你是谁\n你是小雨，护士。" }, sample);
  assert.equal(hand.card, "## 你是谁\n你是小雨，护士。");
  assert.ok(hand.phraseUse);

  const llm = spy(createMockLlm());
  const store = new Store(":memory:");
  store.setProfile("owner", "称呼", "伦伦、猪猪", at("2025-11-01 19:00"));
  const engine = new Companion({ cfg: testConfig(), store, llm, persona: personaFromClone(auto), now: () => at("2025-11-01 20:00"), rng: mulberry32(1) });
  await engine.replyOnce("owner", "在干嘛");
  const volatile = llm.calls.find((c) => c.purpose === "chat").system[1].text;
  assert.match(volatile, /你平时叫对方「伦伦」（大约每 29 条叫一次）、「猪猪」；多数消息不带称呼/);
  await engine.stop();
});

test("旧角色没有称呼、口头禅的用量：打开时补算一次，档案跟着标上", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-use-"));
  try {
    const id = "c-olduse";
    const brain = { relationship: { taCallsUser: "伦伦" }, catchphrases: ["笑死"] };
    saveClone(home, { id, name: "小雨", sourceName: "小雨", meName: "阿伦", relation: "女朋友", notes: "", brain, card: renderCard(brain, { name: "小雨", meName: "阿伦", notes: "" }), taCallsUser: "伦伦", style, anchors: [], counts: { history: sample.length } });
    const store = new Store(path.join(home, "clones", id, "data.db"));
    store.addHistory(sample, "sample-chat.txt");
    store.close();
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ llm: { provider: "mock" }, activeClone: id, user: { timezone: TZ } }));
    const app = new App({ home, overrides: { server: { host: "127.0.0.1", port: 0 } } });
    try {
      const saved = loadClone(home, id);
      assert.equal(saved.phraseUse.counts.伦伦, 4);
      assert.match(saved.card, /「伦伦」（大约每 \d+ 条叫一次）/);
      assert.match(app.engine.stableSystem, /- 笑死（大约每 \d+ 条说一次）/);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("主动发消息：接着最近聊的具体事情说，最近问过、说过的别再来一遍", () => {
  assert.match(proactiveDirective("想起对方"), /接着你们最近聊过的具体事情说；最近已经问过、说过的，别再问一遍、说一遍/);
  assert.match(proactiveDirective("想起对方", [], { lo: 1, hi: 2, len: 9, unit: "字" }), /别再问一遍/);
});

function cloneEngine({ now, phraseUse = null, llm = spy(createMockLlm()), store = new Store(":memory:") } = {}) {
  const persona = personaFromClone({ id: "c-topic", name: "小雨", relation: "女朋友", meName: "阿伦", taCallsUser: "伦伦", card: "## 你是谁\n- 你是小雨", style, anchors: [], phraseUse, counts: { history: sample.length } });
  return { engine: new Companion({ cfg: testConfig(), store, llm, persona, now: () => now, rng: mulberry32(2) }), llm, store };
}

test("主动开口时按最近几条聊天去想事（起因有具体内容才带上），不拿整段指令去想", async () => {
  const now = style.span.to + DAY;
  const { engine, store } = cloneEngine({ now });
  store.addMessage({ peer: "owner", role: "user", content: "明天要去面试了好紧张", ts: now - 3 * 3600_000 });
  store.addMessage({ peer: "owner", role: "assistant", content: "别紧张你可以的", ts: now - 3 * 3600_000 + 60_000 });
  const queries = [];
  engine.memory.recall = async (peer, q) => (queries.push(q), []);
  await engine.proactiveOnce("owner", { force: "突然想起对方" }); // 手动指定的起因：带上
  await engine._generate("owner", { reason: "有一阵没聊了，忽然想起对方，随口问问近况" }); // 通用起因：只按最近的聊天
  assert.equal(queries.length, 2);
  assert.match(queries[0], /突然想起对方/);
  for (const q of queries) {
    assert.match(q, /明天要去面试了好紧张/);
    assert.doesNotMatch(q, /不要卖惨|主动给对方发条微信|随口问问近况/);
  }
  await engine.stop();
  assert.equal(recallTopic({ trigger: "followup", followup: { topic: "面试", hint: "问问结果" }, reason: "惦记的事：面试" }), "面试 问问结果");
  assert.equal(recallTopic({ trigger: "share", life: { content: "楼下新开了家火锅" } }), "楼下新开了家火锅");
  assert.equal(recallTopic({ trigger: "reminisce", memory: { content: "去年一起看海" } }), "去年一起看海");
  assert.equal(recallTopic({ trigger: "window", reason: "有一阵没聊了，忽然想起对方，随口问问近况" }), "");
  assert.equal(recallTopic({ trigger: "morning", reason: "刚睡醒不久" }), "");
});

test("人格档案写的是导入那天的情况：过了一周以上提醒别当成刚发生的；长期档案里不重复写称呼", async () => {
  const use = { v: 1, n: 115, counts: { 伦伦: 4 } };
  for (const [days, want] of [[10, true], [3, false]]) {
    const { engine, llm, store } = cloneEngine({ now: style.span.to + days * DAY, phraseUse: use });
    store.setProfile("owner", "称呼", "伦伦", style.span.to);
    store.setProfile("owner", "职业", "程序员", style.span.to);
    await engine.replyOnce("owner", "在干嘛");
    const v = llm.calls.find((c) => c.purpose === "chat").system[1].text;
    assert.equal(/【提醒】你的人格档案写的是.*别当成刚发生的/.test(v), want, `${days} 天`);
    assert.match(v, /你平时叫对方「伦伦」（大约每 29 条叫一次）/);
    assert.match(v, /- 职业：程序员/);
    assert.doesNotMatch(v, /- 称呼：伦伦/);
    await engine.stop();
  }
  // 没有用量的老角色：长期档案照旧写称呼
  const { engine, llm, store } = cloneEngine({ now: style.span.to + DAY });
  store.setProfile("owner", "称呼", "伦伦", style.span.to);
  await engine.replyOnce("owner", "在干嘛");
  assert.match(llm.calls.find((c) => c.purpose === "chat").system[1].text, /- 称呼：伦伦/);
  await engine.stop();
});

test("说话习惯里统计出来的口头禅：给模型看的标上大约每几条说一次，界面上的不标", () => {
  const forModel = styleGuide(style, "你", undefined, { freq: true }).find((l) => l.startsWith("口头禅"));
  assert.match(forModel, /别每条都用、别每次拿来开头）：「[^」]+」（每 \d+ 条）/);
  const shown = styleGuide(style).find((l) => l.startsWith("口头禅"));
  assert.doesNotMatch(shown, /（每 \d+ 条）/);
});

// ---------- 开头语气词：按 TA 的比例 ----------
function chatOf(lines) {
  const t0 = at("2025-03-01 10:00");
  return lines.flatMap((text, i) => [
    { who: "me", sender: "阿伦", text: "在吗", ts: t0 + i * 3_600_000, type: "text" },
    { who: "ta", sender: "小雨", text, ts: t0 + i * 3_600_000 + 60_000, type: "text" },
  ]);
}

test("统计 TA 的消息以哪些语气词开头、各占多少；拉长的、叠字的算同一个，I'd 这种不算", () => {
  assert.deepEqual(splitStart("Uhhh, did you eat"), { word: "uhh", rest: "did you eat" });
  assert.deepEqual(splitStart("嗯嗯，好的"), { word: "嗯", rest: "好的" });
  assert.deepEqual(splitStart("哈哈哈我也是"), { word: "哈哈", rest: "我也是" });
  assert.equal(startWord("I'd go"), "");
  assert.equal(startWord("Did you eat"), "");
  assert.equal(startWord("ok2go"), "");
  const lines = [...Array.from({ length: 10 }, (_, i) => `Uhh test ${i}`), ...Array.from({ length: 5 }, (_, i) => `ok see you ${i}`), ...Array.from({ length: 85 }, (_, i) => `going to lab now ${i}`)];
  const st = analyzeStyle(chatOf(lines), { tz: TZ });
  assert.deepEqual(st.starts.slice(0, 2), [{ text: "uhh", rate: 0.1 }, { text: "ok", rate: 0.05 }]);
  const guide = styleGuide(st, "你", undefined, { freq: true }).find((l) => l.startsWith("消息开头"));
  assert.match(guide, /别每条都拿语气词开头）：「uhh」（10%）「ok」（5%）/);
  assert.equal(styleGuide(st).find((l) => l.startsWith("消息开头")), undefined); // 界面上的习惯总结不加
});

test("模型次次拿同一个语气词开头：按 TA 的比例留下，多出来的去掉、直接说事", () => {
  const st = { counts: { taText: 300 }, starts: [{ text: "uhh", rate: 0.1 }, { text: "嗯", rate: 0.05 }] };
  const drop = () => 0.99;
  assert.deepEqual(thinStarts(["Uhh did you fix the pwm pins", "uhhh, i think so", "嗯嗯，好的", "Hmm maybe"], st, drop), ["Did you fix the pwm pins", "i think so", "好的", "Maybe"]);
  assert.deepEqual(thinStarts(["Uhh", "嗯", "Did you eat", "I'd go"], st, drop), ["Uhh", "嗯", "Did you eat", "I'd go"]); // 整条就是语气词、或者不是语气词开头：不动
  assert.deepEqual(thinStarts(["Uhh did you eat"], st, () => 0.01), ["Uhh did you eat"]); // 抽中了 TA 的那一成：留着
  assert.deepEqual(thinStarts(["Uhh did you eat"], { ...st, counts: { taText: 20 } }, drop), ["Uhh did you eat"]); // 记录太少不动
  assert.deepEqual(thinStarts(["Uhh did you eat"], null, drop), ["Uhh did you eat"]); // 预设角色不动
  const rng = mulberry32(7);
  const kept = Array.from({ length: 400 }, () => thinStarts(["Uhh did you eat"], st, rng)[0]).filter((b) => b.startsWith("Uhh")).length / 400;
  assert.ok(kept > 0.05 && kept < 0.16, `留下的比例 ${kept}`);
});

test("复刻角色回话时按 TA 的开头习惯去掉多出来的语气词；预设角色不动", async () => {
  const st = { ...style, counts: { ...style.counts, taText: 300 }, starts: [{ text: "嗯", rate: 0.05 }] };
  const reply = "（心里：他下班了。心情：开心）\n嗯嗯，我也刚到家\n今天好累";
  const persona = personaFromClone({ id: "c-starts", name: "小雨", relation: "女朋友", meName: "阿伦", card: "## 你是谁\n- 你是小雨", style: st, anchors: [], counts: { history: 300 } });
  const engine = new Companion({ cfg: testConfig(), store: new Store(":memory:"), llm: scripted([reply]), persona, now: () => at("2025-11-01 20:00"), rng: () => 0.99 });
  const r = await engine.replyOnce("owner", "我下班啦");
  assert.ok(r.bubbles.join("\n").startsWith("我也刚到家"), r.bubbles.join(" / "));
  await engine.stop();
  const { engine: preset } = makeEngine({ llm: scripted([reply]) });
  assert.equal((await preset.replyOnce("owner", "我下班啦")).bubbles[0], "嗯嗯，我也刚到家");
  await preset.stop();
});
