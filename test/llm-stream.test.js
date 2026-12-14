// 整合聊天记录时用流式接收：模型边写边收，只要还在写就不算超时；卡住了、被限流了会自动重试。
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { createOpenAiLlm } from "../src/llm/openai.js";

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
const sse = (res) => res.writeHead(200, { "Content-Type": "text/event-stream" });
const delta = (content) => `data: ${JSON.stringify({ model: "m", choices: [{ delta: { content } }] })}\n\n`;

test("流式：一段一段收齐，比单次超时还长也不算超时", async () => {
  let body = null;
  const srv = await serve((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      body = JSON.parse(raw);
      sse(res);
      for (const part of ["{\"a\":", " \"你好", "呀\"}"]) {
        res.write(delta(part));
        await new Promise((r) => setTimeout(r, 60));
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 7 } })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  });
  try {
    // 整次超时 100ms，但流式只看"多久没有新内容"
    const llm = createOpenAiLlm({ baseUrl: srv.url, model: "m", timeoutMs: 100, streamIdleMs: 1000 });
    const r = await llm.chat({ messages: [{ role: "user", content: "hi" }], stream: true });
    assert.equal(body.stream, true);
    assert.equal(r.text, "{\"a\": \"你好呀\"}");
    assert.deepEqual(r.usage, { input: 5, output: 7 });
  } finally {
    await srv.close();
  }
});

test("流式：中途卡住就断开重来；被限流时按 Retry-After 等一下再试", async () => {
  let n = 0;
  const srv = await serve((req, res) => {
    req.resume();
    req.on("end", () => {
      n++;
      if (n === 1) { sse(res); res.write(delta("写到一半")); return; } // 卡住，不再发
      if (n === 2) { res.writeHead(429, { "Retry-After": "0", "Content-Type": "application/json" }); res.end("{}"); return; }
      sse(res);
      res.end(delta("好了") + "data: [DONE]\n\n");
    });
  });
  try {
    const llm = createOpenAiLlm({ baseUrl: srv.url, model: "m", streamIdleMs: 150 });
    const r = await llm.chat({ messages: [{ role: "user", content: "hi" }], stream: true });
    assert.equal(r.text, "好了");
    assert.equal(n, 3);
  } finally {
    await srv.close();
  }
});

test("不支持流式的服务（直接回 JSON）也照常能用", async () => {
  const srv = await serve((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ model: "m", choices: [{ message: { content: "普通回复" } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }));
    });
  });
  try {
    const llm = createOpenAiLlm({ baseUrl: srv.url, model: "m" });
    const r = await llm.chat({ messages: [{ role: "user", content: "hi" }], stream: true });
    assert.equal(r.text, "普通回复");
  } finally {
    await srv.close();
  }
});

test("模型偶尔回了空内容就再要一次；被内容审核拦下的不重试", async () => {
  let n = 0;
  const srv = await serve((req, res) => {
    req.resume();
    req.on("end", () => {
      n++;
      res.writeHead(200, { "Content-Type": "application/json" });
      const content = n === 1 ? "" : "在呢";
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
    });
  });
  try {
    const llm = createOpenAiLlm({ baseUrl: srv.url, model: "m" });
    assert.equal((await llm.chat({ messages: [{ role: "user", content: "hi" }] })).text, "在呢");
    assert.equal(n, 2);
  } finally {
    await srv.close();
  }

  let m = 0;
  const srv2 = await serve((req, res) => {
    req.resume();
    req.on("end", () => {
      m++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "" }, finish_reason: "content_filter" }] }));
    });
  });
  try {
    const llm = createOpenAiLlm({ baseUrl: srv2.url, model: "m" });
    assert.equal((await llm.chat({ messages: [{ role: "user", content: "hi" }] })).text, "");
    assert.equal(m, 1);
  } finally {
    await srv2.close();
  }
});
