#!/usr/bin/env node
// 真实度测评：只用公开的真人短信（NUS SMS）。用法见 eval/README.md。
//   node eval/run.mjs --model mock                       离线走一遍流程（不调模型，只看自动指标）
//   node eval/run.mjs --label baseline                   用本机 Claude 命令行生成 + 评审
//   node eval/run.mjs --compare eval/results/a.json eval/results/b.json   比两次结果
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { personaFromClone, loadClone, withPhraseUse } from "../src/clone.js";
import { DEFAULTS } from "../src/config.js";
import { Companion } from "../src/engine.js";
import { planDelivery } from "../src/humanize.js";
import { setLang } from "../src/i18n/index.js";
import { OWNER, runImport } from "../src/importer/index.js";
import { assignRoles } from "../src/importer/parse.js";
import { buildExchanges, selectAnchors } from "../src/importer/corpus.js";
import { BANDS, HOT_GAP, analyzeStyle } from "../src/importer/style.js";
import { createMockLlm } from "../src/llm/mock.js";
import { Store } from "../src/store.js";
import { mulberry32 } from "../src/util/misc.js";
import { localParts } from "../src/util/time.js";
import { FATAL, createClaudeCliLlm, gate } from "./lib/claude-cli.js";
import { loadNus, splitByTime } from "./lib/data.js";
import { judgePairs } from "./lib/judge.js";
import { aiToneHits, ks, mean, median, styleScores, vocabScore, wrongLanguage } from "./lib/metrics.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOUR = 3_600_000;
const IMPORT_VERSION = 1; // 改了导入流程（整合人格、记忆）就加一，让缓存失效
// 测法的版本：2 = 出题前，把考题之前 TA 在留出段里自己发过的短信接进聊天记录（真人知道最近发生了什么，复刻的也该知道）。
// 3 = 每道题用各自的随机数（之前每题都是同一个种子，主动开口的 3 个例子题题都是同一组；产品里每次是随机挑的）。
// 不同测法的分数不能直接比，report.mjs 会提醒
const EVAL_VERSION = 3;

const { values: opt } = parseArgs({
  options: {
    model: { type: "string", default: "claude" }, // claude | mock
    gen: { type: "string", default: "sonnet" }, // 生成用的 Claude 模型
    judge: { type: "string", default: "opus" }, // 评审用的 Claude 模型；none = 不评审
    only: { type: "string", default: "" }, // 只跑这些角色（逗号分隔的 id）
    label: { type: "string", default: "" },
    limit: { type: "string", default: "20" }, // 每个角色最多几道题（留出的主动发消息）
    concurrency: { type: "string", default: "4" },
    seed: { type: "string", default: "42" },
    cache: { type: "string", default: process.env.LOVEO_EVAL_CACHE ?? path.join(os.homedir(), "Library", "Caches", "loveo-eval") },
    out: { type: "string", default: "" }, // 汇总写到哪个目录（默认 eval/results）
    compare: { type: "boolean", default: false },
    quiet: { type: "boolean", default: false },
  },
  allowPositionals: true,
});

process.env.NIANNIAN_LANG = "zh-CN";
setLang("zh-CN");
const log = (...a) => opt.quiet || console.error(...a);

// ---------- 比较两次结果 ----------
if (opt.compare) {
  const [a, b] = process.argv.slice(2).filter((x) => x.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(f, "utf8")));
  console.log(compareTable(a, b));
  process.exit(0);
}

