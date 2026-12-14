import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadClone, cloneDir } from "../src/clone.js";
import { PROJECT_ROOT } from "../src/config.js";
import { CorpusIndex, buildExchanges, formatExchange, selectAnchors } from "../src/importer/corpus.js";
import { chunkTranscript, mapPrompt, pickChunks } from "../src/importer/distill.js";
import { parseFiles, runImport } from "../src/importer/index.js";
import { assignRoles, parseChat, parseTime } from "../src/importer/parse.js";
import { analyzeStyle, styleGuide } from "../src/importer/style.js";
import { createMockLlm } from "../src/llm/mock.js";
import { Store } from "../src/store.js";
import { Memory } from "../src/memory.js";
import { OWNER_PEER } from "../src/channels/wechat/index.js";
import { TZ, at } from "./helpers.js";

const SAMPLE = fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.txt"));
const sampleMessages = () => assignRoles(parseChat(SAMPLE).messages, { target: "小雨", me: "阿伦" }).messages;

// ---------------- 解析 ----------------
test("解析：WeClone / PyWxDump 的 CSV（表头按 WeClone 源码核对）", () => {
  const csv = `id,MsgSvrID,type_name,is_sender,talker,room_name,msg,src,CreateTime
7,4073926741244663531,文本,1,12345iru2zsmo22,test_person,小马尔代夫,,2024/10/4 11:43
9,2122553892045962801,文本,0,test_person,test_person,我去 好可爱啊,,2024/10/4 11:43
1,7437267147299592543,图片,0,12345iru2zsmo22,test_person,图片,File\\a.dat,2024/10/4 11:42
10,1,系统通知,0,test_person,test_person,你撤回了一条消息,,2024/10/4 11:44
11,2,文本,0,test_person,test_person,"多行
消息 ""带引号""",,2024/10/4 11:45`;
  const r = parseChat(csv, { filename: "test_0_730.csv", tz: TZ });
  assert.equal(r.format, "csv");
  assert.deepEqual(r.messages.map((m) => [m.sender, m.self, m.text, m.type]), [
    ["test_person", false, "[图片]", "image"],
    ["我", true, "小马尔代夫", "text"],
    ["test_person", false, "我去 好可爱啊", "text"],
    ["test_person", false, '多行\n消息 "带引号"', "text"],
  ]);
  assert.equal(r.messages[1].ts, at("2024-10-04 11:43"));
  assert.equal(r.participants[0].name, "test_person");
});

test("解析：带 IsSender / StrContent 列的 CSV，引用消息取标题，表情包变占位符", () => {
  const csv = `localId,TalkerId,Type,SubType,IsSender,CreateTime,Status,StrContent,StrTime,Remark,NickName,Sender
1,5,1,0,0,1700000000,2,在干嘛,2023-11-15 06:13:20,小雨,yuyu,
2,5,1,0,1,1700000060,2,刚下班,2023-11-15 06:14:20,小雨,yuyu,
3,5,49,57,0,1700000100,2,"<?xml version=""1.0""?><msg><appmsg><title>哈哈哈哈笑死</title></appmsg></msg>",2023-11-15 06:15:00,小雨,yuyu,
4,5,47,0,0,1700000200,2,,2023-11-15 06:16:40,小雨,yuyu,
5,5,10000,0,0,1700000300,2,"你撤回了一条消息",2023-11-15 06:18:20,小雨,yuyu,`;
  const r = parseChat(csv, { filename: "chat.csv" });
  assert.deepEqual(r.messages.map((m) => `${m.sender}:${m.text}`), ["小雨:在干嘛", "我:刚下班", "小雨:哈哈哈哈笑死", "小雨:[表情]"]);
  assert.equal(r.messages[0].ts, 1700000000 * 1000);
});

