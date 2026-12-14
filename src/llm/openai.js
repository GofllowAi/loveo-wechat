import { tr } from "../i18n/index.js";
import { connectError } from "../util/net.js";

// OpenAI 兼容接口（DeepSeek、硅基流动、通义、Moonshot、Ollama、vLLM……）。
// 只用 /chat/completions 的最小公共子集，原生 fetch，无依赖。

const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

export function createOpenAiLlm(cfg, { fetchImpl = fetch } = {}) {
  if (!cfg.baseUrl) {
    throw new Error(tr("OpenAI 兼容接口需要接口地址（例如 https://api.deepseek.com/v1）：在设置台「大模型」里填上，或设置环境变量 NIANNIAN_LLM_BASE_URL。"));
  }
  if (!cfg.model) throw new Error(tr("还没填模型名：在设置台「大模型」里填上，或点「选择模型」从服务商列表里选。"));
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  /**
   * stream：边生成边收。整理聊天记录时模型一次要写很长一段，不流式的话要等整段写完，
   * 很容易超过 90 秒被当成超时、整段重来。流式时只要模型还在往回写就不算超时（60 秒没有新内容才算），整次最多 10 分钟。
   */
  async function chat({ system = [], messages, maxTokens, temperature, stream = false }) {
    const body = {
      model: cfg.model,
      messages: [{ role: "system", content: system.map((s) => s.text).join("\n\n") }, ...messages],
      max_tokens: maxTokens ?? cfg.maxTokens ?? 2048,
      temperature: temperature ?? cfg.temperature ?? 0.9,
      stream: !!stream,
    };
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, lastErr?.retryAfterMs ?? 800 * 2 ** attempt));
      const ctrl = new AbortController();
      const total = setTimeout(() => ctrl.abort(new Error(tr("超时"))), stream ? cfg.streamTimeoutMs ?? 600_000 : cfg.timeoutMs ?? 90_000);
      try {
        let res;
        try {
          res = await fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
            body: JSON.stringify(body),
            signal: ctrl.signal,
          });
        } catch (err) {
          lastErr = connectError(url, err);
          continue;
        }
        if (!res.ok) {
          const detail = (await res.text().catch(() => "")).slice(0, 300);
          lastErr = new Error(tr("模型接口返回 {status}：{detail}", { status: res.status, detail }));
          lastErr.status = res.status;
          const raw = res.headers?.get?.("retry-after");
          const ra = raw == null || raw === "" ? NaN : Number(raw);
          if (Number.isFinite(ra) && ra >= 0) lastErr.retryAfterMs = Math.min(30_000, ra * 1000);
          if (RETRYABLE.has(res.status)) continue;
          throw lastErr;
        }
        const isStream = stream && String(res.headers?.get?.("content-type") ?? "").includes("event-stream") && res.body?.getReader;
        let out;
        let filtered = false;
        try {
          if (isStream) out = await readStream(res, ctrl, cfg.streamIdleMs ?? 60_000);
          else {
            const data = await res.json();
            const choice = data.choices?.[0];
            const msg = choice?.message;
            filtered = choice?.finish_reason === "content_filter";
            const text =
              typeof msg?.content === "string"
                ? msg.content
                : Array.isArray(msg?.content)
                  ? msg.content.map((p) => p?.text ?? "").join("")
                  : "";
            out = {
              text,
              model: data.model ?? cfg.model,
              usage: { input: data.usage?.prompt_tokens ?? 0, output: data.usage?.completion_tokens ?? 0 },
            };
          }
        } catch (err) {
          lastErr = new Error(tr("读取模型回复时断开了：{message}", { message: err.message }));
          continue;
        }
        // 偶尔接口会正常返回、内容却是空的（TA 就会不回这条消息）：再要一次；被内容审核拦下的不重试
        if (!out.text.trim() && !filtered && attempt < 2) {
          lastErr = new Error(tr("模型返回了空内容"));
          continue;
        }
        return out;
      } finally {
        clearTimeout(total);
      }
    }
    throw lastErr;
  }

  /** 读 SSE 流：把每一小段 delta.content 拼起来；60 秒没有新内容就放弃这次。 */
  async function readStream(res, ctrl, idleMs) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", text = "", model = cfg.model, usage = null, timer;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(new Error(tr("模型 {0} 秒没有新内容", { "0": Math.round(idleMs / 1000) }))), idleMs); };
    arm();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        arm();
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          let j;
          try { j = JSON.parse(payload); } catch { continue; }
          if (j.model) model = j.model;
          const d = j.choices?.[0]?.delta;
          if (typeof d?.content === "string") text += d.content;
          if (j.usage) usage = j.usage;
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return { text, model, usage: { input: usage?.prompt_tokens ?? 0, output: usage?.completion_tokens ?? 0 } };
  }

  return { provider: "openai", model: cfg.model, chat };
}
