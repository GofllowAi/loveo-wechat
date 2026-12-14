import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultState, rhythmAt } from "../src/mind.js";
import { createMockLlm } from "../src/llm/mock.js";
import { decideProactive } from "../src/proactive.js";
import { HISTORY_LEAD, THINK_NUDGE, buildHistory, buildStableSystem } from "../src/prompt.js";
import { sleep as realSleep } from "../src/util/misc.js";
import { HOUR, MINUTE } from "../src/util/time.js";
import { TZ, at, makeEngine, persona, testConfig, waitFor } from "./helpers.js";

/** 对方真正说的话：去掉系统接在后面的「先写心里话」提醒。 */
const said = (m) => (m.content.endsWith(THINK_NUDGE) ? m.content.slice(0, -THINK_NUDGE.length).trimEnd() : m.content);

const scripted = (...replies) => {
  let i = 0;
  // 剧本里的回复都没写心里话，引擎会另外补问一句（purpose "thought"），那一句不占剧本
  return { provider: "script", model: "script", chat: async ({ purpose }) => (purpose === "thought" ? { text: "（心里：嗯。心情：平静）", usage: {} } : { text: replies[Math.min(i++, replies.length - 1)], usage: {} }) };
};

test("等对方说完：连发三条只回复一次，且三条都进了上下文", async () => {
  const { engine, channel, llm } = makeEngine({ llm: scripted("收到\n我看看") });
  for (const text of ["在吗", "跟你说个事", "我今天升职了"]) await engine.receive({ channel, peer: "u", text });
  await waitFor(() => channel.sent.length === 2);
  await realSleep(40);
  const chats = llm.calls.filter((c) => c.purpose === "chat");
  assert.equal(chats.length, 1);
  // 回复里没写心里话：发消息的同时在后台补了一句，记在这次回复上
  assert.equal(llm.calls.filter((c) => c.purpose === "thought").length, 1);
  assert.equal(engine.state.get("u").thoughts.at(-1).text, "嗯");
  // 最后一条后面会接一句「先写心里话」的提醒（不是对方发的），去掉再比
  assert.ok(chats[0].messages.at(-1).content.endsWith(THINK_NUDGE));
  assert.equal(said(chats[0].messages.at(-1)), "在吗\n跟你说个事\n我今天升职了");
  assert.deepEqual(channel.sent.map((s) => s.text), ["收到", "我看看"]);
  assert.deepEqual(channel.typingEvents.slice(0, 2), [true, true]);
  assert.equal(channel.typingEvents.at(-1), false);
  await engine.stop();
});

