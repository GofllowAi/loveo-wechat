#!/usr/bin/env node
// 前后对比报告：同一批题、相邻两个版本逐题配对，在题目上反复重抽样（bootstrap），
// 看每个维度的分数变化落在什么范围。范围跨过 0 = 看不出差别（只是随机波动）。不调模型。
//   node eval/report.mjs <标签1> <标签2> ...
// 参数是测评时的 --label，按顺序给；读本机缓存里最新一次带这个标签的逐题明细。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mulberry32 } from "../src/util/misc.js";
import { aiToneHits, mean, styleScores, vocabScore } from "./lib/metrics.js";

const CACHE = process.env.LOVEO_EVAL_CACHE ?? path.join(os.homedir(), "Library", "Caches", "loveo-eval");
const labels = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const ROUNDS = 1000;
const MIN_ITEMS = 5; // 题太少的人不算（1 道题的分数全是运气，还会在平均里占一整份）
if (labels.length < 2) {
  console.error("用法：node eval/report.mjs <标签1> <标签2> [...]");
  process.exit(1);
}

function load(label) {
  const dirs = fs.readdirSync(path.join(CACHE, "runs")).filter((d) => d.endsWith(`-${label}`)).sort();
  if (!dirs.length) throw new Error(`没找到标签为 ${label} 的测评记录`);
  const { summary, details } = JSON.parse(fs.readFileSync(path.join(CACHE, "runs", dirs.at(-1), "details.json"), "utf8"));
  const byPersona = new Map();
  for (const d of details) for (const it of d.items ?? []) if (it.clone) {
    if (!byPersona.has(d.id)) byPersona.set(d.id, new Map());
    byPersona.get(d.id).set(it.id, it);
  }
  const lang = new Map(summary.personas.map((p) => [p.id, p.lang]));
  return { label, runId: summary.runId, byPersona, lang, evalVersion: summary.evalVersion ?? 1 };
}

const DIMS = ["语气用词", "句长分条", "标点写法", "不像AI", "以假乱真"];

/** 一个人、一组题的各维度分数（和 run.mjs 的算法一致）。 */
function dimsOf(items, lang) {
  const real = items.map((it) => it.real);
  const clone = items.map((it) => it.clone);
  const s = styleScores(real, clone, lang);
  const v = items.map((it) => it.verdict).filter((x) => x && !x.error);
  const tone = v.length ? ((mean(v.map((x) => x.cloneScore).filter(Boolean)) ?? 1) - 1) / 4 * 100 : null;
  return {
    语气用词: mean([vocabScore(real, clone), tone].filter((x) => x !== null)),
    句长分条: s.length.score,
    标点写法: s.writing.score,
    不像AI: (1 - items.filter((it) => aiToneHits(it.clone, lang).length).length / items.length) * 100,
    以假乱真: v.length ? Math.min(1, v.filter((x) => x.pickedClone).length / v.length / 0.5) * 100 : null,
  };
}

/** 两个版本按语言汇总的差值：每个人内部按题重抽样，人与人之间取平均。 */
function compare(a, b) {
  const rng = mulberry32(7);
  const out = {};
  for (const lang of ["zh", "en"]) {
    const people = [...a.byPersona.keys()].filter((id) => a.lang.get(id) === lang && b.byPersona.has(id));
    const pairs = people.map((id) => {
      const ids = [...a.byPersona.get(id).keys()].filter((k) => b.byPersona.get(id).has(k));
      return { ids, A: a.byPersona.get(id), B: b.byPersona.get(id) };
    }).filter((p) => p.ids.length >= MIN_ITEMS);
    if (!pairs.length) continue;
    const point = (pick) => {
      const diffs = Object.fromEntries(DIMS.map((k) => [k, []]));
      for (const p of pairs) {
        const ids = pick(p.ids);
        const da = dimsOf(ids.map((k) => p.A.get(k)), lang);
        const db = dimsOf(ids.map((k) => p.B.get(k)), lang);
        for (const k of DIMS) if (da[k] !== null && db[k] !== null) diffs[k].push(db[k] - da[k]);
      }
      return Object.fromEntries(DIMS.map((k) => [k, mean(diffs[k])]));
    };
    const base = point((ids) => ids);
    const boots = Array.from({ length: ROUNDS }, () => point((ids) => ids.map(() => ids[Math.floor(rng() * ids.length)])));
    out[lang === "zh" ? "中文" : "英文"] = Object.fromEntries(DIMS.map((k) => {
      const xs = boots.map((x) => x[k]).filter((x) => x !== null).sort((p, q) => p - q);
      return [k, base[k] === null ? null : { d: base[k], lo: xs[Math.floor(xs.length * 0.025)], hi: xs[Math.ceil(xs.length * 0.975) - 1] }];
    }));
    out[lang === "zh" ? "中文" : "英文"].n = pairs.reduce((s, p) => s + p.ids.length, 0);
  }
  return out;
}

const fmt = (x) => `${x > 0 ? "+" : ""}${Math.round(x)}`;
function cell(c) {
  if (!c) return "—";
  const mark = c.lo > 0 ? "↑" : c.hi < 0 ? "↓" : "～";
  return `${mark} ${fmt(c.d)}（${fmt(c.lo)}～${fmt(c.hi)}）`;
}

const runs = labels.map(load);
if (new Set(runs.map((r) => r.evalVersion)).size > 1) console.log(`注意：这几次用的测法版本不同（${runs.map((r) => `${r.label} 第 ${r.evalVersion} 版`).join("、")}），分数不能直接比，差别里混着测法本身的变化。\n`);
const steps = runs.slice(1).map((b, i) => [runs[i], b]);
if (runs.length > 2) steps.push([runs[0], runs.at(-1)]);
for (const [a, b] of steps) {
  const r = compare(a, b);
  const groups = Object.keys(r);
  console.log(`\n### ${a.label} → ${b.label}\n`);
  console.log(`| 维度 | ${groups.map((g) => `${g}（${r[g].n} 题）`).join(" | ")} |\n|---|${groups.map(() => "---").join("|")}|`);
  for (const k of DIMS) console.log(`| ${k} | ${groups.map((g) => cell(r[g][k])).join(" | ")} |`);
}
console.log(`\n↑ 确实变好　↓ 确实变差　～ 看不出差别（95% 范围跨过 0）。括号里是重抽样 ${ROUNDS} 次的 95% 范围；少于 ${MIN_ITEMS} 道题的人不算。`);
console.log("注意：这个范围只算了「换一批题」的波动，没算同一份代码重跑时模型本身的随机性；实测同样的代码重跑一遍，各项也会差 3 分上下。");