test("解析：QQ 导出的 TXT（去掉开头说明和 QQ 号）、昵称在前的 TXT、逐行「昵称：内容」", () => {
  const qq = `消息记录（此消息记录为文本格式，不支持重新导入）

================================================================
消息分组:我的好友
================================================================
消息对象:小雨
================================================================

2015-03-01 12:00:00 小雨(123456789)
你好呀

2015-03-01 12:00:30 阿伦
在
多行第二行

2015-03-01 12:01:00 小雨(123456789)
[图片]
`;
  const a = parseChat(qq, { filename: "qq.txt", tz: TZ });
  assert.deepEqual(a.messages.map((m) => [m.sender, m.text, m.type]), [["小雨", "你好呀", "text"], ["阿伦", "在\n多行第二行", "text"], ["小雨", "[图片]", "image"]]);
  assert.equal(a.messages[1].ts, at("2015-03-01 12:00") + 30_000);

  const b = parseChat("小雨 2023-05-01 21:03\n在吗\n阿伦 2023-05-01 21:05\n在的\n小雨 2023-05-01 21:05\n哈哈哈哈", { tz: TZ });
  assert.equal(b.format, "txt-昵称在前");
  assert.equal(b.messages.length, 3);

  const c = parseChat("小雨：在吗\n我：咋了\n小雨：今天被领导骂了\n小雨：好烦啊\n我：抱抱");
  assert.equal(c.format, "txt-昵称冒号");
  assert.deepEqual(c.participants.map((p) => [p.name, p.count, p.self]), [["小雨", 3, null], ["我", 2, true]]);
});

test("解析：Telegram 导出、通用 JSON、GBK 编码、认不出来时给出说明", () => {
  const tg = JSON.stringify({ name: "Yu", type: "personal_chat", messages: [{ id: 1, type: "message", date: "2023-01-01T12:00:00", date_unixtime: "1672545600", from: "Yu", text: "hi" }, { id: 2, type: "message", date: "2023-01-01T12:01:00", from: "Allen", text: [{ type: "bold", text: "yo" }, " there"] }, { id: 3, type: "service", date: "2023-01-01T12:02:00" }] });
  assert.deepEqual(parseChat(tg, { filename: "result.json" }).messages.map((m) => m.text), ["hi", "yo there"]);
  const generic = JSON.stringify([{ sender: "小雨", content: "早", time: "2023-05-01 08:00" }, { sender: "我", content: "早呀", time: "2023-05-01 08:01" }]);
  assert.equal(parseChat(generic, { filename: "x.json" }).messages[1].self, true);
  const gbk = Buffer.from([0xd0, 0xa1, 0xd3, 0xea, 0xa3, 0xba, 0xd4, 0xda, 0xc2, 0xf0, 0x0a, 0xce, 0xd2, 0xa3, 0xba, 0xd4, 0xda, 0x0a, 0xd0, 0xa1, 0xd3, 0xea, 0xa3, 0xba, 0xba, 0xc3, 0xb5, 0xc4]);
  assert.deepEqual(parseChat(gbk, { filename: "old.txt" }).messages.map((m) => m.text), ["在吗", "在", "好的"]);
  assert.throws(() => parseChat("这只是一段普通的文字。\n没有任何格式。"), /没认出/);
  assert.throws(() => parseChat("   "), /空/);
});

test("解析：各种时间写法", () => {
  assert.equal(parseTime("2024/10/4 11:43", TZ), at("2024-10-04 11:43"));
  assert.equal(parseTime("2023年5月1日 下午3:05", TZ), at("2023-05-01 15:05"));
  assert.equal(parseTime("2023-05-01 21:03:05", TZ), at("2023-05-01 21:03") + 5000);
  assert.equal(parseTime("1700000000", TZ), 1700000000000);
  assert.equal(parseTime("2023-01-01T12:00:00Z", TZ), Date.parse("2023-01-01T12:00:00Z"));
  assert.equal(parseTime("明天", TZ), null);
});

test("解析：自动判断谁是 TA、谁是你", () => {
  const r = parseChat("小雨：在吗\n我：咋了\n小雨：好烦");
  const roles = assignRoles(r.messages);
  assert.equal(roles.target, "小雨");
  assert.equal(roles.me, "我");
  assert.deepEqual(roles.messages.map((m) => m.who), ["ta", "me", "ta"]);
  assert.throws(() => assignRoles(r.messages, { target: "我", me: "我" }), /同一个人/);
});

