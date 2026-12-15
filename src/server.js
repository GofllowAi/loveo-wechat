// 本地 HTTP 服务：
//   1. 设置台（/）——填 API、上传聊天记录、看整合进度、扫码连微信、试聊和纠正；
//   2. OpenAI 兼容接口（/v1/chat/completions）——把当前角色当成一个"模型"接给 OpenClaw；
//   3. JSON 接口（/api/*）——设置台和二次开发用。
// 默认只监听 127.0.0.1；要对外开放必须设置 server.apiKey。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OWNER_PEER } from "./channels/wechat/index.js";
import { MAX_STICKER_BYTES } from "./stickers.js";
import { silentLogger } from "./util/misc.js";
import { LANGS, dictFor, getLang, tr } from "./i18n/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
export const PROACTIVE_SENTINEL = "[[niannian:proactive]]";
const UPLOAD_LIMIT = 300 * 1024 * 1024;

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : (p?.text ?? ""))).join("\n");
  return "";
}

/**
 * OpenClaw 会在用户消息外面包一层元数据"信封"，这里尽力剥掉，只留对方真正说的话。
 * （信封格式随 OpenClaw 版本变化；剥不干净时打开 NIANNIAN_DEBUG=1 看原文，再来改这里。）
 */
export function stripEnvelope(raw) {
  let s = String(raw ?? "");
  s = s.replace(/^(?:\s*[^\n]*\(untrusted[^)\n]*\):[ \t]*\n```(?:json)?\n[\s\S]*?\n```[ \t]*\n*)+/i, "");
  s = s.replace(/^\s*\[[^\]\n]{0,160}\d{1,2}:\d{2}[^\]\n]{0,40}\]\s*/, "");
  s = s.replace(/\s*\[message_id:[^\]\n]*\]\s*$/i, "");
  return s.trim();
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error(tr("文件太大了")), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req, limit = 20 * 1024 * 1024) {
  const raw = (await readRaw(req, limit)).toString("utf8");
  if (!raw) return {};
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error(tr("请求体不是合法的 JSON")), { status: 400 });
  }
  // 各个接口都按「一个对象」取字段：null、数组、单个值一律挡在门口，别让后面读字段时报看不懂的错
  if (!data || typeof data !== "object" || Array.isArray(data)) throw Object.assign(new Error(tr("请求内容要是一个 JSON 对象")), { status: 400 });
  return data;
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
  res.end(body);
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

