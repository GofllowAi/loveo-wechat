// 模型评审：盲判哪条是真人发的。
// 评审只看到文字，不知道哪条是复刻的（A / B 随机排）。
import { extractJson } from "../../src/util/misc.js";

const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const show = (text, who) => String(text).split("\n").filter(Boolean).map((l) => `${who}：${l}`).join("\n");

function contextLines(item, name) {
  const out = [];
  for (const l of (item.before ?? "").split("\n").filter(Boolean)) out.push(l.replace(/^你：/, `${name}：`));
  for (const l of (item.prompt ?? "").split("\n").filter(Boolean)) out.push(/^[^：]{1,20}：/.test(l) && !l.startsWith("对方") ? l : `对方：${l.replace(/^对方：/, "")}`);
  return out.join("\n");
}

/**
 * 盲判：items = [{ id, before, prompt, real, clone }]。
 * 返回 [{ id, pickedClone, confidence, realScore, cloneScore }]（打分 1~5：像不像 TA 本人）。
 */
export async function judgePairs(llm, { name, relation, samples, items, rng, batch = 8 }) {
  const out = [];
  await Promise.all(chunk(items, batch).map(async (group) => {
    const order = group.map(() => (rng() < 0.5 ? "AB" : "BA")); // AB：A 是真的
    const body = group.map((it, i) => {
      const [a, b] = order[i] === "AB" ? [it.real, it.clone] : [it.clone, it.real];
      const ctx = contextLines(it, name);
      return `题 ${i + 1}\n${ctx ? `上下文：\n${ctx}\n` : "（没有上下文：这是 TA 隔了一阵主动发的）\n"}候选 A：\n${show(a, name)}\n候选 B：\n${show(b, name)}`;
    }).join("\n\n");
    const prompt = `你在做一个「真人还是模仿」的盲判测试。${name} 是一个真人，和对方的关系：${relation}。
先看 ${name} 平时真实发过的消息样本，弄清楚 ${name} 怎么说话（长短、标点、大小写、口头禅、语气、一次发几条）。
然后每一题给出同一段上下文和两条候选回复 A、B（每一行是一条单独发出的消息）：其中一条是 ${name} 当时真实发的，另一条是 AI 模仿 ${name} 写的。

【${name} 平时真实发过的消息（样本）】
${samples.map((s) => `- ${s.replace(/\n/g, " / ")}`).join("\n")}

${body}

对每一题：判断哪条是 ${name} 真实发的（real 填 "A" 或 "B"），把握多大（confidence 1~5），并分别给 A、B 打「像不像 ${name} 本人发的」分（1~5）。
只输出 JSON 数组，不要别的：[{"id":1,"real":"A","confidence":3,"scoreA":4,"scoreB":2}]`;
    const res = await llm.chat({ system: [{ text: "你是一个严谨的评审，只输出要求的 JSON。" }], messages: [{ role: "user", content: prompt }], purpose: "judge" });
    const arr = extractJson(res.text);
    group.forEach((it, i) => {
      const r = Array.isArray(arr) ? arr.find((x) => Number(x.id) === i + 1) : null;
      if (!r) return out.push({ id: it.id, error: "评审没有给出这一题" });
      const realIsA = order[i] === "AB";
      const pickedA = String(r.real).trim().toUpperCase().startsWith("A");
      out.push({
        id: it.id,
        pickedClone: pickedA !== realIsA,
        confidence: Number(r.confidence) || null,
        realScore: Number(realIsA ? r.scoreA : r.scoreB) || null,
        cloneScore: Number(realIsA ? r.scoreB : r.scoreA) || null,
      });
    });
  }));
  return out;
}
