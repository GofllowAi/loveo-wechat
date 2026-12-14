// 模型接入层。统一接口：
//   llm.chat({ system: [{ text, cache? }], messages: [{ role, content }], maxTokens?, purpose? })
//     → { text, usage, model }
// purpose 只给离线演示用的 mock 看，真实模型忽略它。
import { createAnthropicLlm } from "./anthropic.js";
import { createMockLlm } from "./mock.js";
import { createOpenAiLlm } from "./openai.js";
import { tr } from "../i18n/index.js";

export function createLlm(cfg, deps = {}) {
  switch (cfg.provider) {
    case "anthropic":
      return createAnthropicLlm(cfg, deps);
    case "openai":
      return createOpenAiLlm(cfg, deps);
    case "mock":
      return createMockLlm(cfg, deps);
    default:
      throw new Error(tr("未知的模型提供方「{provider}」，可选：anthropic / openai / mock", { provider: cfg.provider }));
  }
}

/** 后台任务（记忆整理等）用的模型：utility 里填了什么就覆盖什么，没填就和聊天模型一致。 */
export function createUtilityLlm(cfg, chatLlm, deps = {}) {
  const extra = cfg.utility ?? {};
  if (!Object.values(extra).some((v) => v !== "" && v !== null && v !== undefined)) return chatLlm;
  return createLlm({ ...cfg.llm, ...extra }, deps);
}

/** 可选的向量化接口（OpenAI 兼容 /embeddings）。没配置返回 null，记忆检索退回本地词法匹配。 */
export function createEmbedder(cfg, { fetchImpl = fetch } = {}) {
  if (!cfg?.baseUrl || !cfg?.model) return null;
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/embeddings`;
  return {
    model: cfg.model,
    async embed(texts) {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
        body: JSON.stringify({ model: cfg.model, input: texts }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(tr("向量接口返回 {status}", { status: res.status }));
      const data = await res.json();
      return [...data.data].sort((a, b) => a.index - b.index).map((d) => Float32Array.from(d.embedding));
    },
  };
}