export function createServer({ app, cfg = app.cfg, log = silentLogger }) {
  const { host, port, apiKey } = cfg.server;
  if (!LOOPBACK.has(host) && !apiKey) {
    throw new Error("server.host 不是本机地址时必须设置 server.apiKey——这个服务能读到全部聊天记录和记忆。");
  }
  // 页面里带上当前语言的词条：脚本一开始就能同步翻译，不用等请求
  const page = () => {
    const lang = getLang();
    const i18n = JSON.stringify({ lang, langs: LANGS, dict: dictFor(lang) }).replace(/</g, "\\u003c");
    return fs
      .readFileSync(path.join(HERE, "web", "index.html"), "utf8")
      .replace(/<html lang="[^"]*">/, `<html lang="${lang}">`)
      .replace("</head>", () => `<script>window.LOVEO_BG = "${app.desktopBackground()}";</script>\n<script>window.LOVEO_I18N = ${i18n};</script>\n</head>`);
  };
  const clients = new Set();
  const push = (type, data) => {
    const line = `data: ${JSON.stringify({ type, ...data })}\n\n`;
    for (const res of clients) res.write(line);
  };
  const onImport = (job) => push("import", { job });
  const onWechat = (wechat) => push("wechat", { wechat });
  const onActivity = (a) => push("activity", { activity: { ...a, ts: Date.now() } });
  const onStatus = () => push("status", {});
  app.on("import", onImport);
  app.on("wechat", onWechat);
  app.on("activity", onActivity);
  app.on("status", onStatus);

  /** 防跨站 + 防 DNS 重绑定：只监听本机时 Host 也必须是本机；浏览器带来的 Origin 必须同源；写操作只收 JSON 或二进制上传（都会触发预检）。 */
  function guard(req, url, { upload = false } = {}) {
    const hostName = String(req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    if (LOOPBACK.has(host) && !LOOPBACK.has(hostName)) return "Host 不被允许";
    const origin = req.headers.origin;
    if (origin) {
      let originHost = "";
      try {
        originHost = new URL(origin).host;
      } catch {}
      if (originHost !== req.headers.host) return "跨站请求被拒绝";
    }
    const type = String(req.headers["content-type"] ?? "");
    if (req.method !== "GET" && !(type.startsWith("application/json") || (upload && type.startsWith("application/octet-stream")))) {
      return upload ? tr("上传请用 application/octet-stream") : tr("Content-Type 必须是 application/json");
    }
    if (apiKey) {
      const given = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || url.searchParams.get("key") || "";
      if (given !== apiKey) return "需要有效的 API Key";
    }
    return null;
  }

  const needEngine = () => {
    if (!app.engine) throw httpError(409, app.llmReady ? tr("还没有上线的角色，请先导入聊天记录") : tr("请先接入大模型并导入聊天记录"));
    return app.engine;
  };

  async function chatCompletions(req, res, body) {
    const engine = needEngine();
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = [...messages].reverse().find((m) => m?.role === "user");
    const raw = contentText(lastUser?.content);
    // 默认都算"主人"：微信直连、设置台、OpenClaw 共用同一份记忆；要分人请显式带请求头
    const peer = String(req.headers["x-niannian-peer"] || OWNER_PEER);
    log.debug(`[v1] peer=${peer} raw=${JSON.stringify(raw.slice(0, 400))}`);
    let bubbles;
    if (raw.includes(PROACTIVE_SENTINEL)) {
      bubbles = (await engine.proactiveOnce(peer, { channelId: "openclaw" })).bubbles;
      if (!bubbles.length) bubbles = ["NO_REPLY"]; // OpenClaw 的"这次不发"约定
    } else {
      const text = stripEnvelope(raw);
      if (!text) return json(res, 400, { error: { message: "messages 里没有用户消息", type: "invalid_request_error" } });
      bubbles = (await engine.replyOnce(peer, text, { channelId: "openclaw" })).bubbles;
      if (!bubbles.length) bubbles = ["嗯"];
    }
    const id = `chatcmpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const created = Math.floor(Date.now() / 1000);
    const model = body.model || "niannian";
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    if (!body.stream) {
      return json(res, 200, { id, object: "chat.completion", created, model, choices: [{ index: 0, message: { role: "assistant", content: bubbles.join("\n\n") }, finish_reason: "stop" }], usage });
    }
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive" });
    const chunk = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    chunk({ role: "assistant", content: "" });
    bubbles.forEach((b, i) => chunk({ content: i ? `\n\n${b}` : b }));
    chunk({}, "stop");
    if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`);
    res.end("data: [DONE]\n\n");
  }

  async function route(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    const p = url.pathname;
    const m = req.method;
    if (m === "GET" && (p === "/" || p === "/index.html")) {
      const hostName = String(req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
      if (LOOPBACK.has(host) && !LOOPBACK.has(hostName)) return json(res, 403, { error: { message: "Host 不被允许" } });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(page());
    }
    if (m === "GET" && p === "/health") return json(res, 200, { ok: true });
    if (m === "GET" && p === "/logo.png") {
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=3600" });
      return res.end(fs.readFileSync(path.join(HERE, "web", "logo.png")));
    }

    const upload = m === "POST" && (p === "/api/import/upload" || p === "/api/clone/import" || p === "/api/sticker/upload");
    const denied = guard(req, url, { upload });
    if (denied) return json(res, denied.includes("Key") ? 401 : 403, { error: { message: denied } });

    if (m === "GET") {
      if (p === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive" });
        res.write(": connected\n\n");
        clients.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }
      if (p === "/api/status") return json(res, 200, app.status());
      if (p.startsWith("/api/import/job/")) {
        const job = app.jobSnapshot(p.slice("/api/import/job/".length));
        return job ? json(res, 200, job) : json(res, 404, { error: { message: tr("没有这个任务") } });
      }
      if (p === "/api/stickers") return json(res, 200, app.stickersInfo());
      if (p.startsWith("/api/sticker/")) {
        const img = app.stickerImage(p.slice("/api/sticker/".length));
        if (!img) return json(res, 404, { error: { message: tr("没有这张表情包") } });
        // 图是用户（或者导入的文件）给的：只当图片看，别的网站也引用不了
        res.writeHead(200, {
          "Content-Type": img.mime, "Content-Length": img.data.length, "Cache-Control": "private, max-age=86400",
          "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cross-Origin-Resource-Policy": "same-origin",
        });
        return res.end(img.data);
      }
      if (p === "/api/brain") return json(res, 200, app.brainInfo() ?? { brain: null });
      if (p === "/api/memory-graph") {
        const g = app.memoryGraph();
        return g ? json(res, 200, g) : json(res, 409, { error: { message: tr("还没有上线的角色") } });
      }
      if (p === "/api/mind") {
        const mind = app.mindState();
        return mind ? json(res, 200, mind) : json(res, 409, { error: { message: tr("还没有上线的角色") } });
      }
      if (p === "/api/memories") {
        const engine = needEngine();
        return json(res, 200, {
          profile: engine.store.getProfile(OWNER_PEER),
          memories: engine.store.listMemories(OWNER_PEER).map(({ embedding, ...x }) => ({ ...x, R: engine.memory._R(x, engine.now()) })).reverse(),
          followups: engine.store.openFollowups(OWNER_PEER),
        });
      }
      if (p === "/api/history") {
        const engine = needEngine();
        const limit = Math.min(Number(url.searchParams.get("limit")) || 60, 500);
        return json(res, 200, { messages: engine.store.recentMessages(OWNER_PEER, limit).map((x) => ({ role: x.role, text: x.content, ts: x.ts, channel: x.channel })) });
      }
      if (p === "/v1/models") return json(res, 200, { object: "list", data: [{ id: "niannian", object: "model", created: 0, owned_by: "niannian" }] });
    }

    if (upload && p === "/api/clone/import") {
      const buf = await readRaw(req, 1024 * 1024 * 1024);
      try {
        return json(res, 200, app.importCloneFile(buf));
      } catch (err) {
        throw httpError(422, err.message);
      }
    }
    if (upload && p === "/api/sticker/upload") {
      return json(res, 200, app.addSticker(String(url.searchParams.get("name") ?? "").slice(0, 200), await readRaw(req, MAX_STICKER_BYTES)));
    }
    if (upload) {
      const name = String(url.searchParams.get("name") || "chat.txt").slice(0, 200);
      const buf = await readRaw(req, UPLOAD_LIMIT);
      try {
        return json(res, 200, app.addUpload(name, buf));
      } catch (err) {
        throw httpError(422, `「${name}」${err.message}`);
      }
    }

    if (m === "DELETE") {
      if (p.startsWith("/api/import/upload/")) return json(res, 200, { ok: app.removeUpload(p.slice("/api/import/upload/".length)) });
      if (p.startsWith("/api/sticker/")) {
        app.removeSticker(p.slice("/api/sticker/".length));
        return json(res, 200, { ok: true });
      }
      if (p.startsWith("/api/memory/")) {
        const engine = needEngine();
        return json(res, 200, { ok: engine.store.forgetMemory(Number(p.slice("/api/memory/".length))) });
      }
      if (p.startsWith("/api/clone/")) {
        await app.removeClone(decodeURIComponent(p.slice("/api/clone/".length)), { backups: url.searchParams.get("backups") === "1" });
        return json(res, 200, { ok: true });
      }
    }

    if (m === "POST" || m === "PUT") {
      const body = await readJson(req);
      switch (p) {
        case "/v1/chat/completions":
          return chatCompletions(req, res, body);
        case "/api/settings":
          try {
            return json(res, 200, app.saveSettings(body));
          } catch (err) {
            throw httpError(400, err.message);
          }
        case "/api/llm/test":
          return json(res, 200, await app.testLlm(body.llm ?? {}));
        case "/api/llm/models":
          try {
            return json(res, 200, { models: await app.listModels(body.llm ?? {}) });
          } catch (err) {
            throw httpError(422, err.message);
          }
        case "/api/import/paste": {
          const text = String(body.text ?? "");
          if (!text.trim()) throw httpError(400, tr("粘贴的内容是空的"));
          try {
            return json(res, 200, app.addUpload(body.name || tr("粘贴的聊天.txt"), text));
          } catch (err) {
            throw httpError(422, err.message);
          }
        }
        case "/api/import/sample":
          // 中文界面用中文样例，其它语言用英文样例（同样是虚构的小雨和阿伦）
          return getLang().startsWith("zh")
            ? json(res, 200, app.addUpload("样例：小雨和阿伦.txt", fs.readFileSync(path.join(HERE, "..", "examples", "sample-chat.txt"))))
            : json(res, 200, app.addUpload("Sample - Yu and Alan.txt", fs.readFileSync(path.join(HERE, "..", "examples", "sample-chat.en.txt"))));
        case "/api/import/estimate":
          if (body.uploadIds !== undefined && !Array.isArray(body.uploadIds)) throw httpError(400, tr("请求格式不对：{field}", { field: "uploadIds" }));
          return json(res, 200, app.estimate(body.uploadIds ?? [], body.depth, body.appendTo ?? ""));
        case "/api/import/start":
          try {
            return json(res, 200, app.startImport(body));
          } catch (err) {
            throw httpError(422, err.message);
          }
        case "/api/clone":
          return json(res, 200, app.saveCard(body));
        case "/api/brain":
          try {
            return json(res, 200, app.saveBrain(body));
          } catch (err) {
            throw httpError(422, err.message);
          }
        case "/api/clone/export":
          try {
            return json(res, 200, app.exportActive());
          } catch (err) {
            throw httpError(422, err.message);
          }
        case "/api/backup/now":
          return json(res, 200, { ...app.autoBackup({ force: true }), info: app.backupInfo() });
        case "/api/rehearse":
          try {
            return json(res, 200, await app.rehearse(body.k));
          } catch (err) {
            throw httpError(422, err.message);
          }
        case "/api/rehearse/rate":
          try {
            return json(res, 200, app.rateRehearsal(body.id, body.like));
          } catch (err) {
            throw httpError(422, err.message);
          }
        case "/api/demo":
          try {
            return json(res, 200, await app.setDemo(!!body.on));
          } catch (err) {
            throw httpError(409, err.message);
          }
        case "/api/clone/activate":
          return json(res, 200, app.activate(String(body.id ?? "")));
        case "/api/clone/rebuild":
          try {
            return json(res, 200, app.rebuild(body.depth));
          } catch (err) {
            throw httpError(422, err.message);
          }
        case "/api/sticker":
          return json(res, 200, app.renameSticker(body.id, body.name));
        case "/api/try": {
          const engine = needEngine();
          const r = await engine.replyOnce(OWNER_PEER, body.text, { channelId: "console", stickers: true });
          return json(res, 200, { bubbles: r.bubbles, plan: r.plan, thought: r.thought, turn: r.turn, mind: engine.mindState(OWNER_PEER) });
        }
        case "/api/feedback": {
          const ok = needEngine().correct(OWNER_PEER, String(body.text ?? ""), { turn: body.turn ?? null });
          if (!ok) throw httpError(422, tr("还没有可以纠正的回复"));
          return json(res, 200, { ok });
        }
        case "/api/memory/consolidate":
          return json(res, 200, await needEngine().consolidate(OWNER_PEER));
        case "/api/memory": {
          const r = await needEngine().memory.add(OWNER_PEER, { content: body.content, importance: 8, kind: body.kind, source: "manual" });
          return r ? json(res, 200, r) : json(res, 400, { error: { message: tr("内容不能为空") } });
        }
        case "/api/wechat/login":
          return json(res, 200, app.wechatLogin({ relogin: !!body.relogin }));
        case "/api/wechat/verify":
          app.wechatVerify(body.code);
          return json(res, 200, { ok: true });
        case "/api/wechat/logout":
          await app.wechatLogout();
          return json(res, 200, app.wechatStatus());
        case "/api/pause":
          app.setPaused(!!body.paused);
          return json(res, 200, app.wechatStatus());
        // 给 OpenClaw 插件桥接 / 二次开发用
        case "/api/reply": {
          const engine = needEngine();
          const text = body.envelope ? stripEnvelope(body.text) : body.text;
          const r = await engine.replyOnce(String(body.peer || OWNER_PEER), text, { channelId: String(body.channel || "api") });
          return json(res, 200, { bubbles: r.bubbles, delays: r.plan ? r.plan.items.map((i) => i.typingMs + i.pauseMs) : [] });
        }
        case "/api/proactive": {
          const r = await needEngine().proactiveOnce(String(body.peer || OWNER_PEER), { force: body.reason ? String(body.reason) : null, channelId: String(body.channel || "api") });
          return json(res, 200, r);
        }
        default:
          break;
      }
    }
    return json(res, 404, { error: { message: "not found" } });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      // 程序自己的错（读了空值的字段之类）才算 500；「角色不存在」「现在不需要验证码」这类正常的拒绝是 422
      const bug = err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError || err instanceof SyntaxError;
      const status = err.status ?? (bug ? 500 : 422);
      if (status >= 500) log.error?.(`${req.method} ${req.url}: ${err.stack ?? err.message}`);
      if (res.headersSent) return res.end();
      json(res, status, { error: { message: bug && !err.status ? tr("出了点问题：{message}", { message: err.message }) : err.message } });
    });
  });

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve(server.address()));
      }),
    close: () =>
      new Promise((resolve) => {
        app.off("import", onImport);
        app.off("wechat", onWechat);
        app.off("activity", onActivity);
        app.off("status", onStatus);
        for (const res of clients) res.end();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
