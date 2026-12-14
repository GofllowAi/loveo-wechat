import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { applySchedule, habitsOf } from "../src/app.js";
import { backupAll, exportClone, importCloneFile, isUsableBackup, listBackups, removeBackupsOf } from "../src/backup.js";
import { brainFromText, renderCard } from "../src/brain.js";
import { cloneDir, loadClone, personaFromClone, saveClone } from "../src/clone.js";
import { PROJECT_ROOT } from "../src/config.js";
import { Companion } from "../src/engine.js";
import { planDelivery } from "../src/humanize.js";
import { buildExchanges, formatExchange } from "../src/importer/corpus.js";
import { mapPrompt, reducePrompt } from "../src/importer/distill.js";
import { assignRoles, parseChat } from "../src/importer/parse.js";
import { analyzeStyle, analyzeTiming, styleMatch, timingLines } from "../src/importer/style.js";
import { createMockLlm } from "../src/llm/mock.js";
import { Memory } from "../src/memory.js";
import { rhythmAt } from "../src/mind.js";
import { Store } from "../src/store.js";
import { DAY, MINUTE } from "../src/util/time.js";
import { mulberry32 } from "../src/util/misc.js";
import { TZ, at, fakeChannel, makeEngine, persona, spy, testConfig } from "./helpers.js";

const SEC = 1000;
const msg = (who, text, ts) => ({ who, sender: who === "ta" ? "小雨" : "阿伦", text, ts, type: "text" });