// ---------------- 风格 ----------------
test("风格统计：从样例里算出小雨的说话习惯", () => {
  const s = analyzeStyle(sampleMessages(), { tz: TZ });
  assert.equal(s.counts.ta, 115);
  assert.equal(s.len.p50, 6);
  assert.equal(s.turn.p50, 2);
  assert.equal(s.rates.period, 0); // 小雨从不用句号
  assert.ok(s.rates.space > 0.2); // 用空格断句
  assert.equal(s.laugh.form, "哈哈");
  assert.equal(s.laugh.haLen, 5);
  assert.deepEqual(s.topWxEmoji.map((e) => e.text), ["[旺柴]", "[捂脸]"]);
  assert.ok(s.catchphrases.some((c) => c.text === "笑死"));
  assert.ok(!s.catchphrases.some((c) => ["给我", "跟你", "旺柴"].includes(c.text)));
  assert.ok(s.latency.p50 > 5 && s.latency.p50 < 60, JSON.stringify(s.latency));
  assert.ok(s.burstGap.p50 > 0);
  const guide = styleGuide(s).join("\n");
  assert.match(guide, /几乎不用句号/);
  assert.match(guide, /空格/);
  assert.match(guide, /哈哈哈哈哈/);
});

// ---------------- 语料 ----------------
test("真实对话语料：切成「对方说 → TA 回」并能按话题检索", () => {
  const { exchanges, openers } = buildExchanges(sampleMessages());
  assert.ok(exchanges.length >= 35);
  assert.ok(openers.some((o) => /相亲/.test(o.reply)));
  // 同一个人隔了很久又说话，不会和上一轮粘在一起
  assert.ok(!exchanges.some((e) => /骗你的啦\n今天好累/.test(e.reply)));
  const idx = new CorpusIndex([...exchanges, ...openers.map((o) => ({ ...o, prompt: "", source: "opener" }))]);
  assert.match(idx.search("今天又加班了", { k: 3 })[0].reply, /加班/);
  assert.ok(idx.search("我妈又问我们什么时候结婚", { k: 4 }).some((e) => /相亲/.test(e.reply)));
  assert.ok(idx.search("嗯", { k: 3, rng: () => 0.5 }).length > 0); // 太短也会给几段示范
  assert.ok(idx.sampleOpeners(2).length === 2);
  const anchors = selectAnchors(exchanges, { k: 8 });
  assert.equal(anchors.length, 8);
  assert.equal(new Set(anchors.map((a) => a.reply)).size, 8);
  assert.match(formatExchange(exchanges[0]), /^(对方|你)：/m);
});

test("提炼前的分段：按聊天间隙切；默认全部读完，选抽样时才挑", () => {
  const chunks = chunkTranscript(sampleMessages(), { taName: "小雨", meName: "阿伦", tz: TZ, maxChars: 600 });
  assert.ok(chunks.length >= 4);
  assert.match(chunks[0].text, /—— 2025-10-08/);
  assert.match(chunks[0].text, /\[21:02\] 小雨：伦伦/);
  const many = Array.from({ length: 100 }, (_, i) => ({ text: String(i), from: i, to: i }));
  assert.equal(pickChunks(many).length, 100); // 默认：一段不落
  const picked = pickChunks(many, "sample");
  assert.equal(picked.length, 24);
  assert.equal(picked.at(-1).index, 99); // 一定包含最近的
  assert.ok(picked[0].index < 20); // 也会读到很早的
});

test("分段时同一个人几分钟内连发的几条合成一行（名字和时间只写一次）；换人、隔久了、跨天都另起一行", () => {
  const m = (who, text, when) => ({ who, text, ts: at(when) });
  const [c] = chunkTranscript([
    m("ta", "伦伦", "2025-10-08 21:02"), m("ta", "在干嘛呀", "2025-10-08 21:02"), m("ta", "回我", "2025-10-08 21:04"),
    m("me", "刚到家", "2025-10-08 21:05"),
    m("ta", "好滴", "2025-10-08 21:06"), m("ta", "我去洗澡了", "2025-10-08 21:30"),
    m("ta", "晚安", "2025-10-08 23:59"), m("ta", "睡了", "2025-10-09 00:01"),
  ], { taName: "小雨", meName: "阿伦", tz: TZ });
  assert.deepEqual(c.text.split("\n"), [
    "—— 2025-10-08 周三 ——",
    "[21:02] 小雨：伦伦／在干嘛呀／回我",
    "[21:05] 阿伦：刚到家",
    "[21:06] 小雨：好滴",
    "[21:30] 小雨：我去洗澡了",
    "[23:59] 小雨：晚安",
    "—— 2025-10-09 周四 ——",
    "[00:01] 小雨：睡了",
  ]);
  assert.equal(c.count, 8);
  assert.match(mapPrompt({ chunk: c, taName: "小雨", meName: "阿伦" }), /用「／」隔开/);
});

