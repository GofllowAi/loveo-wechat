// 精细化整合：逐段精读 → 按时间线归纳 → 整合档案并核对原话 → AI 整理长期记忆。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renderCard } from "../src/brain.js";
import { loadClone, cloneDir } from "../src/clone.js";
import { PROJECT_ROOT } from "../src/config.js";
import { CHUNK_CHARS, distill, estimateWork, groupPeriods, memoryPrompt, quoteChecker, verifyQuotes } from "../src/importer/distill.js";
import { parseFiles, runImport, estimateCalls } from "../src/importer/index.js";
import { createMockLlm } from "../src/llm/mock.js";
import { Store } from "../src/store.js";
import { TZ, at } from "./helpers.js";

const TA = ["笑死我了", "你们老板是魔鬼吧", "快去点外卖", "我今天夜班来了三个急诊", "嗯嗯好滴", "别又熬夜啊"];

test("核对原话：聊天记录里找得到的留下，编出来的去掉；口头禅只留 TA 真说过的", () => {
  const ok = quoteChecker(TA);
  assert.equal(ok("你们老板是魔鬼吧"), true);
  assert.equal(ok("你们老板 是魔鬼吧！"), true); // 标点、空格不算
  assert.equal(ok("笑死"), true);
  assert.equal(ok("我今天夜班来了3个急诊"), true); // 长句个别字不同也算
  assert.equal(ok("宝贝我好想你"), false);
  const { brain, checked, removed } = verifyQuotes({
    reactions: [
      { k: "对方说加班", v: "先骂老板，再催他点外卖：「你们老板是魔鬼吧」「宝贝我永远支持你」" },
      { k: "对方说想她", v: "「我也超级超级想你呀」" },
    ],
    speech: ["爱说「笑死」"],
    catchphrases: ["笑死", "嗯嗯", "爱你哟（常用）", "好滴"],
  }, TA);
  assert.equal(brain.reactions.length, 1); // 第二条只有编出来的原话，整条去掉
  assert.equal(brain.reactions[0].v, "先骂老板，再催他点外卖：「你们老板是魔鬼吧」");
  assert.deepEqual(brain.catchphrases, ["笑死", "嗯嗯", "好滴"]);
  assert.equal(brain.speech[0], "爱说「笑死」");
  assert.ok(checked >= 6);
  assert.equal(removed, 3);
});

test("时间线：按月分时期，太多就合并相邻的，最多 18 个", () => {
  const d = (i, date) => ({ index: i, to: at(`${date} 20:00`), mood: "", topics: [], life: [], events: [], concerns: [], relationship: "" });
  const p = groupPeriods([d(0, "2024-01-03"), d(1, "2024-01-20"), d(2, "2024-02-10"), d(3, "2024-04-01")], { tz: TZ });
  assert.deepEqual(p.map((x) => [x.when, x.items.length]), [["2024 年 1 月", 2], ["2024 年 2 月", 1], ["2024 年 4 月", 1]]);
  const many = Array.from({ length: 40 }, (_, i) => d(i, `${2021 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-15`));
  const merged = groupPeriods(many, { tz: TZ });
  assert.equal(merged.length, 18);
  assert.equal(merged.reduce((n, x) => n + x.items.length, 0), 40); // 一段都不丢
  assert.match(merged[0].when, /^2021 年 1 月 ~ /);
});

test("整理长期记忆：同一件事合并、前后变化合成一条，模型漏掉的原样补上（不丢事）", async () => {
  const chunks = [{ index: 0, text: "…", from: at("2024-03-01 10:00"), to: at("2024-03-01 22:00") }];
  const llm = {
    async chat({ purpose, messages }) {
      if (purpose === "distill-map") {
        return { text: JSON.stringify({ user_facts: ["对方在上海工作", "对方搬去北京上班了", "对方对芒果过敏"], ta_catchphrases: ["笑死"] }) };
      }
      if (purpose === "distill-memory") {
        assert.match(messages[0].content, /对方在上海工作（1 次，2024-03-01）/);
        // 只返回合并后的一条，漏掉了"芒果过敏"
        return { text: JSON.stringify({ memories: [{ content: "对方以前在上海工作，后来搬去北京上班了", from: [1, 2], importance: 7, valence: 0, arousal: 0.3 }] }) };
      }
      return { text: "{}" };
    },
  };
  const r = await distill({ llm, chunks, taName: "小雨", meName: "阿伦", taTexts: TA, tz: TZ });
  const facts = r.userFacts.map((f) => f.text);
  assert.deepEqual(facts.sort(), ["对方以前在上海工作，后来搬去北京上班了", "对方对芒果过敏"].sort());
  const merged = r.userFacts.find((f) => /北京/.test(f.text));
  assert.equal(merged.importance, 7);
  assert.equal(merged.count, 2);
  assert.ok(r.userFacts.find((f) => /芒果/.test(f.text)).importance >= 1);
  assert.deepEqual(r.brain.catchphrases, ["笑死"]); // 整合失败时用精读材料兜底，也照样核对过原话
  assert.match(memoryPrompt({ kind: "event", taName: "小雨", meName: "阿伦", items: [{ text: "一起去看海", count: 2, ts: null, date: "2024-05-20" }] }), /1\. 一起去看海（2 次，2024-05-20）[\s\S]*用「我」指代小雨、「对方」指代阿伦/);
});

