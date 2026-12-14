import { tr } from "../i18n/index.js";

/**
 * 把引擎的动静写成一行日志。content=false 时不写聊天内容：桌面版的日志落在文件里，
 * 用户求助时可能会把日志发给别人，里面不能有聊天原文。终端里自己看的时候才带内容。
 */
export function activityLine(a, { name = "TA", content = false } = {}) {
  if (a.type === "inbound") return content ? tr("收到：{text}", { text: String(a.text ?? "").replace(/\s+/g, " ").slice(0, 40) }) : tr("收到一条消息");
  if (a.type === "bubble") return content ? `${name}: ${a.text}` : tr("{name}回了一句", { name });
  return null;
}