// ---------------- 整条流水线 ----------------
test("导入流水线：生成角色、语料、记忆，并把最近一段聊天接进对话历史", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-imp-"));
  try {
    const steps = [];
    const parsed = parseFiles([{ name: "sample-chat.txt", data: SAMPLE }], { tz: TZ });
    const clone = await runImport({ home, parsed, target: "小雨", me: "阿伦", relation: "女朋友", depth: "quick", llm: createMockLlm(), tz: TZ, onProgress: (p) => steps.push(`${p.step}:${p.status}`) });
    assert.deepEqual([...new Set(steps.filter((s) => s.endsWith(":done")))], ["parse:done", "style:done", "corpus:done", "distill:done", "periods:done", "profile:done", "memory:done"]);
    assert.deepEqual(clone.warnings, []);
    const saved = loadClone(home, clone.id);
    assert.equal(saved.name, "小雨");
    assert.equal(saved.meName, "阿伦");
    assert.equal(saved.taCallsUser, "伦伦");
    assert.equal(saved.anchors.length, 16);
    assert.match(saved.card, /## 说话方式/);
    const store = new Store(path.join(cloneDir(home, clone.id), "data.db"));
    assert.equal(store.countHistory(), 157);
    assert.equal(store.countCorpus(), saved.counts.exchanges + saved.counts.openers);
    assert.equal(store.recentMessages("owner", 100).length, 40);
    assert.equal(store.recentMessages("owner", 1)[0].content, "中午记得吃饭 别又黄焖鸡");
    assert.deepEqual(store.getProfile("owner").map((p) => `${p.key}=${p.value}`), ["称呼=伦伦"]);
    const state = store.getState("owner");
    assert.equal(state.firstMetAt, at("2025-10-08 21:02") + 11_000);
    assert.equal(state.lastUserAt, null); // 导入的旧记录不算"刚聊过"，不会触发 24 小时窗口
    assert.ok(state.reflectedUpTo > 0);
    const mems = store.listMemories("owner");
    assert.ok(mems.length >= 1);
    assert.ok(mems.every((m) => m.source === "import" && m.created_at < at("2025-10-21 00:00")));
    store.close();

    // 再导入同一份：不重复；用已有记录重新整合也能跑
    const again = await runImport({ home, parsed, cloneId: clone.id, depth: "quick", llm: createMockLlm(), tz: TZ });
    assert.equal(again.counts.history, 157);
    const rebuilt = await runImport({ home, cloneId: clone.id, depth: "quick", llm: createMockLlm(), tz: TZ });
    assert.equal(rebuilt.id, clone.id);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("导入流水线：模型挂了也能先用统计结果生成角色，并给出提示", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-imp-"));
  try {
    const broken = { chat: async () => ({ text: "不是 JSON" }) };
    const parsed = parseFiles([{ name: "s.txt", data: SAMPLE }], { tz: TZ });
    const clone = await runImport({ home, parsed, target: "小雨", me: "阿伦", depth: "quick", llm: broken, tz: TZ });
    assert.equal(clone.warnings.length, 1);
    assert.match(clone.warnings[0], /重新整合/);
    assert.match(clone.card, /几乎不用句号/);
    await assert.rejects(runImport({ home, parsed: parseFiles([{ name: "t.txt", data: "A：嗨\nB：嗨\nA：在吗" }]), target: "A", me: "B", llm: broken, tz: TZ }), /太少/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------- 群聊里的第三个人 ----------------
test("群聊：默认不把其他群友的话交给模型（精读、对话例子都不带）；打开开关才带上，重新整合沿用上次的选择", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-grp-"));
  try {
    // 在虚构样例里插进一位虚构群友「小美」，她的话里带个暗号，方便查有没有发出去
    const extra = "\n2025-10-08 21:05:50 小美\n我也刚下班 蓝莓暗号\n2025-10-08 21:05:55 小雨\n小美你也辛苦啦\n";
    const data = Buffer.from(SAMPLE.toString("utf8").replace("2025-10-08 21:06:02 小雨", extra.trim() + "\n2025-10-08 21:06:02 小雨"));
    const parsed = parseFiles([{ name: "group.txt", data }], { tz: TZ });
    const sent = [];
    const mock = createMockLlm();
    const llm = { ...mock, chat: async (req) => (sent.push(JSON.stringify(req)), mock.chat(req)) };
    const steps = [];
    const clone = await runImport({ home, parsed, target: "小雨", me: "阿伦", depth: "quick", llm, tz: TZ, onProgress: (p) => steps.push(p) });
    assert.ok(sent.length > 0);
    assert.ok(!sent.some((s) => s.includes("蓝莓暗号") || s.includes("小美：")), "群友的话发给了模型");
    assert.equal(loadClone(home, clone.id).withOthers, false);
    assert.match(steps.find((p) => p.step === "parse" && p.status === "done").message, /群里其他 1 人的 1 条消息只留在本机/);
    // 对话例子里没有群友说的话，也不把「TA 回群友」当成 TA 回你（TA 自己的话里提到谁不管）
    const corpus = buildExchanges(assignRoles(parsed[0].messages, { target: "小雨", me: "阿伦" }).messages);
    assert.ok(!corpus.exchanges.some((e) => /蓝莓暗号|小美：/.test(e.prompt + e.before + e.reply)));
    assert.ok(!corpus.exchanges.some((e) => e.reply.startsWith("小美你也辛苦啦")));
    assert.ok(buildExchanges(assignRoles(parsed[0].messages, { target: "小雨", me: "阿伦" }).messages, { others: true }).exchanges.some((e) => e.reply.includes("小美你也辛苦啦")));

    // 打开开关：带上
    sent.length = 0;
    await runImport({ home, cloneId: clone.id, depth: "quick", others: true, llm, tz: TZ });
    assert.ok(sent.some((s) => s.includes("蓝莓暗号")));
    assert.equal(loadClone(home, clone.id).withOthers, true);
    // 重新整合不传：沿用上次的选择
    sent.length = 0;
    await runImport({ home, cloneId: clone.id, depth: "quick", llm, tz: TZ });
    assert.ok(sent.some((s) => s.includes("蓝莓暗号")));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("删掉的记忆：重新整合、日常整理都不会再记回来；用户亲口让 TA 记住时以这次为准", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-forget-"));
  try {
    const parsed = parseFiles([{ name: "sample-chat.txt", data: SAMPLE }], { tz: TZ });
    const clone = await runImport({ home, parsed, target: "小雨", me: "阿伦", depth: "quick", llm: createMockLlm(), tz: TZ });
    const dbFile = path.join(cloneDir(home, clone.id), "data.db");
    let store = new Store(dbFile);
    const victim = store.listMemories(OWNER_PEER).find((m) => m.source === "import") ?? store.listMemories(OWNER_PEER)[0];
    assert.ok(victim, "样例导入后应该有记忆");
    assert.equal(store.forgetMemory(victim.id), true);
    assert.ok(!store.listMemories(OWNER_PEER).some((m) => m.content === victim.content));
    store.close();
    // 重新整合：同样的内容不再回来
    await runImport({ home, cloneId: clone.id, depth: "quick", llm: createMockLlm(), tz: TZ });
    store = new Store(dbFile);
    assert.ok(!store.listMemories(OWNER_PEER).some((m) => m.content === victim.content), "删掉的记忆又回来了");
    // 日常整理记忆（模型从聊天里提取）也一样
    const memory = new Memory({ store, now: () => Date.now(), tz: TZ });
    assert.equal(await memory.add(OWNER_PEER, { content: victim.content, kind: "fact", source: "reflect" }), null);
    // 用户自己又让 TA 记住：记上，并且不再拦
    assert.ok(await memory.add(OWNER_PEER, { content: victim.content, kind: "fact", source: "manual" }));
    assert.equal(store.listForgotten(OWNER_PEER).length, 0);
    store.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
