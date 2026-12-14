// 心里话：有的模型（比如 deepseek-flash）很少按格式先写心里话。
// 现在三处一起提醒：系统提示末尾的【输出格式】、最后一条消息后面的一句提醒、历史里带上之前的心里话做示范。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMockLlm } from "../src/llm/mock.js";
import { THINK_FORMAT, THINK_NUDGE, thinkNudge, weaveThoughts } from "../src/prompt.js";
import { makeEngine, testConfig } from "./helpers.js";

test("weaveThoughts：之前的心里话插在当时那条回复前面，用户消息不动", () => {
  const rows = [
    { role: "user", content: "在干嘛", ts: 100 },
    { role: "assistant", content: "躺着呢", ts: 110 },
    { role: "user", content: "我加班", ts: 200 },
    { role: "assistant", content: "又加班！！", ts: 210 },
  ];
  const out = weaveThoughts(rows, [{ ts: 105, text: "他终于下班了", mood: "开心" }, { ts: 205, text: "心疼他", mood: "" }]);
  assert.deepEqual(out.map((r) => r.content), ["在干嘛", "（心里：他终于下班了。心情：开心）", "躺着呢", "我加班", "（心里：心疼他）", "又加班！！"]);
  assert.ok(out[1].thought && out[1].role === "assistant");
  assert.equal(rows.length, 4, "不改原数组");
  assert.equal(weaveThoughts(rows, []), rows);
});

test("聊天时三处都提醒先写心里话；关掉心里话就都不带", async () => {
  const { engine, llm } = makeEngine();
  await engine.replyOnce("u", "在干嘛");
  await engine.replyOnce("u", "我今天又加班了");
  const call = llm.calls.filter((c) => c.purpose === "chat").at(-1);
  assert.ok(call.system.at(-1).text.endsWith(THINK_FORMAT), "系统提示最后是输出格式");
  assert.ok(call.messages.at(-1).content.endsWith(THINK_NUDGE), "最后一条后面接提醒");
  // 上一轮的心里话被放回历史，模型照着前面的样子继续写
  const woven = call.messages.filter((m) => m.role === "assistant" && /^（心里：/.test(m.content));
  assert.equal(woven.length, 1);
  // 提醒只加在发给模型的副本上，存下来的聊天记录不带
  assert.ok(!engine.store.recentMessages("u").some((m) => m.content.includes("系统提示")));

  const off = makeEngine({ cfg: testConfig({ mind: { innerThought: false } }) });
  const r = await off.engine.replyOnce("u", "在干嘛");
  const c2 = off.llm.calls.at(-1);
  assert.ok(!c2.system.some((s) => s.text.includes("【输出格式】")));
  assert.ok(!c2.messages.at(-1).content.includes("系统提示"));
  assert.equal(r.thought, "");
});

test("假模型和真模型一致：只有提示词要求时才写心里话，并且不把提醒当成对方说的话", async () => {
  const llm = createMockLlm();
  const ask = (system, content) => llm.chat({ system: [{ text: system }], messages: [{ role: "user", content }], purpose: "chat" });
  const plain = await ask("你是小雨。", "在干嘛");
  assert.ok(!/心里：/.test(plain.text));
  const asked = await ask(`你是小雨。\n\n${THINK_FORMAT}`, `在干嘛\n\n${THINK_NUDGE}`);
  assert.match(asked.text.split("\n")[0], /^（心里：/);
  assert.ok(!asked.text.includes("系统提示"));
});

test("心里话用聊天本身的语言：对方说外语时，提醒里点明别写中文", async () => {
  assert.match(THINK_FORMAT, /用你们平时聊天用的语言写/);
  assert.equal(thinkNudge("今天好累"), THINK_NUDGE);
  assert.equal(thinkNudge("哈哈 ok"), THINK_NUDGE);
  assert.equal(thinkNudge("😂"), THINK_NUDGE); // 只有表情，看不出语言
  for (const said of ["just got off work", "今日は疲れた", "오늘 너무 피곤해", "estoy cansada"]) assert.match(thinkNudge(said), /对方说的不是中文/, said);

  const { engine, llm } = makeEngine();
  const r = await engine.replyOnce("u", "what are you up to");
  assert.match(llm.calls.at(-1).messages.at(-1).content, /对方说的不是中文/);
  assert.ok(!r.bubbles.join("").includes("系统提示"), "假模型也不把提醒当成对方的话");
});

test("英文聊天时模型写成 (Thought: … Mood: …) 也认得出来；不带括号的普通消息不吞", async () => {
  const { extractThought } = await import("../src/humanize.js");
  assert.deepEqual(extractThought("(Thought: he sounds tired, go easy on him. Mood: worried)\nhey you ok?"), { thought: "he sounds tired, go easy on him", mood: "worried", text: "hey you ok?" });
  assert.deepEqual(extractThought("[thinking: finally he texted]\nhiii"), { thought: "finally he texted", mood: "", text: "hiii" });
  assert.deepEqual(extractThought("（心里：he forgot again。心情：a bit sad）\nwhatever"), { thought: "he forgot again", mood: "a bit sad", text: "whatever" });
  // 不带括号的英文就是要发出去的话，不能当成心里话
  assert.equal(extractThought("Thinking: pizza tonight?").text, "Thinking: pizza tonight?");
});

/** 模拟一个经常忘了写心里话的模型：聊天时把第一行心里话去掉。 */
function forgetfulLlm({ failThought = false } = {}) {
  const base = createMockLlm();
  return {
    ...base,
    async chat(req) {
      if (req.purpose === "thought" && failThought) throw new Error("网络断了");
      const res = await base.chat(req);
      if (req.purpose === "chat") res.text = res.text.split("\n").filter((l) => !/^（心里：/.test(l)).join("\n");
      return res;
    },
  };
}

test("模型没写心里话时，回完之后单独补一句心里话；发出去的话不变", async () => {
  const { engine, llm } = makeEngine({ llm: forgetfulLlm() });
  const r = await engine.replyOnce("u", "我今天又加班了");
  assert.ok(r.bubbles.length > 0);
  assert.ok(r.thought.length > 0, "补上了心里话");
  const call = llm.calls.find((c) => c.purpose === "thought");
  assert.ok(call, "单独要了一次心里话");
  assert.equal(call.messages.at(-2).role, "assistant", "让模型看着自己刚发的话补");
  assert.equal(call.messages.at(-2).content, r.bubbles.join("\n"));
  assert.ok(!r.bubbles.some((b) => /心里/.test(b)));

  // 本来就写了心里话的，不多调一次
  const ok = makeEngine();
  await ok.engine.replyOnce("u", "在干嘛");
  assert.ok(!ok.llm.calls.some((c) => c.purpose === "thought"));

  // 补心里话失败也不影响回复
  const bad = makeEngine({ llm: forgetfulLlm({ failThought: true }) });
  const r2 = await bad.engine.replyOnce("u", "在干嘛");
  assert.ok(r2.bubbles.length > 0);
  assert.equal(r2.thought, "");
});