test("被打断：没发出去的气泡作废，连同新消息重新回复", async () => {
  // 每次"打字/停顿"真实等 25ms，好在第一条气泡发出后插话
  const sleep = (ms, signal) => realSleep(ms > 0 ? 25 : 0, signal);
  const cfg = testConfig({ humanize: { speed: 1, debounceMs: 10 } });
  const { engine, channel, llm, store } = makeEngine({ llm: scripted("第一条\n第二条\n第三条", "好 那先听你说"), cfg, sleep });
  await engine.receive({ channel, peer: "u", text: "你在干嘛" });
  await waitFor(() => channel.sent.length === 1);
  await engine.receive({ channel, peer: "u", text: "等等 我先说" });
  await waitFor(() => channel.sent.some((s) => s.text === "好 那先听你说"));
  assert.deepEqual(channel.sent.map((s) => s.text), ["第一条", "好 那先听你说"]);
  const chats = llm.calls.filter((c) => c.purpose === "chat");
  assert.equal(chats.length, 2);
  // 第二次生成时，历史里只有真正发出去的那一条
  // （第一次回复没写心里话，后台补上的那句放回了它对应的回复前面）
  assert.deepEqual(chats[1].messages.map(said), ["你在干嘛", "（心里：嗯。心情：平静）\n第一条", "等等 我先说"]);
  assert.deepEqual(store.recentMessages("u").map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  await engine.stop();
});

test("永久记忆全链路：聊过 → 整理 → 隔很久再聊，记忆出现在提示词里", async () => {
  const { engine, channel, llm, store, clock } = makeEngine();
  for (const text of ["我叫阿伦", "我养了一只猫叫年糕", "明天下午要去面试"]) {
    await engine.receive({ channel, peer: "u", text });
    await waitFor(() => !engine._session("u").running && !engine._session("u").timer);
  }
  await engine.reflect("u");
  assert.equal(engine.userLabel("u"), "阿伦");
  assert.ok(store.listMemories("u").length >= 2);

  clock.t += 90 * 24 * HOUR; // 三个月后
  const before = llm.calls.length;
  const { bubbles } = await engine.replyOnce("u", "你还记得我的猫吗");
  const system = llm.calls[before].system;
  assert.equal(system[0].cache, true);
  assert.equal(system[0].text, buildStableSystem(persona())); // 稳定块字节不变，才能命中缓存
  assert.match(system[1].text, /年糕/);
  assert.match(system[1].text, /称呼：阿伦/);
  assert.match(system[1].text, /已经隔了90 天/);
  assert.match(bubbles.join(""), /年糕/);
  await engine.stop();
});

test("主动关心：惦记的事到点后，她会自己来问", async () => {
  const { engine, channel, store, clock } = makeEngine();
  await engine.receive({ channel, peer: "u", text: "明天下午要去面试，有点紧张" });
  await waitFor(() => channel.sent.length > 0 && !engine._session("u").running);
  await engine.reflect("u");
  assert.equal(store.openFollowups("u").length, 1);
  channel.sent.length = 0;

  clock.t = at("2026-11-15 18:00"); // 还没到点
  await engine.tick();
  assert.equal(channel.sent.length, 0);

  clock.t = at("2026-11-15 19:30"); // 到点了，且仍在 24 小时窗口内
  await engine.tick();
  assert.match(channel.sent.map((s) => s.text).join(""), /面试/);
  assert.equal(store.openFollowups("u").length, 0);
  const state = engine.state.get("u");
  assert.equal(state.proactive.count, 1);
  assert.equal(state.proactive.unanswered, 1);
  assert.equal(store.recentMessages("u").at(-1).role, "assistant");

  await engine.tick(); // 刚发过，不会连发
  assert.equal(engine.state.get("u").proactive.count, 1);
  await engine.stop();
});

test("后台：隔天会写日记，并生成她自己当天的生活小事", async () => {
  const { engine, channel, store, clock } = makeEngine();
  for (const text of ["今天好累", "加班到十点"]) await engine.receive({ channel, peer: "u", text });
  await waitFor(() => channel.sent.length > 0 && !engine._session("u").running);
  clock.t = at("2026-11-15 10:00");
  await engine.tick();
  assert.equal(store.recentDiary("u").at(-1).day, "2026-11-14");
  assert.equal(store.lifeOf("u", "2026-11-15").length, 3);
  await engine.stop();
});

test("模型拒答时，她用自己的话带过，而不是报错", async () => {
  const refuse = { provider: "x", model: "x", chat: async () => { throw Object.assign(new Error("refused"), { code: "refusal" }); } };
  const { engine } = makeEngine({ llm: refuse });
  const { bubbles } = await engine.replyOnce("u", "……");
  assert.ok(bubbles.length > 0);
  await engine.stop();
});

test("历史拼装：相邻气泡合并，长间隔带标记，首条一定是用户消息（开头是 TA 的话时补一句说明，不丢）", () => {
  const t0 = at("2026-11-14 20:00");
  const rows = [
    { role: "assistant", content: "早", ts: t0 },
    { role: "user", content: "在吗", ts: t0 + MINUTE },
    { role: "assistant", content: "在", ts: t0 + 2 * MINUTE },
    { role: "assistant", content: "怎么啦", ts: t0 + 2 * MINUTE },
    { role: "user", content: "我回来了", ts: t0 + 5 * HOUR },
  ];
  assert.deepEqual(buildHistory(rows), [
    { role: "user", content: HISTORY_LEAD },
    { role: "assistant", content: "早" },
    { role: "user", content: "在吗" },
    { role: "assistant", content: "在\n怎么啦" },
    { role: "user", content: "（隔了约5 小时）\n我回来了" },
  ]);
  // 只导入了 TA 一方的记录：TA 的话照样交给模型
  assert.deepEqual(buildHistory([{ role: "assistant", content: "Uhh you free tmr", ts: t0 }, { role: "assistant", content: "Need to test the board", ts: t0 + HOUR }]), [
    { role: "user", content: HISTORY_LEAD },
    { role: "assistant", content: "Uhh you free tmr\nNeed to test the board" },
  ]);
  assert.deepEqual(buildHistory([]), []);
});

// ---------- 主动消息的决策 ----------
function decide(patch, { now, followups = [], lifeUnshared = [], rng = () => 0 } = {}) {
  const p = persona();
  const state = { ...defaultState(now, p), ...patch };
  state.proactive = { ...defaultState(now, p).proactive, ...patch.proactive };
  return decideProactive({ state, now, tz: TZ, persona: p, cfg: testConfig().proactive, rhythm: rhythmAt(p, now, TZ), followups, lifeUnshared, rng });
}

test("主动消息：24 小时窗口外、免打扰时段、她睡着时都不发", () => {
  const due = [{ id: 1, topic: "面试结果", due_at: 0 }];
  const now = at("2026-11-15 15:00"); // 周日下午，她不忙
  assert.equal(decide({ lastUserAt: now - 25 * HOUR }, { now, followups: due }), null, "窗口已过");
  assert.equal(decide({ lastUserAt: null }, { now, followups: due }), null, "从没聊过");
  assert.equal(decide({ lastUserAt: now - 10 * MINUTE }, { now, followups: due }), null, "刚聊过");
  const night = at("2026-11-15 23:50");
  assert.equal(decide({ lastUserAt: night - 3 * HOUR }, { now: night, followups: due }), null, "免打扰");
  const dawn = at("2026-11-15 08:30"); // 她 09:00 才起
  assert.equal(decide({ lastUserAt: dawn - 9 * HOUR }, { now: dawn, followups: due }), null, "她在睡觉");
  assert.equal(decide({ lastUserAt: now - 3 * HOUR }, { now, followups: due }).trigger, "followup");
});

test("主动消息：有上限，连续两次没回应就停", () => {
  const due = [{ id: 1, topic: "面试结果", due_at: 0 }];
  const now = at("2026-11-15 15:00");
  const base = { lastUserAt: now - 5 * HOUR };
  assert.equal(decide({ ...base, proactive: { day: "2026-11-15", count: 3 } }, { now, followups: due }), null);
  assert.equal(decide({ ...base, proactive: { unanswered: 2 } }, { now, followups: due }), null);
  assert.equal(decide({ ...base, lastProactiveAt: now - HOUR }, { now, followups: due }), null);
});

test("主动消息：早安、分享小事、窗口将尽各自的触发条件", () => {
  const morning = at("2026-11-15 09:30"); // 起床 30 分钟后
  assert.equal(decide({ lastUserAt: morning - 10 * HOUR }, { now: morning }).trigger, "morning");
  assert.equal(decide({ lastUserAt: morning - 10 * HOUR, proactive: { day: "2026-11-15", morning: true } }, { now: morning }), null);
  const noon = at("2026-11-15 13:00");
  const life = [{ id: 9, content: "楼下的猫又来蹭饭了" }];
  assert.equal(decide({ lastUserAt: noon - 5 * HOUR }, { now: noon, lifeUnshared: life }).trigger, "share");
  assert.equal(decide({ lastUserAt: noon - 5 * HOUR }, { now: noon, lifeUnshared: life, rng: () => 0.99 }), null, "随机没轮到");
  const late = at("2026-11-15 20:00");
  assert.equal(decide({ lastUserAt: late - 22 * HOUR }, { now: late }).trigger, "window");
  assert.equal(decide({ lastUserAt: late - 22 * HOUR, proactive: { windowNudgedFor: late - 22 * HOUR } }, { now: late }), null);
});

// ---------- 重启、重发 ----------
test("同一条微信消息重发（重启后服务器从上一批重新推）：只记一次", async () => {
  const { engine, store, channel } = makeEngine();
  await engine.receive({ channel, peer: "owner", text: "在吗", meta: { messageId: "m-1" } });
  await engine.receive({ channel, peer: "owner", text: "在吗", meta: { messageId: "m-1" } });
  await engine.receive({ channel, peer: "owner", text: "在吗", meta: { messageId: "m-2" } }); // 真的又发了一遍
  assert.equal(store.recentMessages("owner", 20).filter((m) => m.role === "user").length, 2);
  await engine.stop();
});

test("重启后：对方发来还没回的（12 小时内）补上回复；导入的、太久的、暂停着的不补", async () => {
  const { engine, store, clock, channel } = makeEngine();
  const t = clock.t;
  store.addMessage({ peer: "owner", role: "user", content: "我到家了", ts: t - 10 * MINUTE, channel: "test" });
  store.addMessage({ peer: "old", role: "user", content: "好久不见", ts: t - 20 * HOUR, channel: "test" });
  store.addMessage({ peer: "imp", role: "user", content: "导入的", ts: t - MINUTE, channel: "import" });
  store.addMessage({ peer: "done", role: "user", content: "吃了吗", ts: t - 5 * MINUTE, channel: "test" });
  store.addMessage({ peer: "done", role: "assistant", content: "吃了", ts: t - 4 * MINUTE, channel: "test" });
  store.addMessage({ peer: "stop", role: "user", content: "在吗", ts: t - MINUTE, channel: "test" });
  engine.state.update("stop", (s) => { s.paused = true; });
  assert.equal(engine.resumePending(channel), 1);
  await engine.idle();
  await waitFor(() => channel.sent.length > 0);
  assert.deepEqual([...new Set(channel.sent.map((s) => s.peer))], ["owner"]);
  await engine.stop();
});

test("记忆整理：模型没给出能用的结果时这批消息不算整理过，下次再试；连着 3 次不行才跳过", async () => {
  let bad = 0;
  const mock = createMockLlm();
  const llm = { ...mock, chat: async (req) => (req.purpose === "reflect" && bad-- > 0 ? { text: "抱歉我不太明白", usage: {} } : mock.chat(req)) };
  const { engine, store, clock } = makeEngine({ llm });
  for (let i = 0; i < 3; i++) store.addMessage({ peer: "owner", role: "user", content: `我下周三要去杭州出差 ${i}`, ts: clock.t + i, channel: "test" });
  const before = engine.state.get("owner").reflectedUpTo ?? 0;
  bad = 1;
  assert.equal(await engine.reflect("owner"), null);
  assert.equal(engine.state.get("owner").reflectedUpTo ?? 0, before); // 没推进
  const ok = await engine.reflect("owner"); // 这次模型正常
  assert.ok(ok);
  assert.ok(engine.state.get("owner").reflectedUpTo > before);
  // 一直不行：第 3 次跳过这一批
  store.addMessage({ peer: "owner", role: "user", content: "我养了只猫叫年糕", ts: clock.t + 10, channel: "test" });
  const mid = engine.state.get("owner").reflectedUpTo;
  bad = 99;
  await engine.reflect("owner");
  await engine.reflect("owner");
  assert.equal(engine.state.get("owner").reflectedUpTo, mid);
  await engine.reflect("owner");
  assert.ok(engine.state.get("owner").reflectedUpTo > mid);
  assert.equal(engine.state.get("owner").reflectFails, 0);
  await engine.stop();
});