const seed = Number(opt.seed);
const run = gate(Number(opt.concurrency));
const genLlm = opt.model === "mock" ? createMockLlm() : createClaudeCliLlm({ model: opt.gen, run });
const judgeLlm = opt.model === "mock" || opt.judge === "none" ? null : createClaudeCliLlm({ model: opt.judge, run });
const modelKey = opt.model === "mock" ? "mock" : `claude-cli:${opt.gen}`;
const runId = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}${opt.label ? `-${opt.label}` : ""}`;
const runDir = path.join(opt.cache, "runs", runId);
fs.mkdirSync(runDir, { recursive: true });

// ---------- 数据 ----------
const nusDir = path.join(opt.cache, "corpora", "nus");
let personas = [
  ...loadNus(path.join(nusDir, "en", "smsCorpus_en_2015.03.09_all.xml"), "en"),
  ...loadNus(path.join(nusDir, "zh", "smsCorpus_zh_2015.03.09.xml"), "zh"),
];
if (opt.only) personas = personas.filter((p) => opt.only.split(",").includes(p.id));
if (!personas.length) {
  console.error(`没找到 NUS 短信语料：${nusDir}（下载和解压方法见 eval/README.md）`);
  process.exit(1);
}
log(`测评 ${runId}：${personas.length} 个角色（${personas.map((p) => p.id).join("、")}），生成 ${modelKey}，评审 ${judgeLlm ? `claude-cli:${opt.judge}` : "无"}`);

// ---------- 导入（按内容缓存：同样的聊天记录 + 同样的模型只整合一次） ----------
async function importPersona(p, train) {
  const key = crypto.createHash("sha1").update(JSON.stringify({ v: IMPORT_VERSION, model: modelKey, id: p.id, target: p.target, me: p.me, relation: p.relation, train: train.map((m) => [m.sender, m.ts, m.text]) })).digest("hex").slice(0, 12);
  const home = path.join(opt.cache, "homes", `${p.id}-${key}`);
  const idFile = path.join(home, "clone-id");
  if (fs.existsSync(idFile)) {
    const clone = loadClone(home, fs.readFileSync(idFile, "utf8").trim());
    if (clone) return { home, clone, cached: true };
  }
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  const t0 = Date.now();
  const clone = await runImport({ home, parsed: [{ name: `${p.id}.txt`, messages: train }], target: p.target, me: p.me, relation: p.relation, llm: genLlm, tz: p.tz, log: { info() {}, warn: (m) => log(`  [${p.id}] ${m}`), error: (m) => log(`  [${p.id}] ${m}`) } });
  if (clone.warnings?.length) log(`  [${p.id}] 导入提醒：${clone.warnings.join("；")}`);
  if (genLlm.stats?.fatal || (opt.model !== "mock" && clone.warnings?.length)) {
    // 整合没有完成（额度用完、模型出错，引擎会退回只用统计结果的基础档案）：人格不完整，不留缓存
    fs.rmSync(home, { recursive: true, force: true });
    console.error(`测评中止（整合 ${p.id} 时）：${genLlm.stats?.fatal || clone.warnings.join("；")}`);
    process.exit(2);
  }
  fs.writeFileSync(idFile, clone.id);
  log(`  [${p.id}] 整合完成，用了 ${Math.round((Date.now() - t0) / 1000)} 秒`);
  return { home, clone, cached: false };
}

/** 用现在的代码重算说话习惯、真实片段和代表作（不用重新整合人格），写进这次测评自己的数据库副本。 */
function refresh(p, home, clone, dbFile) {
  fs.copyFileSync(path.join(home, "clones", clone.id, "data.db"), dbFile);
  const store = new Store(dbFile);
  try {
    const history = store.allHistory();
    const style = analyzeStyle(history, { tz: p.tz });
    const { exchanges, openers } = buildExchanges(history);
    store.replaceCorpus(["import", "opener"], [...exchanges.map((e) => ({ ...e, source: "import" })), ...openers.map((o) => ({ ...o, prompt: "", source: "opener" }))]);
    const lenRange = style.len.p50 ? [Math.max(1, style.len.p25 * 0.6), style.len.p90 * 1.6] : null;
    return withPhraseUse({ ...clone, style, anchors: selectAnchors(exchanges, { k: 16, lenRange }) }, history);
  } finally {
    store.close();
  }
}

/** 每道题各自的随机数种子：同一个人、同一道题每次跑都一样，不同题之间不一样。 */
function itemSeed(key) {
  let h = seed >>> 0;
  for (const ch of key) h = (Math.imul(h ^ ch.codePointAt(0), 2654435761) >>> 0);
  return h;
}

function engineFor(p, clone, dbFile, now, key = "") {
  const cfg = structuredClone(DEFAULTS);
  cfg.user.timezone = p.tz;
  cfg.humanize.speed = 0;
  cfg.humanize.debounceMs = 0;
  const store = new Store(dbFile);
  const clock = { t: now };
  const engine = new Companion({ cfg, store, llm: genLlm, persona: personaFromClone(clone), now: () => clock.t, rng: mulberry32(key ? itemSeed(key) : seed), sleep: async () => {} });
  return { engine, store, clock };
}

// ---------- 每个角色 ----------
const rngJudge = mulberry32(seed + 1);
const details = [];

async function evalPersona(p) {
  const { train, test, cutoff } = splitByTime(p.messages, p.holdout ?? 0.2);
  const { home, clone: raw, cached } = await importPersona(p, train);
  const baseDb = path.join(runDir, `${p.id}.db`);
  const clone = refresh(p, home, raw, baseDb);
  const full = assignRoles(p.messages, { target: p.target, me: p.me }).messages;
  const trainTa = train.filter((m) => m.sender === p.target && m.type === "text").map((m) => m.text);
  const out = { id: p.id, set: p.set, lang: p.lang, cached, counts: { train: train.length, test: test.length } };

  // 1. 语料里只有 TA 一方：在留出部分 TA 真实"隔了一阵主动发消息"的时间点，让复刻的 TA 也主动发一条
  const { openers } = buildExchanges(full);
  const held = openers.filter((o) => o.ts >= cutoff).slice(0, Number(opt.limit));
  // 留出段里 TA 自己发过的短信（语料只有 TA 一方）：出某道题时，把那之前的接进聊天记录
  const heldTa = full.filter((m) => m.who === "ta" && m.type === "text" && m.text && m.ts >= cutoff);
  const items = await Promise.all(held.map(async (o, i) => {
    const file = path.join(runDir, `${p.id}-open${i}.db`);
    fs.copyFileSync(baseDb, file);
    const { engine, store } = engineFor(p, clone, file, o.ts, `${p.id}#o${i}`);
    try {
      for (const m of heldTa) if (m.ts < o.ts) store.addMessage({ peer: OWNER, role: "assistant", content: m.text, ts: m.ts, channel: "import" });
      const r = await engine._generate(OWNER, { reason: p.lang === "zh" ? "隔了一阵没联系，想给对方发条短信" : "it's been a while, you feel like texting them" });
      return { id: `${p.id}#o${i}`, before: "", prompt: "", real: o.reply, clone: (r.bubbles ?? []).join("\n") };
    } catch (e) {
      return { id: `${p.id}#o${i}`, real: o.reply, clone: "", error: e.message };
    } finally {
      store.close();
      fs.rmSync(file, { force: true });
    }
  }));
  const ok = items.filter((it) => it.clone);
  out.reanswer = {
    n: ok.length,
    errors: items.length - ok.length,
    ...styleScores(ok.map((it) => it.real), ok.map((it) => it.clone), p.lang),
    vocab: vocabScore(ok.map((it) => it.real), ok.map((it) => it.clone)),
    aiTone: ok.length ? ok.filter((it) => aiToneHits(it.clone, p.lang).length).length / ok.length : null,
    realAiTone: ok.length ? ok.filter((it) => aiToneHits(it.real, p.lang).length).length / ok.length : null,
    wrongLang: ok.length ? ok.filter((it) => wrongLanguage(it.clone, p.lang)).length / ok.length : null,
  };
  for (const it of ok) it.aiTone = aiToneHits(it.clone, p.lang);

  // 2. 盲判
  if (judgeLlm && ok.length) {
    const rng = mulberry32(seed + 7);
    const samples = [...trainTa].sort(() => rng() - 0.5).slice(0, 15);
    const verdicts = await judgePairs(judgeLlm, { name: p.target, relation: p.relation, samples, items: ok, rng: rngJudge });
    const good = verdicts.filter((v) => !v.error);
    out.judge = {
      n: good.length,
      fooled: good.length ? good.filter((v) => v.pickedClone).length / good.length : null,
      cloneScore: mean(good.map((v) => v.cloneScore).filter(Boolean)),
      realScore: mean(good.map((v) => v.realScore).filter(Boolean)),
    };
    for (const v of verdicts) Object.assign(ok.find((it) => it.id === v.id) ?? {}, { verdict: v });
  }

  // 3. 回复速度（不调模型）：留出部分里 TA 每次开口前等了多久 vs 引擎按 TA 的习惯采样的等待
  const turns = [];
  for (const m of full.filter((x) => x.ts && x.who !== "other")) {
    const last = turns.at(-1);
    if (last && last.who === m.who && m.ts - last.end <= 5 * 60_000) {
      last.end = m.ts;
      last.lines.push(m.text);
    } else turns.push({ who: m.who, start: m.ts, end: m.ts, lines: [m.text] });
  }
  const real = [];
  const sim = [];
  const rng = mulberry32(seed + 3);
  for (let i = 1; i < turns.length; i++) {
    const t = turns[i];
    const prev = turns[i - 1];
    if (t.who !== "ta" || prev.who === "ta" || t.start < cutoff) continue;
    const dt = (t.start - prev.end) / 1000;
    if (dt < 0 || dt > 2 * 3600) continue;
    const before = turns[i - 2];
    const hot = !!before && prev.start - before.end < HOT_GAP;
    const hh = localParts(prev.end, p.tz).hh;
    const band = BANDS.find(([, , a, b]) => hh >= a && hh < b)[0];
    const plan = planDelivery(t.lines.slice(0, 1), { style: clone.style, hot, band, rng, speed: 1 });
    real.push(dt);
    sim.push((plan.readDelayMs + plan.items[0].typingMs) / 1000);
  }
  if (real.length >= 3) out.timing = { n: real.length, ks: ks(real, sim), realMedian: median(real), simMedian: median(sim), real, sim };

  details.push({ id: p.id, items });
  return out;
}

