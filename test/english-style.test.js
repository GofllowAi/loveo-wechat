// 英文等拉丁字母聊天的说话习惯：统计、写进提示词、生成后的修正、原话对照的打分、英文占位符。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { App } from "../src/app.js";
import { loadClone, saveClone } from "../src/clone.js";
import { PROJECT_ROOT } from "../src/config.js";
import { Store } from "../src/store.js";
import { toBubbles, tuneLine } from "../src/humanize.js";
import { CorpusIndex } from "../src/importer/corpus.js";
import { assignRoles, isPlaceholder, parseChat } from "../src/importer/parse.js";
import { STYLE_VERSION, analyzeStyle, latinMain, openerShape, styleChips, styleGuide, styleMatch } from "../src/importer/style.js";
import { proactiveDirective } from "../src/prompt.js";
import { TZ } from "./helpers.js";

function styleOf(target) {
  const r = parseChat(fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.en.txt")), { filename: "sample-chat.en.txt", tz: TZ });
  return analyzeStyle(assignRoles(r.messages, { target }).messages, { tz: TZ });
}

test("英文聊天：认出全小写、不打句号、网络缩写、拉长字母；长短按词说", () => {
  const yu = styleOf("Yu");
  assert.equal(yu.v, STYLE_VERSION);
  assert.ok(latinMain(yu));
  assert.ok(yu.latin.allLower > 0.85 && yu.latin.period < 0.05);
  const guide = styleGuide(yu);
  assert.match(guide[0], /个词/);
  assert.ok(guide.includes("几乎全用小写，句首也不大写"));
  assert.ok(guide.includes("几乎不用句号，句子结尾一般什么标点都不加"));
  assert.ok(guide.some((l) => /网络缩写：.*lmao/.test(l)));
  assert.ok(guide.some((l) => /拉长.*nooo/.test(l)));
  assert.ok(!guide.some((l) => /偶尔夹英文/.test(l)), "英文聊天不该说'偶尔夹英文'");
  const phrases = guide.find((l) => l.startsWith("口头禅")) ?? "";
  for (const w of ["the", "you", "at", "all", "going"]) assert.ok(!phrases.includes(`「${w}」`), `口头禅里不该有常用词 ${w}`);
  assert.ok(styleChips(yu).includes("全小写"));
});

test("英文聊天：用句号、正常大小写的人，不会被说成'不用句号'", () => {
  const alan = styleOf("Alan");
  assert.ok(alan.latin.period > 0.3);
  const guide = styleGuide(alan);
  assert.ok(guide.includes("习惯用句号结尾"));
  assert.ok(!guide.includes("几乎不用句号，句子结尾一般什么标点都不加"));
  assert.ok(!guide.some((l) => /小写/.test(l)));
});

test("生成后的修正：TA 全小写、不打句号，就把大写和句号改掉；全大写的强调词留着", () => {
  const yu = styleOf("Yu");
  assert.equal(tuneLine("Haha, that is so funny.", yu), "haha, that is so funny");
  assert.equal(tuneLine("I'm SO tired. Going to bed.", yu), "i'm SO tired going to bed");
  assert.equal(tuneLine("wait...", yu), "wait...");
  assert.equal(tuneLine("see https://Example.com/A.", yu), "see https://Example.com/A");
  // 用句号、正常大小写的人：原样不动
  const alan = styleOf("Alan");
  assert.equal(tuneLine("Sounds good. See you at 7.", alan), "Sounds good. See you at 7.");
  // 夹着汉字的行不按英文规则改
  assert.equal(tuneLine("OK 我知道了", yu), "OK 我知道了");
  assert.deepEqual(toBubbles("Okay.\nI'll be there soon.", { style: yu }), ["okay", "i'll be there soon"]);
});

test("原话对照的吻合度：英文的笑、句号、大小写都认得出来，AI 腔的英文回复分数明显低", () => {
  const real = ["lol no way\nhaha ok", "idk lmao", "omg yes\nbe there in 20"];
  const ai = ["Haha, that is so funny. I understand how you feel.", "Oh no, that sounds tough. Let me know if you need anything.", "Of course! I will be there soon."];
  const same = styleMatch(real, real);
  const bad = styleMatch(real, ai);
  assert.ok(same.score >= 95, `一样的应该接近 100，实际 ${same.score}`);
  assert.ok(bad.score < 60, `AI 腔应该明显低，实际 ${bad.score}`);
  assert.ok(bad.checks.some((c) => c.label === "大小写" && !c.ok));
  assert.match(bad.checks[0].real, /个词/);
});

test("英文导出里的图片、表情占位符：认成占位符，统一成内部写法", () => {
  for (const s of ["[Photo]", "<Media omitted>", "‎image omitted", "sticker omitted", "[Voice message]"]) assert.ok(isPlaceholder(s), s);
  assert.ok(!isPlaceholder("photo of my cat lol"));
  const r = parseChat("2025-10-22 16:30:10 Mia\nlook what i made\n2025-10-22 16:30:13 Mia\n[Photo]\n2025-10-22 16:31:40 Jordan\nis that a hat?\n", { filename: "a.txt", tz: TZ });
  const photo = r.messages.find((m) => m.type === "image");
  assert.equal(photo?.text, "[图片]");
});

test("旧版整合的英文角色：打开时用已导入的聊天记录补算一次新的书写习惯", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-style-v-"));
  try {
    const r = parseChat(fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.en.txt")), { filename: "sample-chat.en.txt", tz: TZ });
    const msgs = assignRoles(r.messages, { target: "Yu", me: "Alan" }).messages;
    const id = "c-oldstyle";
    const old = analyzeStyle(msgs, { tz: TZ });
    delete old.v;
    delete old.latin;
    saveClone(home, { id, name: "Yu", sourceName: "Yu", meName: "Alan", relation: "girlfriend", card: "", style: old, anchors: [], counts: { history: msgs.length } });
    const store = new Store(path.join(home, "clones", id, "data.db"));
    store.addHistory(msgs, "sample-chat.en.txt");
    store.close();
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ llm: { provider: "mock" }, activeClone: id, user: { timezone: TZ } }));
    const app = new App({ home, overrides: { server: { host: "127.0.0.1", port: 0 } } });
    try {
      const saved = loadClone(home, id);
      assert.equal(saved.style.v, STYLE_VERSION);
      assert.ok(saved.style.latin?.allLower > 0.85);
      assert.match(app.engine.stableSystem, /几乎全用小写/);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("英文检索：you、are 这种常用词只算一点，按真正的话题找片段", () => {
  const rows = [
    { id: 1, prompt: "are you there are you up are you ok", reply: "yeah im up", source: "import" },
    { id: 2, prompt: "how did the dentist go", reply: "ugh dentist was awful", source: "import" },
    { id: 3, prompt: "you coming to the game", reply: "cant tonight", source: "import" },
  ];
  const idx = new CorpusIndex(rows);
  assert.equal(idx.search("are you ok after the dentist", { k: 3, rng: () => 0.5 })[0].id, 2);
});

test("主动开口的条数和长短：按 TA 以前主动开口的记录算，英文按词；记录太少用平时的统计；预设角色照旧", () => {
  const yu = styleOf("Yu");
  const openers = ["hey\nyou up", "guess what", "omg alan\nthe cat did it AGAIN\nlook", "morning", "u home yet"].map((reply) => ({ reply }));
  assert.deepEqual(openerShape(openers, yu), { lo: 1, hi: 2, len: 2, unit: "词" });
  assert.deepEqual(openerShape(openers.slice(0, 2), yu), { lo: 2, hi: 3, len: yu.latin.words.p50, unit: "词" });
  assert.equal(openerShape([], null), null);
  assert.match(proactiveDirective("想起对方", [], { lo: 1, hi: 2, len: 6, unit: "词" }), /一次 1~2 条，每条 6 个词左右/);
  assert.match(proactiveDirective("想起对方", [], { lo: 1, hi: 1, len: 9, unit: "字" }), /一次 1 条，每条 9 个字左右/);
  assert.match(proactiveDirective("想起对方"), /发 1~3 条，简短自然/);
});
