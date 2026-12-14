import { tr } from "./i18n/index.js";
import { connectError } from "./util/net.js";
// 设置台里可选的模型服务商。除 Claude 外都走 OpenAI 兼容接口；模型名可以点"获取模型列表"从服务商拉取。
export const PROVIDERS = [
  { id: "deepseek", label: "DeepSeek", type: "openai", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "siliconflow", label: "硅基流动", type: "openai", baseUrl: "https://api.siliconflow.cn/v1", model: "" },
  { id: "dashscope", label: "阿里云百炼（通义千问）", type: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
  { id: "moonshot", label: "月之暗面 Kimi", type: "openai", baseUrl: "https://api.moonshot.cn/v1", model: "" },
  { id: "zhipu", label: "智谱 GLM", type: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "" },
  { id: "volcengine", label: "火山方舟（豆包）", type: "openai", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "" },
  { id: "anthropic", label: "Claude（Anthropic）", type: "anthropic", baseUrl: "", model: "claude-opus-5-5" },
  { id: "openai", label: "OpenAI", type: "openai", baseUrl: "https://api.openai.com/v1", model: "" },
  { id: "openrouter", label: "OpenRouter", type: "openai", baseUrl: "https://openrouter.ai/api/v1", model: "" },
  { id: "ollama", label: "本机 Ollama", type: "openai", baseUrl: "http://localhost:11434/v1", model: "", noKey: true },
  { id: "custom", label: "其它兼容接口", type: "openai", baseUrl: "", model: "" },
];

const normBase = (u) => String(u ?? "").trim().replace(/\/+$/, "").toLowerCase();

/**
 * 设置台不回显已保存的 Key，留空表示「沿用」。只有协议、接口地址都没变时才沿用——
 * 换了服务商或改了地址还沿用，就会把这家的 Key 发给另一家。不需要 Key 的服务（本机 Ollama）不带 Key。
 * 返回这次该用的 Key（可能是 ""）。
 */
export function reuseKey(input, saved) {
  if (input?.apiKey) return input.apiKey;
  if (!saved?.apiKey) return "";
  if ((input.provider ?? saved.provider) !== saved.provider) return "";
  if (PROVIDERS.find((p) => p.id === (input.preset ?? saved.preset))?.noKey) return "";
  if (normBase(input.baseUrl ?? saved.baseUrl) !== normBase(saved.baseUrl)) return "";
  return saved.apiKey;
}

export const ANTHROPIC_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];

/** 拉取 OpenAI 兼容接口的模型列表。 */
export async function fetchModels({ baseUrl, apiKey }, { fetchImpl = fetch } = {}) {
  if (!baseUrl) throw new Error(tr("先填接口地址"));
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  let res;
  try {
    res = await fetchImpl(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw connectError(url, err);
  }
  if (!res.ok) throw new Error(tr("服务商返回 {status}{1}", { status: res.status, "1": res.status === 401 ? tr("（API Key 不对）") : "" }));
  const data = await res.json();
  return (Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [])
    .map((m) => (typeof m === "string" ? m : (m.id ?? m.name)))
    .filter(Boolean)
    .sort();
}
