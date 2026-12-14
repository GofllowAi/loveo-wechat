import { tr } from "../i18n/index.js";

// Claude（Anthropic）接入：直接调 Messages API（原生 fetch，零依赖）。
// 以前走官方 SDK，但桌面安装包里没有打进 SDK，选了 Claude 就报错；直接发请求后源码和安装包都能用。

const DEFAULT_MODEL = "claude-opus-5-5";
const DEFAULT_BASE = "https://api.anthropic.com";
const API_VERSION = "2026-10-21";
// 支持服务端拒答兜底（fallbacks）的模型；其它模型不带这个参数。
const FALLBACK_MODELS = ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"];
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
// 值得重试的：超时、冲突、限流、服务端错误、过载（官方 SDK 也是重试这些）
const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

/**
 * 凭据：设置里填的 Key → 环境变量 ANTHROPIC_API_KEY → ANTHROPIC_AUTH_TOKEN（Bearer 令牌）。
 * 返回请求头；都没有时返回 null。
 */
function authHeaders(cfg, env) {
  const key = cfg.apiKey || env.ANTHROPIC_API_KEY;
  if (key) return { "x-api-key": key };
  if (env.ANTHROPIC_AUTH_TOKEN) return { Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` };
  return null;
}

/** 接口返回的错误 → 给用户看的话（按状态码和 error.type 分，不看英文原文）。 */
function apiError(status, body) {
  const type = body?.error?.type ?? "";
  const message = body?.error?.message ?? "";
  let err;
  if (status === 401 || type === "authentication_error") err = new Error(tr("Claude 凭据无效：检查 ANTHROPIC_API_KEY 或 config.json 里的 llm.apiKey。"));
  else if (status === 429 || type === "rate_limit_error") err = new Error(tr("Claude 接口限流了，稍后再试。"));
  else err = new Error(tr("Claude 接口错误 {0}：{message}", { "0": status, message: message || type }));
  err.status = status;
  err.type = type;
  return err;
}

export function createAnthropicLlm(cfg, { fetchImpl = fetch, env = process.env, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const model = cfg.model || DEFAULT_MODEL;
  const useFallbacks = cfg.fallbacks === true || (cfg.fallbacks !== false && FALLBACK_MODELS.includes(model));
  const url = `${String(cfg.baseUrl || env.ANTHROPIC_BASE_URL || DEFAULT_BASE).replace(/\/+$/, "")}/v1/messages`;

  async function chat({ system = [], messages, maxTokens }) {
    const auth = authHeaders(cfg, env);
    if (!auth) throw new Error(tr("还没有 Claude 的 API Key：在设置里填上，或者设置环境变量 ANTHROPIC_API_KEY。"));
    const body = {
      model,
      // 思考在这代模型上常开且计入 max_tokens，别给太小
      max_tokens: maxTokens ?? cfg.maxTokens ?? 16000,
      // 稳定的人设块打缓存断点；时间、心情、记忆等易变内容放在它后面，不破坏缓存前缀
      system: system.map((s) => (s.cache ? { type: "text", text: s.text, cache_control: { type: "ephemeral" } } : { type: "text", text: s.text })),
      messages,
    };
    if (cfg.effort) body.output_config = { effort: cfg.effort };
    // 被安全策略误拒时，服务端在同一次请求里换个模型接着答（fallbacks: "default" 按拒答类别自动选）
    if (useFallbacks) body.fallbacks = "default";
    const headers = { "content-type": "application/json", "anthropic-version": API_VERSION, ...auth, ...(useFallbacks ? { "anthropic-beta": FALLBACK_BETA } : {}) };

    let response;
    let lastErr;
    for (let attempt = 0; attempt < 3 && !response; attempt++) {
      if (attempt) await sleep(lastErr?.retryAfterMs ?? 1000 * 2 ** attempt);
      let res;
      try {
        res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(cfg.timeoutMs ?? 600_000) });
      } catch (err) {
        lastErr = new Error(tr("连不上 Claude 接口：{message}", { message: err.message }));
        continue;
      }
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        response = data;
        break;
      }
      lastErr = apiError(res.status, data);
      const ra = Number(res.headers?.get?.("retry-after"));
      if (Number.isFinite(ra) && ra > 0) lastErr.retryAfterMs = Math.min(30_000, ra * 1000);
      if (!RETRYABLE.has(res.status)) throw lastErr;
    }
    if (!response) throw lastErr;

    // 先看 stop_reason 再读内容：被安全策略拒绝时 content 不可信
    if (response.stop_reason === "refusal") {
      const err = new Error(tr("模型拒绝了这次请求{0}", { "0": response.stop_details?.category ? `（${response.stop_details.category}）` : "" }));
      err.code = "refusal";
      throw err;
    }
    const text = (response.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    return {
      text,
      model: response.model,
      usage: {
        input: response.usage?.input_tokens ?? 0,
        output: response.usage?.output_tokens ?? 0,
        cacheRead: response.usage?.cache_read_input_tokens ?? 0,
      },
    };
  }

  return { provider: "anthropic", model, chat };
}
