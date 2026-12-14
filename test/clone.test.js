import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { personaFromClone } from "../src/clone.js";
import { PROJECT_ROOT } from "../src/config.js";
import { Companion } from "../src/engine.js";
import { bubbleLimits, planDelivery, sampleQuantiles, toBubbles, tuneLine } from "../src/humanize.js";
import { buildExchanges, selectAnchors } from "../src/importer/corpus.js";
import { assignRoles, parseChat } from "../src/importer/parse.js";
import { analyzeStyle } from "../src/importer/style.js";
import { createMockLlm } from "../src/llm/mock.js";
import { Store } from "../src/store.js";
import { mulberry32 } from "../src/util/misc.js";
import { TZ, at, fakeChannel, spy, testConfig, waitFor } from "./helpers.js";

const messages = assignRoles(parseChat(fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.txt"))).messages, { target: "小雨", me: "阿伦" }).messages;
const style = analyzeStyle(messages, { tz: TZ });
const { exchanges, openers } = buildExchanges(messages);

function makeClone({ llm = createMockLlm(), cfg = testConfig() } = {}) {
  const store = new Store(":memory:");
  store.replaceCorpus(["import", "opener"], [...exchanges.map((e) => ({ ...e, source: "import" })), ...openers.map((o) => ({ ...o, prompt: "", source: "opener" }))]);
  const persona = personaFromClone({ id: "c-test", name: "小雨", relation: "女朋友", meName: "阿伦", taCallsUser: "伦伦", card: "## 你是谁\n你是小雨，杭州的护士，养了一只猫叫可乐。", style, anchors: selectAnchors(exchanges, { k: 6 }), counts: { history: messages.length } });
  const clock = { t: at("2025-11-01 20:00") };
  const wrapped = spy(llm);
  const engine = new Companion({ cfg, store, llm: wrapped, persona, now: () => clock.t, rng: mulberry32(3) });
  const channel = engine.attach(fakeChannel());
  return { engine, store, llm: wrapped, channel, clock };
}

test("复刻角色的提示词：人格档案 + 统计出来的习惯 + 真实对话片段，检索到的原话放在易变块", async () => {
  const { engine, llm } = makeClone();
  await engine.replyOnce("owner", "今天又加班到十点");
  const [stable, volatile] = llm.calls[0].system;
  assert.equal(stable.cache, true);
  assert.match(stable.text, /你就是「小雨」本人/);
  assert.match(stable.text, /杭州的护士/);
  assert.match(stable.text, /几乎不用句号/);
  assert.match(stable.text, /【你们以前真实的聊天片段/);
  assert.ok(!/2025|20:00/.test(stable.text.split("【你的人格档案】")[0])); // 稳定块不含时间，才能命中缓存
  assert.match(volatile.text, /【类似情境下你真实说过的话】/);
  assert.match(volatile.text, /你：又加班！！/);
  assert.match(volatile.text, /你平时叫对方「伦伦」/);
  assert.ok(!/亲密度|阶段：/.test(volatile.text)); // 复刻角色不走"慢慢熟起来"那套
  await engine.stop();
});

test("按 TA 的习惯修正输出：不用句号、空格断句、不带 emoji、条数和长度跟着统计走", () => {
  assert.equal(tuneLine("好的。那我先走了。", style), "好的 那我先走了");
  assert.equal(tuneLine("你吃饭了吗？", style), "你吃饭了吗");
  assert.equal(tuneLine("好呀，那周日见😊", style), "好呀 那周日见");
  assert.equal(tuneLine("真的假的！", style), "真的假的！"); // 感叹号她偶尔会用，保留
  const lim = bubbleLimits(style);
  assert.equal(lim.maxBubbles, 4);
  assert.equal(lim.maxLen, 21);
  const out = toBubbles("小雨：好的。\n[表情]\n（笑）\n那我先睡啦，晚安～\n明天见\n记得吃早饭\n别熬夜", { ...lim, name: "小雨", style });
  assert.ok(out.length <= 4);
  assert.ok(!out.some((b) => b.includes("[表情]") || b.startsWith("小雨") || b.includes("。")), JSON.stringify(out));
  // 没有统计数据（预设角色）时只做最基本的清理
  assert.equal(tuneLine("好的。", null), "好的");
});

test("回复速度按 TA 真实的回复间隔采样，并受模式上限约束", () => {
  const rng = mulberry32(9);
  const reads = Array.from({ length: 200 }, () => planDelivery(["好"], { style: { ...style, timing: null }, rng }).readDelayMs);
  const median = [...reads].sort((a, b) => a - b)[100];
  assert.ok(median > style.latency.p25 * 1000 * 0.7 && median < style.latency.p75 * 1000 * 1.3, `median=${median}`);
  assert.ok(reads.every((r) => r <= 2 * 3_600_000));
  assert.ok(Array.from({ length: 50 }, () => planDelivery(["好"], { style, realism: "faster", rng }).readDelayMs).every((r) => r <= 180_000));
  assert.ok(planDelivery(["好"], { style, realism: "fast", rng }).readDelayMs <= 3000);
  const q = { p25: 10, p50: 20, p75: 30, p90: 100 };
  const xs = Array.from({ length: 1000 }, () => sampleQuantiles(q, rng)).sort((a, b) => a - b);
  assert.ok(Math.abs(xs[500] - 20) < 3);
});

test("微信里的指令：#不像 纠正后更像、#记住、#暂停 / #继续、#状态、#帮助", async () => {
  const { engine, channel, store } = makeClone();
  await engine.receive({ channel, peer: "owner", text: "今天又加班到十点" });
  await waitFor(() => channel.sent.length > 0 && !engine._session("owner").running && !engine._session("owner").timer);
  const before = channel.sent.length;
  await engine.receive({ channel, peer: "owner", text: "#不像 又加班！！\n你们老板是魔鬼吧" });
  assert.match(channel.sent.at(-1).text, /〔loveo〕记下了/);
  assert.equal(store.countCorpus("feedback"), 1);
  const hit = engine.corpus.search("今天又加班到十点", { k: 1 })[0];
  assert.equal(hit.reply, "又加班！！\n你们老板是魔鬼吧");
  // 指令本身不进聊天记录
  assert.ok(!store.recentMessages("owner", 5).some((m) => m.content.startsWith("#")));

  await engine.receive({ channel, peer: "owner", text: "#记住 对方下个月要搬家" });
  assert.ok(store.listMemories("owner").some((m) => m.content === "对方下个月要搬家"));

  await engine.receive({ channel, peer: "owner", text: "#暂停" });
  const n = channel.sent.length;
  await engine.receive({ channel, peer: "owner", text: "在吗" });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(channel.sent.length, n); // 暂停时不回
  await engine.receive({ channel, peer: "owner", text: "#继续" });
  await engine.receive({ channel, peer: "owner", text: "#状态" });
  assert.match(channel.sent.at(-1).text, /真实对话片段 \d+ 段/);
  await engine.receive({ channel, peer: "owner", text: "#帮助" });
  assert.match(channel.sent.at(-1).text, /#不像/);
  assert.ok(channel.sent.length > before);
  await engine.stop();
});

test("主动消息参考 TA 以前主动开口的方式；TA 平时很少主动时，频率也跟着降", async () => {
  const { engine, llm } = makeClone();
  const r = await engine.proactiveOnce("owner", { force: "突然想起对方" });
  assert.ok(r.bubbles.length > 0);
  assert.match(llm.calls.at(-1).messages.at(-1).content, /你以前隔了一阵主动找对方时，是这样开口的/);
  // 条数和长短按 TA 以前主动开口的样子来，不再一律"1~3 条、简短"
  assert.match(llm.calls.at(-1).messages.at(-1).content, /像你平时主动找对方时那样发：一次 \d+(~\d+)? 条，每条 \d+ 个字左右/);
  assert.doesNotMatch(llm.calls.at(-1).messages.at(-1).content, /1~3 条，简短/);
  engine.persona.style = { ...style, initiateRate: 0.1 };
  assert.equal(engine._proactiveCfg().maxPerDay, 1);
  engine.persona.style = { ...style, initiateRate: 0.5 };
  assert.equal(engine._proactiveCfg().maxPerDay, 3);
  await engine.stop();
});