// ---------- 汇总 ----------
function dims(r) {
  const d = {};
  const judgeTone = r.judge?.cloneScore ? ((r.judge.cloneScore - 1) / 4) * 100 : null;
  d.语气用词 = r.reanswer?.n ? Math.round(mean([r.reanswer.vocab, judgeTone].filter((x) => x !== null))) : null;
  d.句长分条 = r.reanswer?.n ? r.reanswer.length.score : null;
  d.标点写法 = r.reanswer?.n ? r.reanswer.writing.score : null;
  d.回复速度 = r.timing ? Math.round((1 - r.timing.ks) * 100) : null;
  d.不像AI = r.reanswer?.aiTone !== null && r.reanswer?.aiTone !== undefined ? Math.round((1 - r.reanswer.aiTone) * 100) : null;
  d.以假乱真 = r.judge?.fooled !== null && r.judge?.fooled !== undefined ? Math.round(Math.min(1, r.judge.fooled / 0.5) * 100) : null;
  return d;
}

function aggregate(rows) {
  const keys = Object.keys(dims({}));
  const out = {};
  for (const k of keys) {
    const vals = rows.map((r) => r.dims[k]).filter((x) => x !== null && x !== undefined);
    out[k] = vals.length ? Math.round(mean(vals)) : null;
  }
  const vals = Object.values(out).filter((x) => x !== null);
  out.总分 = vals.length ? Math.round(mean(vals)) : null;
  return out;
}