/** 合成一段聊天：聊得正热时 TA 10 秒左右回；隔了一阵再来时 TA 20 分钟左右回；深夜更慢；连发时每秒 2 个字。 */
function syntheticChat() {
  const out = [];
  let t = at("2025-10-01 09:00");
  for (let day = 0; day < 12; day++) {
    for (const hour of [10, 15, 20, 1]) {
      t = at("2025-10-01 00:00") + day * DAY + hour * 3_600_000 + (hour === 1 ? DAY : 0);
      const slow = hour === 1 ? 3 : 1;
      // 隔了很久，对方开口 → TA 慢回
      out.push(msg("me", "在吗", t));
      t += 20 * MINUTE * slow;
      out.push(msg("ta", "在", t));
      t += 4 * SEC;
      out.push(msg("ta", "刚刚在忙呢", t)); // 5 个字，间隔 4 秒 → 约 1.25 字/秒
      // 接着聊 → TA 快回
      for (let k = 0; k < 3; k++) {
        t += 30 * SEC;
        out.push(msg("me", `那晚上吃什么${k}`, t));
        t += 10 * SEC * slow;
        out.push(msg("ta", "火锅吧", t));
        t += 3 * SEC;
        out.push(msg("ta", "好久没吃了", t));
      }
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

test("回复速度从聊天记录里算：聊得正热时快、隔一阵再聊时慢、深夜慢，还有打字速度", () => {
  const style = analyzeStyle(syntheticChat(), { tz: TZ });
  const t = style.timing;
  assert.ok(t.hot.p50 < 40, `hot=${t.hot.p50}`);
  assert.ok(t.cold.p50 > 15 * 60, `cold=${t.cold.p50}`);
  assert.ok(t.avg > t.hot.p50 && t.avg < t.cold.p50);
  assert.ok(t.bands.night > 1.5, JSON.stringify(t.bands));
  assert.ok(t.cps > 1 && t.cps < 2.5, `cps=${t.cps}`);
  const lines = timingLines(t);
  assert.match(lines[0], /^平均 \d+ 分钟回一次/);
  assert.match(lines.join("\n"), /聊得正热时一般 .+就回；隔了一阵再聊，一般 .+才回/);
  assert.match(lines.join("\n"), /深夜回得慢一些/);
});

test("发消息的节奏照着数据来：聊得正热时按热的分布，隔了一阵按冷的分布", () => {
  const timing = { n: 50, avg: 300, p25: 8, p50: 15, p75: 60, p90: 900, hot: { p25: 5, p50: 10, p75: 15, p90: 30 }, cold: { p25: 600, p50: 1200, p75: 1800, p90: 3000 }, bands: { night: 2 }, cps: 2 };
  const median = (opts) => {
    const rng = mulberry32(5);
    const xs = Array.from({ length: 300 }, () => planDelivery(["好的呀"], { style: { timing }, rng, ...opts }).readDelayMs).sort((a, b) => a - b);
    return xs[150];
  };
  assert.ok(Math.abs(median({ hot: true }) - 10_000) < 3000);
  assert.ok(Math.abs(median({ hot: false }) - 1_200_000) < 250_000);
  assert.ok(median({ hot: true, band: "night" }) > median({ hot: true, band: "afternoon" }) * 1.6);
  assert.ok(median({ hot: false, realism: "faster" }) <= 180_000);
  // 打字速度用 TA 自己的：3 个字、每秒 2 个字 ≈ 1.5 秒
  const typing = planDelivery(["好的呀"], { style: { timing }, rng: mulberry32(1) }).items[0].typingMs;
  assert.ok(typing > 1200 && typing < 2600, `typing=${typing}`);
});

test("TA 还没看手机时你又发了几条：不重新计时，到点一起回", async () => {
  const p = persona();
  const style = { timing: { n: 10, avg: 60, p25: 60, p50: 60, p75: 60, p90: 60, hot: { p25: 60, p50: 60, p75: 60, p90: 60 }, cold: { p25: 60, p50: 60, p75: 60, p90: 60 }, bands: {}, cps: 3 } };
  const clock = { t: at("2026-11-14 15:00") };
  const waits = [];
  const sleep = (ms, signal) => {
    waits.push(ms);
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener("abort", resolve, { once: true });
      if (waits.length > 1) resolve();
    });
  };
  const cfg = testConfig({ humanize: { speed: 1, debounceMs: 0 } });
  const engine = new Companion({ cfg, store: new Store(":memory:"), llm: createMockLlm(), persona: { ...p, style }, now: () => clock.t, rng: mulberry32(2), sleep });
  const ch = engine.attach(fakeChannel());
  const first = engine.receive({ channel: ch, peer: "u", text: "在吗" });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(Math.abs(waits[0] - 60_000) < 1000);
  clock.t += 20_000; // 过了 20 秒，你又发了一条
  await engine.receive({ channel: ch, peer: "u", text: "下班了没" });
  await first;
  await new Promise((r) => setTimeout(r, 30));
  const reread = waits.find((w, i) => i > 0 && w > 30_000);
  assert.ok(reread && Math.abs(reread - 40_000) < 1000, JSON.stringify(waits)); // 剩下的 40 秒，而不是重新等 60 秒
  await engine.stop();
});

// ---------------- 原话对照 ----------------
const messages = assignRoles(parseChat(fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.txt"))).messages, { target: "小雨", me: "阿伦" }).messages;
const { exchanges } = buildExchanges(messages);

function cloneEngine(cfg = testConfig()) {
  const store = new Store(":memory:");
  store.replaceCorpus(["import"], exchanges.map((e) => ({ ...e, source: "import" })));
  const persona = personaFromClone({ id: "c-test", name: "小雨", relation: "女朋友", meName: "阿伦", card: "## 你是谁\n你是小雨。", style: analyzeStyle(messages, { tz: TZ }), counts: { history: messages.length } });
  const llm = spy(createMockLlm());
  const engine = new Companion({ cfg, store, llm, persona, now: () => at("2025-11-01 20:00"), rng: mulberry32(4) });
  return { engine, store, llm };
}

test("原话对照：抽真实对话让 TA 重答，不写聊天记录，参考里不带这段原话本身；觉得不像的原话以后优先参考", async () => {
  const { engine, store, llm } = cloneEngine();
  const r = await engine.rehearse("owner", { k: 4 });
  assert.equal(r.samples.length, 4);
  assert.equal(store.countMessages("owner"), 0);
  for (const [i, s] of r.samples.entries()) {
    assert.ok(s.real && s.clone && s.prompt && s.id);
    const volatile = llm.calls[i].system[1].text;
    assert.ok(!volatile.includes(formatExchange({ before: s.before, prompt: s.prompt, reply: s.real })), "参考里混进了原话本身");
    // 示范对话、检索参考里，都不能有 TA 当时回的这几句（不然就是抄答案）
    const all = llm.calls[i].system.map((x) => x.text).join("\n");
    for (const line of s.real.split("\n").filter((l) => l.trim().length >= 4)) assert.ok(!all.includes(`你：${line}`), `提示词里有原话：${line}`);
  }
  assert.ok(r.match.score >= 0 && r.match.score <= 100 && r.match.checks.length === 5);
  assert.ok(engine.rateRehearsal(r.samples[0].id, false));
  assert.equal(store.allCorpus().find((x) => x.id === r.samples[0].id).weight, 2.5);
});

test("不像？纠正哪一句就改哪一句：对话里换成改过的说法，之后换个说法问也照着回", async () => {
  const { engine, store, llm } = cloneEngine();
  const a = await engine.replyOnce("owner", "到家了吗");
  const b = await engine.replyOnce("owner", "晚上吃的啥");
  assert.ok(a.turn && b.turn && a.bubbles.length && b.bubbles.length);
  // 改的是前一句（不是最近那句）
  assert.ok(engine.correct("owner", "到啦 / 腿都站麻了 / 你吃饭没", { turn: a.turn }));
  const fb = store.allCorpus().filter((r) => r.source === "feedback");
  assert.equal(fb.length, 1);
  assert.equal(fb[0].prompt, "到家了吗");
  const hist = store.recentMessages("owner", 20);
  const replyA = hist.filter((m) => m.id > a.turn && m.id < b.turn).map((m) => m.content).join("\n");
  assert.equal(replyA, "到啦\n腿都站麻了\n你吃饭没");
  assert.ok(hist.filter((m) => m.id > b.turn).map((m) => m.content).join("\n").includes(b.bubbles[0]), "后一句没被动");

  // 换个说法问：纠正过的说法单独列出来、要求照着回；不再混在"不要照抄"的参考里
  const lastChat = () => llm.calls.filter((c) => c.purpose === "chat").at(-1);
  await engine.replyOnce("owner", "你到家了没呀");
  const sys = lastChat().system[1].text;
  assert.match(sys, /这种话你就是这么回的[\s\S]*对方：到家了吗\n你：到啦\n你：腿都站麻了\n你：你吃饭没/);
  const examples = sys.split("【这种话你就是这么回的")[0];
  assert.ok(!examples.includes("你：腿都站麻了"));
  // 下一轮发给模型的对话里，前面那句已经是改过的
  assert.ok(lastChat().messages.some((m) => m.role === "assistant" && m.content.includes("腿都站麻了")));
  // 不相干的话不会带上它
  await engine.replyOnce("owner", "周末想去看电影");
  assert.ok(!lastChat().system[1].text.includes("这种话你就是这么回的"));

  // 原话对照里点了「不像」的原话，同样算纠正过的
  const ex = store.allCorpus().find((r) => r.source === "import" && r.prompt.includes("加班"));
  engine.rateRehearsal(ex.id, false);
  assert.ok(engine.corpus.corrections(ex.prompt).some((r) => r.id === ex.id));
});

test("TA 只写了心里话、没说出一句话：再要一次，不会干晾着", async () => {
  let n = 0;
  const llm = { provider: "mock", model: "m", async chat() { n++; return { text: n === 1 ? "（心里：他问我到没到家。心情：开心）" : "到啦", usage: {} }; } };
  const { engine } = makeEngine({ llm });
  const r = await engine.replyOnce("owner", "到家了吗");
  assert.deepEqual(r.bubbles, ["到啦"]);
  assert.equal(n, 2);
  assert.match(r.thought, /到没到家/);
});

test("吻合度：一样的说话习惯接近 100，差得远的明显低", () => {
  const real = ["啊\n又出差", "笑死\n哈哈哈哈", "好"];
  assert.equal(styleMatch(real, real).score, 100);
  const far = styleMatch(real, ["好的。我知道了，你出差的时候一定要注意身体，按时吃饭。", "这件事情确实很有意思。", "好的。"]);
  assert.ok(far.score < 60, `score=${far.score}`);
  assert.ok(far.checks.some((c) => !c.ok));
});

// ---------------- 调优选项 ----------------
test("调优选项：消息长短、记性、作息、主动找你", async () => {
  const short = cloneEngine(testConfig({ humanize: { length: "shorter" } })).engine;
  const normal = cloneEngine().engine;
  assert.ok(short._limits().maxLen < normal._limits().maxLen);
  await short.replyOnce("owner", "今天好累");
  assert.match(short.llm.calls.at(-1).system[1].text, /回得比平时更简短/);

  const store = new Store(":memory:");
  const now = at("2026-11-14 20:00");
  const forget = new Memory({ store, now: () => now + 400 * DAY, tz: TZ });
  const never = new Memory({ store, now: () => now + 400 * DAY, tz: TZ, forgetting: "never" });
  store.addMemory({ peer: "u", kind: "fact", content: "对方不吃香菜", importance: 5, now, stability: 5 });
  assert.equal((await forget.recall("u", "香菜", { touch: false }))[0].fuzzy, true);
  assert.equal((await never.recall("u", "香菜", { touch: false }))[0].fuzzy, false);

  const p = { ...persona(), wake: "09:00", sleep: "00:30" };
  const threeAm = at("2026-11-15 03:00");
  assert.equal(rhythmAt(p, threeAm, TZ).state, "asleep");
  assert.equal(rhythmAt(applySchedule(p, { mode: "always" }), threeAm, TZ).state, "free");
  assert.equal(applySchedule(p, { mode: "custom", wake: "06:00", sleep: "22:00" }).sleep, "22:00");
  assert.equal(applySchedule(p, { mode: "custom", wake: "坏的", sleep: "22:00" }).sleep, "00:30");

  assert.equal(cloneEngine(testConfig({ proactive: { level: "off" } })).engine._proactiveCfg().enabled, false);
  assert.equal(cloneEngine(testConfig({ proactive: { level: "less" } })).engine._proactiveCfg().maxPerDay, 1);
  const habits = habitsOf(analyzeStyle(messages, { tz: TZ }));
  assert.match(habits.length, /每条一般 \d+ 个字/);
  assert.ok(habits.speed.length >= 1);
});

test("整合时让模型总结 TA 遇到各种事情时怎么回（带原话），脑子里能看、能改", () => {
  assert.match(mapPrompt({ chunk: { text: "…" }, taName: "小雨", meName: "阿伦" }), /ta_reactions/);
  assert.match(reducePrompt({ taName: "小雨", meName: "阿伦", relation: "", notes: "", material: { ...Object.fromEntries("basics traits values likes dislikes habits people life emotions style concerns view taCalls userCalls relationship events jokes sensitive".split(" ").map((k) => [k, []])), reactions: ["对方说加班：你们老板是魔鬼吧（3）"] }, styleLines: [], span: "" }), /遇到事情时的典型回法[\s\S]*魔鬼/);
  const brain = brainFromText({ reactions: "对方说加班：先骂老板「你们老板是魔鬼吧」\n对方说想我：嘴硬「谁想你了」" });
  assert.equal(brain.reactions.length, 2);
  assert.match(renderCard(brain, { name: "小雨" }), /遇到这些情况，你通常这样回[\s\S]*魔鬼/);
});

// ---------------- 长期保存 ----------------
function homeWithClone() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-bak-"));
  const clone = saveClone(home, { id: "c-abcd1234", name: "小雨", relation: "女朋友", style: null, counts: { history: 2 }, brain: { likes: ["火锅"] } });
  const store = new Store(path.join(cloneDir(home, clone.id), "data.db"));
  store.addMemory({ peer: "owner", kind: "fact", content: "对方不吃香菜", importance: 6, now: 1 });
  store.replaceCorpus(["import"], [{ before: "", prompt: "下班了", reply: "辛苦啦", ts: 1 }]);
  return { home, clone, store };
}

test("导出成一个文件，再导入：聊天语料、记忆、人格全部都在，变成一个新角色", () => {
  const { home, clone, store } = homeWithClone();
  const file = exportClone(home, clone.id, path.join(home, "out", "小雨.niannian"));
  store.close();
  const copy = importCloneFile(home, file);
  assert.notEqual(copy.id, clone.id);
  assert.equal(copy.name, "小雨");
  assert.deepEqual(loadClone(home, copy.id).brain.likes, ["火锅"]);
  const s2 = new Store(path.join(cloneDir(home, copy.id), "data.db"));
  assert.equal(s2.listMemories("owner")[0].content, "对方不吃香菜");
  assert.equal(s2.allCorpus()[0].reply, "辛苦啦");
  s2.close();
  const raw = new DatabaseSync(path.join(cloneDir(home, copy.id), "data.db"));
  assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'niannian_meta'").get().n, 0);
  raw.close();
  // 不是 loveo 的文件，给出能看懂的提示
  const bogus = path.join(home, "bogus.niannian");
  new DatabaseSync(bogus).close();
  assert.throws(() => importCloneFile(home, bogus), /不是 loveo 导出的文件/);
  fs.rmSync(home, { recursive: true, force: true });
});

test("每天自动备份一次，同一天不重复，只保留最近几天", () => {
  const { home, store } = homeWithClone();
  const day1 = at("2026-11-20 10:00");
  assert.equal(backupAll(home, { now: day1, tz: TZ }).files.length, 1);
  assert.equal(backupAll(home, { now: day1 + 3_600_000, tz: TZ }).skipped, true);
  for (let i = 1; i <= 4; i++) backupAll(home, { now: day1 + i * DAY, tz: TZ, keep: 3 });
  const list = listBackups(home);
  assert.deepEqual(list.map((b) => b.day), ["2026-11-24", "2026-11-23", "2026-11-22"]);
  assert.ok(list[0].files[0].endsWith(".loveo") && list[0].size > 0);
  // 备份文件本身就能导入
  const restored = importCloneFile(home, path.join(list[0].dir, list[0].files[0]));
  assert.equal(restored.name, "小雨");
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test("导入 TA：文件中间坏了，直接说损坏，不留下半个角色", () => {
  const { home, store } = homeWithClone();
  const id = fs.readdirSync(path.join(home, "clones"))[0];
  const file = exportClone(home, id, path.join(home, "x.loveo"));
  store.close();
  const buf = fs.readFileSync(file);
  const page = buf.readUInt16BE(16) === 1 ? 65536 : buf.readUInt16BE(16);
  // 从第 2 页起挨个页弄坏，找一处「还认得出是 loveo 文件、但数据坏了」的情况
  let hit = 0;
  for (let p = 1; p * page < buf.length; p++) {
    const bad = Buffer.from(buf);
    bad.fill(7, p * page, (p + 1) * page);
    fs.writeFileSync(file, bad);
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-bad-"));
    try {
      importCloneFile(target, file);
      assert.fail(`第 ${p + 1} 页坏了还导入成功了`);
    } catch (err) {
      if (/不是 loveo 导出的文件/.test(err.message)) continue;
      assert.match(err.message, /损坏/);
      hit++;
    } finally {
      assert.ok(!fs.existsSync(path.join(target, "clones")) || fs.readdirSync(path.join(target, "clones")).length === 0, "留下了半个角色");
      fs.rmSync(target, { recursive: true, force: true });
    }
  }
  assert.ok(hit > 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test("备份：按角色逐个核对——空目录、坏文件、当天新加的角色都会补上；删角色时可以连备份一起删", async () => {
  const { home, store } = homeWithClone();
  const day1 = at("2026-11-20 10:00");
  const dir = path.join(home, "backups", "2026-11-20");
  // 中断后只留下一个空的当天目录：不能当成已经备份过
  fs.mkdirSync(dir, { recursive: true });
  let r = backupAll(home, { now: day1, tz: TZ });
  assert.equal(r.skipped, false);
  assert.equal(r.made.length, 1);
  const first = r.files[0];
  // 备份文件坏了（写了一半）：重做
  fs.writeFileSync(path.join(dir, first), "broken");
  assert.equal(isUsableBackup(path.join(dir, first)), false);
  r = backupAll(home, { now: day1 + 60_000, tz: TZ });
  assert.deepEqual(r.made, [first]);
  assert.equal(isUsableBackup(path.join(dir, first), { full: true }), true);
  // 同一天又新建了一个角色：只补它
  const second = saveClone(home, { ...loadClone(home, fs.readdirSync(path.join(home, "clones"))[0]), id: "c-second", name: "阿伦" });
  fs.copyFileSync(path.join(home, "clones", fs.readdirSync(path.join(home, "clones")).find((d) => d !== second.id), "data.db"), path.join(home, "clones", second.id, "data.db"));
  r = backupAll(home, { now: day1 + 120_000, tz: TZ });
  assert.equal(r.made.length, 1);
  assert.ok(r.made[0].endsWith("-c-second.loveo"));
  assert.equal(r.files.length, 2);
  // 没有临时文件留下
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith(".tmp")));
  // 删角色的自动备份
  assert.equal(removeBackupsOf(home, "c-second"), 1);
  assert.equal(listBackups(home)[0].files.length, 1);
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
});
