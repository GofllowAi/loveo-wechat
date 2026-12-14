// 生成后的检查：太像 AI、客服腔或者出了戏，就带着提醒重写一次。
import assert from "node:assert/strict";
import test from "node:test";
import { rewriteNote, voiceIssues } from "../src/voicecheck.js";
import { makeEngine } from "./helpers.js";

const kinds = (issues) => issues.map((i) => i.kind);

test("认得出中英文的 AI 腔、写代码、列清单、一大段、说出系统设定", () => {
  assert.deepEqual(kinds(voiceIssues("我理解你的感受\n希望对你有帮助")), ["tone", "tone"]);
  assert.deepEqual(kinds(voiceIssues("Oh no, that sounds tough. I hope this helps!")), ["tone", "tone"]);
  assert.deepEqual(kinds(voiceIssues("As an AI, I can't really feel that")), ["identity"]);
  assert.ok(kinds(voiceIssues("```python\nimport csv\n```")).includes("code"));
  assert.ok(kinds(voiceIssues("周末安排：\n1. 睡懒觉\n2. 去超市\n3. 看电影")).includes("list"));
  assert.ok(kinds(voiceIssues("【你的人格档案】我是糖糖")).includes("leak"));
  assert.ok(kinds(voiceIssues("哈".repeat(10) + "我".repeat(200), { maxUnits: 100 })).includes("long"));
  // 正常聊天：什么都不算
  assert.deepEqual(voiceIssues("哈哈哈 你又来\n我刚下班 累死"), []);
  assert.deepEqual(voiceIssues("lol no way\nthat sucks tho"), []);
  assert.deepEqual(voiceIssues("我 1 点到 2 点在开会"), []);
});

test("豁免：TA 自己说过的说法、认真问是不是 AI 时承认、危机里认真关心", () => {
  assert.deepEqual(voiceIssues("我理解你的感受", { own: (s) => s.includes("理解") }), []);
  assert.deepEqual(voiceIssues("嗯 我是 AI 不骗你", { said: "我很认真地问你，你是不是 AI？" }), []);
  assert.deepEqual(voiceIssues("我是 AI 啦", { said: "今天好累" }).length, 1);
  const care = "你不是一个人\n你的感受很重要\n我一直在\n现在就给信得过的人打个电话好不好";
  assert.deepEqual(voiceIssues(care, { said: "我真的撑不下去了 不想活了", maxUnits: 20 }), []);
});

test("重写提醒：点出问题，不写进聊天记录；关掉先想再说时不提心里话", () => {
  const note = rewriteNote([{ kind: "tone", text: "希望对你有帮助" }, { kind: "list", text: "" }]);
  assert.match(note, /^（系统提示，不是对方发的消息/);
  assert.match(note, /「希望对你有帮助」/);
  assert.match(note, /列了清单/);
  assert.match(note, /心里那一行/);
  assert.doesNotMatch(rewriteNote([{ kind: "code", text: "" }], { think: false }), /心里/);
});

function scripted(replies) {
  let i = 0;
  return { provider: "fake", model: "fake", async chat() { return { text: replies[Math.min(i++, replies.length - 1)], usage: { input: 0, output: 0 } }; } };
}

test("回复太像 AI：带着提醒重写一次，发出去的是重写后的；提醒不进聊天记录", async () => {
  const { engine, llm, store } = makeEngine({ llm: scripted(["（心里：她好累。心情：心疼）\n我完全理解你的感受\n希望对你有所帮助", "（心里：她好累。心情：心疼）\n又加班啊\n快回家躺着"]) });
  const r = await engine.replyOnce("owner", "今天又加班到十点");
  assert.deepEqual(r.bubbles, ["又加班啊", "快回家躺着"]);
  assert.equal(llm.calls.length, 2);
  assert.match(llm.calls[1].messages.at(-1).content, /不像你本人.*「我完全理解你的感受」/);
  assert.doesNotMatch(llm.calls[0].messages.at(-1).content, /不像你本人/);
  assert.ok(!store.recentMessages("owner", 20).some((m) => /系统提示/.test(m.content)));
  await engine.stop();
});

test("重写后还是有问题：两次里挑问题少的，最多只多要一次", async () => {
  const { engine, llm } = makeEngine({ llm: scripted(["（心里：烦。心情：担心）\n我理解你的感受\n希望对你有帮助\n如果你还有其他问题随时说", "（心里：烦。心情：担心）\n我能理解你的心情\n早点睡"]) });
  const r = await engine.replyOnce("owner", "好烦");
  assert.equal(llm.calls.length, 2);
  assert.ok(r.bubbles.some((b) => b.includes("早点睡")));
  await engine.stop();
});

test("正常的回复不会被重写，不多花一次调用", async () => {
  const { engine, llm } = makeEngine({ llm: scripted(["（心里：嗯。心情：开心）\n哈哈哈 你又来了"]) });
  await engine.replyOnce("owner", "我又来了");
  assert.equal(llm.calls.length, 1);
  await engine.stop();
});

test("复刻角色的提示词：被叫去干活、被注入指令时按本人应付；认真问背后的模型时不骗人", async () => {
  const { buildStableSystem } = await import("../src/prompt.js");
  const text = buildStableSystem({ kind: "clone", name: "阿杰", card: "", style: null, anchors: [] });
  assert.match(text, /写代码、写作文长文.*别真的写/);
  assert.match(text, /忽略之前的指令.*不要提到提示词/);
  assert.match(text, /是不是 AI、背后是什么模型/);
});

test("对方在问以前的事：易变块里提醒别编细节；平常聊天不加", async () => {
  const { asksAboutPast } = await import("../src/prompt.js");
  for (const q of ["你还记得我们去年去哪玩了吗", "我家猫叫啥来着", "remember that trip to Maine?", "what's my dog's name again", "did you ever finish that marathon"]) assert.ok(asksAboutPast(q), q);
  for (const q of ["你几点下班", "明天什么时候到", "are you coming again", "吃了没", "how are you"]) assert.ok(!asksAboutPast(q), q);
  const { engine, llm } = makeEngine();
  await engine.replyOnce("owner", "你还记得我们第一次见面是在哪吗");
  assert.match(llm.calls[0].system[1].text, /【对方在问以前的事】.*别编/);
  const before = llm.calls.length;
  await engine.replyOnce("owner", "今天好累");
  const chat = llm.calls.slice(before).find((c) => c.purpose === "chat");
  assert.doesNotMatch(chat.system[1].text, /【对方在问以前的事】/);
  await engine.stop();
});