test("整条流水线（离线演示模型）：多出时间线、口头禅、看法、常聊的话题，记忆带重要程度", async () => {
  // 把样例聊天复制到不同月份，模拟一段跨好几个月的记录
  const base = fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.txt"), "utf8");
  const months = ["01", "03", "05", "07"];
  const text = months.map((mm) => base.replace(/20\d{2}-\d{2}-(\d{2})/g, `2025-${mm}-$1`)).join("\n");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-distill-"));
  try {
    const steps = [];
    const parsed = parseFiles([{ name: "多个月.txt", data: Buffer.from(text) }], { tz: TZ });
    const clone = await runImport({ home, parsed, target: "小雨", me: "阿伦", relation: "女朋友", llm: createMockLlm(), tz: TZ, onProgress: (p) => steps.push(`${p.step}:${p.status}`) });
    assert.deepEqual(clone.warnings, []);
    for (const s of ["distill", "periods", "profile", "memory"]) assert.ok(steps.includes(`${s}:done`), s);
    const saved = loadClone(home, clone.id);
    assert.ok(saved.periods.length >= 2, "按时间分出了几个时期");
    assert.ok(saved.brain.chapters.length >= 2, "档案里有「你们一路走来」");
    assert.ok(saved.brain.catchphrases.includes("笑死"));
    assert.ok(saved.brain.topics.length > 0);
    assert.match(renderCard(saved.brain, { name: "小雨", meName: "阿伦" }), /你和阿伦一路走来[\s\S]*口头禅/);
    const store = new Store(path.join(cloneDir(home, clone.id), "data.db"));
    try {
      const mems = store.listMemories("owner");
      assert.ok(mems.some((m) => m.importance === 7), "重要程度来自 AI 整理");
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("预估调用次数：包含时间线归纳和整理记忆", () => {
  assert.ok(estimateCalls(CHUNK_CHARS * 30, "full") > 30 + 1);
  assert.ok(estimateCalls(CHUNK_CHARS * 100, "sample") < estimateCalls(CHUNK_CHARS * 100, "full"));
});

test("预估时间：同时读几段就快几倍，给一个少则~多则的范围", () => {
  const one = estimateWork(75, { concurrency: 1 });
  const six = estimateWork(75, { concurrency: 6 });
  assert.equal(one.calls, six.calls);
  assert.ok(six.seconds[0] < six.seconds[1]);
  assert.ok(six.seconds[1] < one.seconds[1] / 3);
  assert.ok(six.seconds[1] < 30 * 60, "2MB 左右的记录，同时读 6 段，半小时内读完");
});

test("整合中实时给出剩余时间；服务商限流时自动少开几路", async () => {
  let inFlight = 0, peak = 0, limited = 0;
  const llm = {
    async chat({ purpose, stream }) {
      assert.equal(stream, true, "整合时都用流式接收，长回复不会整段超时");
      inFlight++; peak = Math.max(peak, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 5));
        if (purpose === "distill-map" && limited < 1 && inFlight > 2) {
          limited++;
          throw Object.assign(new Error("429 too many requests"), { status: 429 });
        }
        return { text: JSON.stringify(purpose === "distill-map" ? { user_facts: ["对方在上海工作"] } : {}) };
      } finally { inFlight--; }
    },
  };
  const chunks = Array.from({ length: 30 }, (_, i) => ({ index: i, text: "…", from: at(`2024-0${1 + (i % 9)}-01 10:00`), to: at(`2024-0${1 + (i % 9)}-01 22:00`) }));
  const events = [];
  await distill({ llm, chunks, taName: "小雨", meName: "阿伦", taTexts: TA, tz: TZ, concurrency: 6, onProgress: (e) => events.push(e) });
  const running = events.filter((e) => e.status === "running");
  assert.ok(running.length > 0 && running.every((e) => Number.isFinite(e.eta) && e.eta > 0), "每次进度都带着预计还要几秒");
  assert.ok(peak <= 6);
  assert.equal(limited, 1);
  assert.ok(running.at(-1).parallel <= 3, "限流之后改成同时读 3 段");
});
