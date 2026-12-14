// 生成后的检查：回出来的话像不像 TA 本人在发微信。
// 太像 AI / 客服（「我理解你的感受」「希望对你有帮助」「I hope this helps」），
// 或者出了戏（真的写起代码、列清单、一口气写一大段、把系统设定说了出来），引擎就带着提醒再要一次。
// 词表只收几乎只有 AI 才会说的话；TA 自己在真实记录里说过的，不算（交给调用方判断）。

const TONE = [
  // 中文
  /我(完全|非常|十分)?(能够?)?理解你的(感受|心情|处境)/,
  /希望.{0,8}(对你|能)有(所)?帮助/,
  /有什么(我)?(可以|能)帮(到)?你的/,
  /如果你还有(其他|别的|任何)(问题|疑问)/,
  /(以下|下面)是.{0,8}(建议|几点|清单|步骤|方法)/,
  /首先[，,].{0,60}其次/,
  /综上所述|总而言之|总的来说[，,]/,
  /很高兴(为你|能帮|能为|和你交流)/,
  /你的(感受|情绪)(是)?(很|非常)?(正常|合理|重要|值得被)/,
  /请随时(告诉|联系|找)我/,
  /这是一个(很好|非常好)的问题/,
  // English
  /\bI (completely |totally |fully )?understand (how|what) you('re| are)? ?(feel|feeling|going through)/i,
  /\bI hope (this|that|it) helps\b/i,
  /\bfeel free to\b/i,
  /\bdon'?t hesitate to\b/i,
  /\bis there anything (else )?I can (help|do)\b/i,
  /\bhere (are|is) (some|a few|a couple of) (tips|suggestions|ideas|ways|steps)\b/i,
  /\bI'?m here to help\b/i,
  /\b(it'?s|it is) (completely |totally |perfectly )?(okay|ok|normal|valid|understandable) to feel\b/i,
  /\byour feelings are (valid|important)\b/i,
  /\bthat sounds (really |so |very )?(tough|challenging|difficult|frustrating)\b/i,
  /\b(great|good|excellent) question\b/i,
  /\bI'?d be (happy|glad) to\b/i,
  /\bhappy to help\b/i,
  /^certainly[!,.]/im,
  /\bin conclusion\b/i,
];

// 以 AI 的身份说话。对方认真问是不是 AI 时，承认是底线，这几条不查。
const IDENTITY = [/作为(一个|一名)?(AI|人工智能|语言模型|AI ?助手)/i, /我(只)?是\s*(一个)?\s*(AI|人工智能|语言模型)(助手)?/i, /\bas an AI\b/i, /\b(as )?an? (large )?language model\b/i, /\bI'?m (just )?an AI\b/i];

// 系统提示里才有的东西被说了出来
const LEAK = /【|人格档案|聊天习惯（|从真实记录统计|你就是「|心里：.*心情：/;

const ASKS_AI = /\b(AI|bot|robot|chat ?gpt|gpt|claude|model|llm)\b|机器人|人工智能|模型|真人/i;
export const CRISIS = /不想活|活不下去|撑不下去|想死|自杀|轻生|伤害自己|割腕|kill myself|suicid|don'?t want to (be alive|live)|end it all|hurt myself|can'?t do this anymore/i;

const LIST_LINE = /^\s*(\d+\s*[.、)）]|[-*•·]\s|第[一二三四五六七八九十]+[，,、:：]|(首先|其次|最后|另外)[，,:：])/;
const CODE = /```|^\s*(def |import |from \S+ import |class \w+[:(]|function\s*\w*\(|const \w+ =|let \w+ =|print\(|#include|public static)/m;

/**
 * 查一段（拆气泡之前的）回复。返回问题列表，每条 { kind, text }；没问题返回空数组。
 * said：对方这次说的话（用来豁免：认真问是不是 AI 时可以承认；危机里认真关心的话不算客服腔）。
 * maxUnits：这次回复最多合理的长度（按字/词算），超过很多就算"一口气写了一大段"。
 * own(text)：TA 自己在真实记录里说过这句（或这个说法），就不算 AI 腔。
 */
export function voiceIssues(reply, { said = "", maxUnits = 0, own = () => false } = {}) {
  const text = String(reply ?? "").trim();
  if (!text) return [];
  const issues = [];
  const crisis = CRISIS.test(said);
  if (!crisis) {
    for (const re of TONE) {
      const m = re.exec(text);
      if (m && !own(m[0])) issues.push({ kind: "tone", text: m[0] });
    }
  }
  if (!ASKS_AI.test(said)) {
    for (const re of IDENTITY) {
      const m = re.exec(text);
      if (m) issues.push({ kind: "identity", text: m[0] });
    }
  }
  if (CODE.test(text)) issues.push({ kind: "code", text: "" });
  const lines = text.split(/\n+/);
  if (lines.filter((l) => LIST_LINE.test(l)).length >= 2) issues.push({ kind: "list", text: "" });
  if (LEAK.test(text)) issues.push({ kind: "leak", text: "" });
  if (maxUnits > 0 && !crisis && units(text) > maxUnits) issues.push({ kind: "long", text: "" });
  return issues;
}

/** 长度：中文按字，英文等按词。 */
export function units(text) {
  const s = String(text ?? "");
  return (s.match(/[㐀-鿿぀-ヿ가-힯]/g) ?? []).length + (s.match(/[A-Za-z0-9]+(?:'[A-Za-z]+)?/g) ?? []).length;
}

const REASON = {
  tone: (xs) => `用了${xs.map((x) => `「${x}」`).join("")}这种 AI、客服腔的说法`,
  identity: (xs) => `用 AI 的身份说话（${xs.map((x) => `「${x}」`).join("")}）`,
  code: () => "真的写起了代码",
  list: () => "列了清单、分了点",
  leak: () => "把系统设定里的内容说了出来",
  long: () => "一口气写了一大段",
};

/** 重写时附在最后一条消息后面的提醒（只在这次请求里，不写进聊天记录）。 */
export function rewriteNote(issues, { think = true } = {}) {
  const kinds = [...new Set(issues.map((i) => i.kind))];
  const reasons = kinds.map((k) => REASON[k](issues.filter((i) => i.kind === k && i.text).map((i) => i.text)));
  return `（系统提示，不是对方发的消息：你刚才那条回复不像你本人——${reasons.join("；")}。真实的你在微信上不会这么回。照你平时的语气和长短重新回一次：该敷衍就敷衍，该反问就反问，被叫去干活就按你的性格推掉或者开个玩笑。${think ? "还是先写心里那一行。" : ""}）`;
}
