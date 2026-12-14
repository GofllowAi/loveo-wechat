// OpenClaw 插件桥接（实验性）：在 OpenClaw 准备调用模型之前，把这一轮对话交给本机的「loveo」引擎来回复。
// OpenClaw 负责渠道（微信 ClawBot、Telegram…），loveo 负责"人"（人设、永久记忆、情绪、主动关心）。
//
// 依据 OpenClaw 文档的 before_agent_reply 钩子编写；插件 API 标注为 experimental，
// 本文件尚未在真实的 OpenClaw 网关上跑过，升级 OpenClaw 后如失效请对照其文档调整。
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

export default definePluginEntry({
  id: "niannian",
  name: "loveo",
  description: "让 OpenClaw 的回复来自「loveo」伴侣引擎（永久记忆 + 真人化聊天）",
  register(api) {
    const cfg = api.pluginConfig ?? {};
    const endpoint = String(cfg.endpoint ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
    const channels = Array.isArray(cfg.channels) && cfg.channels.length ? cfg.channels : null;
    const headers = { "Content-Type": "application/json", ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) };

    api.on(
      "before_agent_reply",
      async (event, ctx) => {
        const channel = ctx?.channel ?? ctx?.messageProvider ?? "openclaw";
        if (channels && !channels.includes(channel)) return undefined; // 其它渠道照常走 OpenClaw 自己的智能体
        const text = event?.cleanedBody ?? event?.body ?? event?.prompt ?? "";
        if (!String(text).trim()) return undefined;
        try {
          const res = await fetch(`${endpoint}/api/reply`, {
            method: "POST",
            headers,
            body: JSON.stringify({ peer: cfg.peer ?? "owner", text, channel: `openclaw:${channel}`, envelope: true }),
            signal: AbortSignal.timeout(55_000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (!Array.isArray(data.bubbles) || !data.bubbles.length) return { handled: true };
          return { handled: true, reply: { text: data.bubbles.join("\n\n") } };
        } catch (err) {
          api.logger.warn(`[niannian] 引擎不可用（${err.message}），这一轮交回 OpenClaw 默认流程`);
          return undefined;
        }
      },
      { eligibleTriggers: ["user"], timeoutMs: 60_000 },
    );
  },
});
