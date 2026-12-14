// 在微信里直接管理 TA（不用回电脑）：以 # 开头的消息是指令，不会被 TA 当成聊天内容。
//   #不像 TA会怎么说   —— 纠正上一句，TA 以后在类似情境下会更像这样回（越用越像）
//   #记住 某件事       —— 手动加一条长期记忆
//   #暂停 / #继续      —— 暂时不让 TA 回消息
//   #状态 / #帮助
// 英文和繁体写法也认：#wrong / #remember / #pause / #resume / #status / #help，#記住 / #暫停 / #繼續 / #狀態 / #幫助。
// 回复的文字跟着设置台里选的界面语言。
import { tr } from "./i18n/index.js";

const ALIASES = {
  帮助: "help", 幫助: "help", help: "help",
  不像: "fix", wrong: "fix", fix: "fix",
  记住: "remember", 記住: "remember", remember: "remember",
  暂停: "pause", 暫停: "pause", pause: "pause",
  继续: "resume", 繼續: "resume", resume: "resume",
  状态: "status", 狀態: "status", status: "status",
};
export const COMMAND_RE = new RegExp(`^[#＃]\\s*(${Object.keys(ALIASES).join("|")})(?![a-z])\\s*([\\s\\S]*)$`, "i");
const TAG = "〔loveo〕";

export function isCommand(text) {
  return COMMAND_RE.test(String(text ?? "").trim());
}

export async function runCommand(engine, peer, text) {
  const m = COMMAND_RE.exec(String(text ?? "").trim());
  if (!m) return null;
  const cmd = ALIASES[m[1].toLowerCase()] ?? ALIASES[m[1]];
  const arg = m[2].trim();
  const name = engine.persona.name;
  switch (cmd) {
    case "help":
      return TAG + tr("可以在这里直接用的指令：\n#不像 TA会怎么说 —— 纠正上一句回复（多条用换行或 / 分开）\n#记住 某件事 —— 让 TA 记住一件事\n#暂停 / #继续 —— 暂时不让 TA 回消息\n#状态 —— 看看 TA 记得多少事");
    case "fix": {
      if (!arg) return TAG + tr("告诉我 TA 会怎么说：在「#不像」后面接 TA 的原话，多条用换行或 / 分开。");
      const ok = engine.correct(peer, arg);
      return TAG + (ok ? tr("记下了。接着聊会按改过的来，以后遇到同样或差不多的话，{name}也会这样回。", { name }) : tr("还没有可以纠正的回复。"));
    }
    case "remember": {
      if (!arg) return TAG + tr("要记住什么？在「#记住」后面写上内容。");
      const r = await engine.memory.add(peer, { content: arg, importance: 8, kind: "fact", source: "manual" });
      return TAG + (r?.merged ? tr("这件事已经记着了，补充了一下。") : tr("记住了。"));
    }
    case "pause":
      engine.state.update(peer, (s) => {
        s.paused = true;
      });
      return TAG + tr("已暂停，{name}暂时不会回复。发「#继续」恢复。", { name });
    case "resume":
      engine.state.update(peer, (s) => {
        s.paused = false;
      });
      return TAG + tr("已恢复。");
    case "status": {
      const s = engine.snapshot(peer);
      return `${TAG}${name}\n${tr("记忆 {memories} 条，真实对话片段 {corpus} 段，聊天 {messages} 条", { memories: s.memories.length, corpus: engine.corpus.size, messages: s.messages })}\n${tr("此刻：{0}", [tr(s.rhythm.label)])}${s.state.paused ? `\n${tr("（已暂停）")}` : ""}`;
    }
    default:
      return null;
  }
}