function table(summary) {
  const keys = [...Object.keys(dims({})), "总分"];
  const groups = Object.keys(summary.byGroup);
  const head = `| 维度 | ${groups.join(" | ")} |\n|---|${groups.map(() => "---").join("|")}|`;
  const rows = keys.map((k) => `| ${k} | ${groups.map((g) => summary.byGroup[g][k] ?? "—").join(" | ")} |`);
  return [head, ...rows].join("\n");
}

function compareTable(a, b) {
  const keys = [...Object.keys(dims({})), "总分"];
  const groups = [...new Set([...Object.keys(a.byGroup), ...Object.keys(b.byGroup)])];
  const cell = (g, k) => {
    const x = a.byGroup[g]?.[k];
    const y = b.byGroup[g]?.[k];
    if (x === null || x === undefined || y === null || y === undefined) return `${x ?? "—"} → ${y ?? "—"}`;
    const d = y - x;
    return `${x} → ${y}（${d > 0 ? "+" : ""}${d}）`;
  };
  return [`${a.runId}  →  ${b.runId}`, `| 维度 | ${groups.join(" | ")} |`, `|---|${groups.map(() => "---").join("|")}|`, ...keys.map((k) => `| ${k} | ${groups.map((g) => cell(g, k)).join(" | ")} |`)].join("\n");
}

const t0 = Date.now();
const results = [];
// 断点续跑：带 --label 时每跑完一个人就存一份，额度用完后重跑同一条命令，跑完的人直接用（不重复花额度）
const partialDir = opt.label && opt.model !== "mock" ? path.join(opt.cache, "partial", opt.label) : null;
if (partialDir) fs.mkdirSync(partialDir, { recursive: true });
for (const p of personas) {
  log(`→ ${p.id}`);
  const saved = partialDir && path.join(partialDir, `${p.id}.json`);
  if (saved && fs.existsSync(saved)) {
    const prev = JSON.parse(fs.readFileSync(saved, "utf8"));
    results.push(prev.result);
    details.push(...prev.details);
    log(`  ${p.id}：上次已经跑完，直接用 ${JSON.stringify(prev.result.dims)}`);
    continue;
  }
  try {
    const r = await evalPersona(p);
    const mine = details.filter((d) => d.id === p.id);
    const failed = mine.flatMap((d) => d.items ?? []).filter((it) => it.error).length;
    const total = mine.flatMap((d) => d.items ?? []).length;
    const fatal = genLlm.stats?.fatal || judgeLlm?.stats?.fatal || (failed && failed >= total * 0.2 ? `${failed}/${total} 道题出错：${mine.flatMap((d) => d.items).find((it) => it.error).error}` : "");
    if (fatal) {
      // 没登录、额度用完、或者出错太多：这一轮的结果不完整，不写汇总，免得拿残缺的分数去比
      console.error(`测评中止（${p.id}）：${fatal}\n已经跑完的人和导入缓存都保留着，额度恢复后重跑同一条命令即可。`);
      process.exit(2);
    }
    r.dims = dims(r);
    results.push(r);
    if (saved) fs.writeFileSync(saved, JSON.stringify({ result: r, details: mine }));
    log(`  ${p.id}：${JSON.stringify(r.dims)}`);
  } catch (e) {
    // 跑到一半额度用完、或者掉了登录（异常从盲判等地方直接抛出来）：同样整轮中止，不写残缺的汇总
    const fatal = genLlm.stats?.fatal || judgeLlm?.stats?.fatal || (e.fatal || FATAL.test(e.message) ? e.message : "");
    if (fatal) {
      console.error(`测评中止（${p.id}）：${fatal}\n已经跑完的人和导入缓存都保留着，额度恢复后重跑同一条命令即可。`);
      process.exit(2);
    }
    log(`  ${p.id} 失败：${e.stack ?? e.message}`);
    results.push({ id: p.id, set: p.set, lang: p.lang, error: e.message, dims: dims({}) });
    if (/Not logged in|登录/.test(e.message)) break;
  }
}
const byGroup = {};
for (const g of ["zh", "en"]) {
  const rows = results.filter((r) => r.lang === g && !r.error);
  if (rows.length) byGroup[g === "zh" ? "中文" : "英文"] = aggregate(rows);
}
const summary = {
  runId,
  label: opt.label,
  evalVersion: EVAL_VERSION,
  date: new Date().toISOString(),
  generator: modelKey,
  judge: judgeLlm ? `claude-cli:${opt.judge}` : null,
  seconds: Math.round((Date.now() - t0) / 1000),
  calls: { gen: genLlm.stats ?? null, judge: judgeLlm?.stats ?? null },
  byGroup,
  personas: results.map((r) => ({ id: r.id, set: r.set, lang: r.lang, error: r.error ?? null, dims: r.dims, reanswer: r.reanswer ? { n: r.reanswer.n, errors: r.reanswer.errors, length: r.reanswer.length.score, writing: r.reanswer.writing.score, writingDetail: r.reanswer.writing.detail, lengthDetail: r.reanswer.length.detail, vocab: r.reanswer.vocab, aiTone: r.reanswer.aiTone, realAiTone: r.reanswer.realAiTone, wrongLang: r.reanswer.wrongLang } : null, judge: r.judge ?? null, timing: r.timing ? { n: r.timing.n, ks: r.timing.ks, realMedian: r.timing.realMedian, simMedian: r.timing.simMedian } : null })),
};
// 汇总只有数字，可以放进仓库；逐题的文字（含公开语料原文）只留在本机缓存
fs.writeFileSync(path.join(runDir, "details.json"), JSON.stringify({ summary, details }, null, 2));
fs.writeFileSync(path.join(runDir, "summary.json"), JSON.stringify(summary, null, 2));
const resultsDir = opt.out || path.join(HERE, "results");
fs.mkdirSync(resultsDir, { recursive: true });
if (opt.model !== "mock") fs.writeFileSync(path.join(resultsDir, `${runId}.json`), `${JSON.stringify(summary, null, 2)}\n`);
if (partialDir) fs.rmSync(partialDir, { recursive: true, force: true }); // 整轮跑完，断点不再需要
console.log(`\n${table(summary)}\n\n用时 ${summary.seconds} 秒。逐题明细：${path.join(runDir, "details.json")}`);
