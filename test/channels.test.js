import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WechatChannel } from "../src/channels/wechat/index.js";
import crypto from "node:crypto";
import { IlinkClient, bodyFromItems, isTrustedUrl, parseIlinkJson } from "../src/channels/wechat/ilink.js";
import { createAnthropicLlm } from "../src/llm/anthropic.js";
import { createOpenAiLlm } from "../src/llm/openai.js";
import { fetchModels } from "../src/providers.js";
import { App } from "../src/app.js";
import { PROJECT_ROOT } from "../src/config.js";
import { createServer, stripEnvelope } from "../src/server.js";
import { waitFor } from "./helpers.js";

// ---------- 假的 iLink 服务器 ----------
function startMockIlink() {
  const log = [];
  const statuses = [{ status: "wait" }, { status: "scaned" }, { status: "confirmed", bot_token: "TOKEN-1", ilink_bot_id: "abc@im.bot", baseurl: "https://ilinkai.weixin.qq.com", ilink_user_id: "owner@im.wechat" }];
  let updates = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const url = new URL(req.url, "http://x");
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
    const send = (obj) => res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
    switch (url.pathname) {
      case "/ilink/bot/get_bot_qrcode":
        return send({ qrcode: "QR-1", qrcode_img_content: "https://liteapp.weixin.qq.com/q/demo?qrcode=QR-1" });
      case "/ilink/bot/get_qrcode_status":
        return send(statuses.shift() ?? { status: "wait" });
      case "/ilink/bot/getupdates":
        if (updates++ === 0) {
          // message_id 故意用超出双精度的大整数
          return send(`{"ret":0,"get_updates_buf":"BUF-1","msgs":[
            {"message_id":12345678901234567890,"from_user_id":"owner@im.wechat","message_type":1,"create_time_ms":1763121600000,"context_token":"CTX-1","item_list":[{"type":1,"text_item":{"text":"你好呀"}}]},
            {"message_id":12345678901234567891,"from_user_id":"stranger@im.wechat","message_type":1,"context_token":"CTX-2","item_list":[{"type":1,"text_item":{"text":"我是路人"}}]},
            {"message_id":12345678901234567892,"from_user_id":"owner@im.wechat","message_type":2,"item_list":[{"type":1,"text_item":{"text":"机器人自己的回声"}}]}
          ]}`);
        }
        await new Promise((r) => setTimeout(r, 40));
        return send({ ret: 0, msgs: [], get_updates_buf: "BUF-1" });
      case "/ilink/bot/getconfig":
        return send({ ret: 0, typing_ticket: "TICKET-1" });
      default:
        return send({ ret: 0 });
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, log, origin: `http://127.0.0.1:${server.address().port}` })));
}

test("微信：扫码登录 → 收消息（仅主人）→ 正在输入 → 回复，请求格式对齐官方协议", async () => {
  const mock = await startMockIlink();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-test-"));
  const fetchImpl = (url, init) => fetch(String(url).replace(/^https:\/\/[^/]+/, mock.origin), init);
  try {
    const wx = new WechatChannel({ home, cfg: { botAgent: "NianNian" }, fetchImpl });
    assert.equal(wx.loggedIn, false);
    const seen = [];
    let qr = "";
    const account = await wx.login({ onQr: (c) => (qr = c), onStatus: (s) => seen.push(s) });
    assert.equal(qr, "https://liteapp.weixin.qq.com/q/demo?qrcode=QR-1");
    assert.deepEqual(seen, ["wait", "scaned", "confirmed"]);
    assert.equal(account.userId, "owner@im.wechat");
    assert.equal(fs.statSync(path.join(home, "wechat", "account.json")).mode & 0o777, 0o600);

    const qrReq = mock.log.find((r) => r.path === "/ilink/bot/get_bot_qrcode");
    assert.equal(qrReq.method, "POST");
    assert.equal(qrReq.query.bot_type, "3");
    assert.deepEqual(qrReq.body, { local_token_list: [] });
    assert.equal(qrReq.headers.authorization, undefined);
    const statusReq = mock.log.find((r) => r.path === "/ilink/bot/get_qrcode_status");
    assert.equal(statusReq.method, "GET");
    assert.equal(statusReq.query.qrcode, "QR-1");

    const inbox = [];
    wx.start(async (msg) => inbox.push(msg));
    await waitFor(() => inbox.length === 1);
    assert.deepEqual(inbox[0], { peer: "owner", text: "你好呀", ts: 1763121600000, meta: { messageId: "12345678901234567890" } });

    await wx.typing("owner", true);
    await wx.send("owner", "在呢");
    await wx.typing("owner", false);
    await wx.stop();

    const updatesReq = mock.log.find((r) => r.path === "/ilink/bot/getupdates");
    assert.equal(updatesReq.headers.authorization, "Bearer TOKEN-1");
    assert.equal(updatesReq.headers.authorizationtype, "ilink_bot_token");
    assert.equal(updatesReq.headers["ilink-app-id"], "bot");
    assert.equal(updatesReq.headers["ilink-app-clientversion"], String((2 << 16) | (4 << 8) | 10));
    assert.match(Buffer.from(updatesReq.headers["x-wechat-uin"], "base64").toString(), /^\d+$/);
    assert.deepEqual(updatesReq.body, { get_updates_buf: "", base_info: { channel_version: "2.4.10", bot_agent: "NianNian" } });
    assert.equal(mock.log.filter((r) => r.path === "/ilink/bot/getupdates")[1].body.get_updates_buf, "BUF-1");

    const sendReq = mock.log.find((r) => r.path === "/ilink/bot/sendmessage");
    const { client_id, ...msg } = sendReq.body.msg;
    assert.match(client_id, /^niannian:\d+-[0-9a-f]{8}$/);
    assert.deepEqual(msg, { from_user_id: "", to_user_id: "owner@im.wechat", message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text: "在呢" } }], context_token: "CTX-1" });

    const typing = mock.log.filter((r) => r.path === "/ilink/bot/sendtyping").map((r) => r.body);
    assert.deepEqual(typing.map((t) => t.status), [1, 2]);
    assert.equal(typing[0].typing_ticket, "TICKET-1");
    assert.deepEqual(mock.log.find((r) => r.path === "/ilink/bot/getconfig").body, { ilink_user_id: "owner@im.wechat", base_info: { channel_version: "2.4.10", bot_agent: "NianNian" }, context_token: "CTX-1" });

    // 重启后凭据、游标、会话 token 都还在
    const again = new WechatChannel({ home, fetchImpl });
    assert.equal(again.loggedIn, true);
    assert.equal(again.tokens["owner@im.wechat"], "CTX-1");
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "wechat", "sync.json"), "utf8")).get_updates_buf, "BUF-1");
  } finally {
    mock.server.close();
    mock.server.closeAllConnections();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("微信：处理出错的消息，服务器再发来时还能再处理；一批处理完才记进度", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-test-"));
  fs.mkdirSync(path.join(home, "wechat"));
  fs.writeFileSync(path.join(home, "wechat", "account.json"), JSON.stringify({ token: "T", botId: "b", baseUrl: "https://ilinkai.weixin.qq.com", userId: "o" }));
  const m1 = { message_type: 1, from_user_id: "o", message_id: "m1", item_list: [{ type: 1, text_item: { text: "在吗" } }] };
  let polls = 0;
  const fetchImpl = async (url) => {
    if (!String(url).includes("getupdates")) return new Response("{}");
    polls++;
    if (polls === 1) return new Response(JSON.stringify({ ret: 0, msgs: [m1], get_updates_buf: "BUF-1" }));
    if (polls === 2) return new Response(JSON.stringify({ ret: 0, msgs: [m1], get_updates_buf: "BUF-2" })); // 服务器又发了一次
    await new Promise((r) => setTimeout(r, 50));
    return new Response(JSON.stringify({ ret: 0, msgs: [] }));
  };
  const wx = new WechatChannel({ home, fetchImpl });
  const syncAt = [];
  let calls = 0;
  wx.start(async () => {
    calls++;
    syncAt.push(fs.existsSync(path.join(home, "wechat", "sync.json")) ? JSON.parse(fs.readFileSync(path.join(home, "wechat", "sync.json"), "utf8")).get_updates_buf : "");
    if (calls === 1) throw new Error("数据库忙");
  });
  await waitFor(() => calls === 2);
  await waitFor(() => polls >= 3);
  await wx.stop();
  assert.deepEqual(syncAt, ["", "BUF-1"]); // 处理第一批时还没记下 BUF-1
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "wechat", "sync.json"), "utf8")).get_updates_buf, "BUF-2");
  fs.rmSync(home, { recursive: true, force: true });
});

test("微信：登录失效（-14）时停止轮询并通知", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-test-"));
  fs.mkdirSync(path.join(home, "wechat"));
  fs.writeFileSync(path.join(home, "wechat", "account.json"), JSON.stringify({ token: "T", botId: "b", baseUrl: "https://ilinkai.weixin.qq.com", userId: "o" }));
  const fetchImpl = async () => new Response(JSON.stringify({ errcode: -14, errmsg: "session expired" }));
  const wx = new WechatChannel({ home, fetchImpl });
  let notified = false;
  wx.onExpired = () => (notified = true);
  wx.start(async () => {});
  await waitFor(() => notified);
  assert.equal(wx.expired, true);
  await assert.rejects(wx.send("owner", "hi"), /失效/);
  await wx.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("微信：没拿到扫码者是谁时，谁的消息都不自动回（本人、别人都不回）；知道是谁时只回本人", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-test-"));
  try {
    const wx = new WechatChannel({ home, fetchImpl: async () => new Response("{}") });
    const got = [];
    const onMessage = async (m) => got.push(m.peer);
    const msg = (from, id) => ({ message_type: 1, from_user_id: from, message_id: id, item_list: [{ type: 1, text_item: { text: "在吗" } }] });
    wx.account = { token: "T", botId: "b", baseUrl: "https://ilinkai.weixin.qq.com", userId: "" };
    assert.equal(wx.ownerUnknown, true);
    await wx._handle(msg("owner@im.wechat", "m1"), onMessage);
    await wx._handle(msg("stranger@im.wechat", "m2"), onMessage);
    assert.deepEqual(got, []);
    wx.cfg = { allowFrom: ["friend@im.wechat"] }; // 高级设置里点名允许的人照常回
    await wx._handle(msg("friend@im.wechat", "m3"), onMessage);
    assert.deepEqual(got, ["wx:friend@im.wechat"]);
    // 重新扫码拿到了扫码者：只回本人
    got.length = 0;
    wx.cfg = {};
    wx.account = { ...wx.account, userId: "owner@im.wechat" };
    assert.equal(wx.ownerUnknown, false);
    await wx._handle(msg("owner@im.wechat", "m4"), onMessage);
    await wx._handle(msg("stranger@im.wechat", "m5"), onMessage);
    assert.deepEqual(got, ["owner"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("微信：扫码过程中可以取消（断开或重新扫码时不会在后台一直轮询）", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-test-"));
  let polls = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes("get_bot_qrcode")) return new Response(JSON.stringify({ qrcode: "Q", qrcode_img_content: "https://x/q" }));
    polls++;
    return new Response(JSON.stringify({ status: "wait" }));
  };
  const wx = new WechatChannel({ home, fetchImpl });
  const ac = new AbortController();
  const p = wx.login({ onQr: () => {}, signal: ac.signal });
  await waitFor(() => polls >= 1);
  ac.abort();
  await assert.rejects(p, /取消/);
  const after = polls;
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(polls, after);
  fs.rmSync(home, { recursive: true, force: true });
});

test("微信：消息体解析（语音转写、图片占位、引用）与大整数 id", () => {
  assert.equal(bodyFromItems([{ type: 3, voice_item: { text: "我到家了" } }]), "我到家了");
  assert.equal(bodyFromItems([{ type: 2 }, { type: 1, text_item: { text: "好看吗" } }]), "[图片]\n好看吗");
  // 表情包、位置、链接卡片这类认不出的消息也交给 TA，不再一声不吭
  assert.equal(bodyFromItems([{ type: 47 }]), "[表情包或其它消息]");
  assert.equal(bodyFromItems([{ type: 1, text_item: { text: "看这个" } }, { type: 99 }]), "看这个\n[表情包或其它消息]");
  assert.equal(bodyFromItems([{}]), "");
  assert.equal(bodyFromItems([{ type: 1, text_item: { text: "对" }, ref_msg: { title: "明天见" } }]), "（引用：明天见）\n对");
  assert.equal(parseIlinkJson('{"message_id": 12345678901234567890, "n": 5}').message_id, "12345678901234567890");
});

/**
 * 假的图片上传：getuploadurl 给上传参数（或 fullUrl），CDN 按 cdnStatus 依次回应（200 时带 x-encrypted-param），sendmessage 照收。
 */
function startMockCdn({ cdnStatus = [200], fullUrl = "" } = {}) {
  const log = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, "http://x");
    const entry = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, raw };
    log.push(entry);
    if (url.pathname === "/c2c/upload") {
      const status = cdnStatus.length > 1 ? cdnStatus.shift() : cdnStatus[0];
      res.writeHead(status, status === 200 ? { "x-encrypted-param": "DOWNLOAD-PARAM-1" } : {});
      return res.end();
    }
    entry.body = JSON.parse(raw.toString());
    if (url.pathname === "/ilink/bot/getuploadurl") return res.end(JSON.stringify(fullUrl ? { ret: 0, upload_full_url: fullUrl } : { ret: 0, upload_param: "UP-PARAM-1" }));
    res.end(JSON.stringify({ ret: 0 }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, log, origin: `http://127.0.0.1:${server.address().port}` })));
}

test("微信发图片（表情包）：登记 → 加密传到 CDN → 发图片消息，请求格式对齐官方协议，加密后能还原", async () => {
  const mock = await startMockCdn();
  const fetchImpl = (url, init) => fetch(String(url).replace(/^https:\/\/[^/]+/, mock.origin), init);
  try {
    const client = new IlinkClient({ token: "TOKEN-1", fetchImpl });
    const img = Buffer.concat([Buffer.from("GIF89a"), crypto.randomBytes(1000)]);
    await client.sendImage("owner@im.wechat", img, "CTX-1");
    assert.deepEqual(mock.log.map((r) => r.path), ["/ilink/bot/getuploadurl", "/c2c/upload", "/ilink/bot/sendmessage"]);

    const [reg, put, msg] = mock.log;
    assert.equal(reg.headers.authorization, "Bearer TOKEN-1");
    const { filekey, aeskey, rawfilemd5, base_info, ...rest } = reg.body;
    assert.match(filekey, /^[0-9a-f]{32}$/);
    assert.match(aeskey, /^[0-9a-f]{32}$/);
    assert.equal(rawfilemd5, crypto.createHash("md5").update(img).digest("hex"));
    assert.equal(base_info.channel_version, "2.4.10");
    assert.deepEqual(rest, { media_type: 1, to_user_id: "owner@im.wechat", rawsize: img.length, filesize: Math.ceil((img.length + 1) / 16) * 16, no_need_thumb: true });

    // CDN 收到的是 AES-128-ECB 加密后的图，用登记时的钥匙能原样解出来
    assert.equal(put.method, "POST");
    assert.deepEqual(put.query, { encrypted_query_param: "UP-PARAM-1", filekey });
    assert.equal(put.headers["content-type"], "application/octet-stream");
    assert.equal(put.headers.authorization, undefined, "登录凭据不发给 CDN");
    assert.notDeepEqual(put.raw.subarray(0, 6), img.subarray(0, 6));
    const d = crypto.createDecipheriv("aes-128-ecb", Buffer.from(aeskey, "hex"), null);
    assert.deepEqual(Buffer.concat([d.update(put.raw), d.final()]), img);

    const { client_id, ...m } = msg.body.msg;
    assert.match(client_id, /^niannian:/);
    assert.deepEqual(m, {
      from_user_id: "", to_user_id: "owner@im.wechat", message_type: 2, message_state: 2, context_token: "CTX-1",
      item_list: [{ type: 2, image_item: { media: { encrypt_query_param: "DOWNLOAD-PARAM-1", aes_key: Buffer.from(aeskey).toString("base64"), encrypt_type: 1 }, mid_size: put.raw.length } }],
    });
  } finally {
    mock.server.close();
    mock.server.closeAllConnections();
  }
});

test("微信发图片：上传地址不是微信的不传；CDN 回 4xx 不重试，其它错误最多试 3 次", async () => {
  assert.ok(isTrustedUrl("https://novac2c.cdn.weixin.qq.com/c2c/upload?x=1"));
  for (const bad of ["http://novac2c.cdn.weixin.qq.com/c2c", "https://evil.example.com/qq.com", "https://qq.com.evil.io/", "not a url"]) assert.ok(!isTrustedUrl(bad), bad);
  const img = Buffer.from("GIF89a-0123456789");
  const run = async (opts) => {
    const mock = await startMockCdn(opts);
    const fetchImpl = (url, init) => fetch(String(url).replace(/^https:\/\/[^/]+/, mock.origin), init);
    try {
      const err = await new IlinkClient({ token: "T", fetchImpl }).sendImage("u@im.wechat", img, "C").then(() => null, (e) => e);
      return { err, paths: mock.log.map((r) => r.path) };
    } finally {
      mock.server.close();
      mock.server.closeAllConnections();
    }
  };
  let r = await run({ fullUrl: "https://evil.example.com/upload" });
  assert.match(r.err.message, /没有拿到图片的上传地址/);
  assert.deepEqual(r.paths, ["/ilink/bot/getuploadurl"]);
  r = await run({ cdnStatus: [403] });
  assert.match(r.err.message, /图片上传失败（HTTP 403）/);
  assert.deepEqual(r.paths.filter((p) => p === "/c2c/upload").length, 1);
  assert.ok(!r.paths.includes("/ilink/bot/sendmessage"));
  r = await run({ cdnStatus: [500, 502, 503] });
  assert.match(r.err.message, /HTTP 503/);
  assert.equal(r.paths.filter((p) => p === "/c2c/upload").length, 3);
  r = await run({ cdnStatus: [500, 200] });
  assert.equal(r.err, null);
  assert.deepEqual(r.paths, ["/ilink/bot/getuploadurl", "/c2c/upload", "/c2c/upload", "/ilink/bot/sendmessage"]);
});

// ---------- 设置台 HTTP 服务（完整走一遍：接模型 → 上传 → 整合 → 试聊 → 纠正 → 连微信） ----------
async function withApp(fn, { overrides = {}, fetchImpl } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-app-"));
  const app = new App({ home, overrides: { server: { host: "127.0.0.1", port: 0, apiKey: "" }, humanize: { speed: 0, debounceMs: 10 }, user: { timezone: "Asia/Shanghai" }, ...overrides }, fetchImpl });
  const srv = createServer({ app });
  const { port } = await srv.listen();
  const base = `http://127.0.0.1:${port}`;
  const call = async (p, { method = "GET", body, raw, headers = {} } = {}) => {
    const h = { ...headers };
    let payload;
    if (raw !== undefined) {
      h["Content-Type"] = "application/octet-stream";
      payload = raw;
    } else if (body !== undefined) {
      h["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(base + p, { method, headers: h, body: payload });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    await fn({ app, base, call, home });
  } finally {
    await srv.close();
    await app.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function waitJob(call, id) {
  for (let i = 0; i < 200; i++) {
    const { data } = await call(`/api/import/job/${id}`);
    if (data.status !== "running") return data;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("整合超时");
}

test("设置台：接入模型 → 上传聊天记录 → 整合 → 试聊像 TA → 纠正后更像", async () => {
  await withApp(async ({ call, app }) => {
    let { data: st } = await call("/api/status");
    assert.equal(st.llm.ready, false);
    assert.ok(st.providers.some((p) => p.id === "deepseek") && st.providers.some((p) => p.id === "anthropic"));
    assert.equal((await call("/api/import/start", { method: "POST", body: { uploadIds: [] } })).status, 422); // 还没接模型

    st = (await call("/api/settings", { method: "POST", body: { llm: { provider: "mock", preset: "mock" } } })).data;
    assert.equal(st.llm.ready, true);
    assert.equal((await call("/api/llm/test", { method: "POST", body: {} })).data.ok, true);

    // 上传（二进制）+ 粘贴
    const up = await call("/api/import/upload?name=sample-chat.txt", { method: "POST", raw: fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.txt")) });
    assert.equal(up.status, 200);
    assert.equal(up.data.format, "txt-时间在前");
    assert.deepEqual(up.data.participants.map((p) => p.name), ["小雨", "阿伦"]);
    const bad = await call("/api/import/paste", { method: "POST", body: { text: "随便一段没有格式的文字" } });
    assert.equal(bad.status, 422);
    assert.match(bad.data.error.message, /没认出/);
    assert.ok((await call("/api/import/estimate", { method: "POST", body: { uploadIds: [up.data.id], depth: "quick" } })).data.calls >= 1);

    const { data: job } = await call("/api/import/start", { method: "POST", body: { uploadIds: [up.data.id], target: "小雨", me: "阿伦", relation: "女朋友", depth: "quick" } });
    const done = await waitJob(call, job.id);
    assert.equal(done.status, "done", done.error);
    assert.ok(done.steps.every((s) => s.status === "done"));

    st = (await call("/api/status")).data;
    assert.equal(st.clone.name, "小雨");
    assert.equal(st.clone.relation, "女朋友");
    assert.ok(st.clone.chips.includes("不用句号"));
    assert.match(st.clone.card, /说话方式/);
    assert.equal(st.uploads.length, 0);
    assert.ok(st.clones.some((c) => c.name === "小雨") && st.clones.some((c) => c.preset));

    // 试聊：回复来自 TA 真实说过的话，而且按 TA 的习惯不带句号
    const t1 = await call("/api/try", { method: "POST", body: { text: "今天又加班到十点" } });
    assert.equal(t1.status, 200);
    assert.ok(t1.data.bubbles.length >= 1 && t1.data.bubbles.every((b) => !b.endsWith("。")));
    assert.ok(t1.data.bubbles.some((b) => /加班|老板|心疼|吃饭/.test(b)), JSON.stringify(t1.data.bubbles));

    // 纠正：之后同样的话优先参考纠正过的说法
    assert.equal((await call("/api/feedback", { method: "POST", body: { text: "又加班！！ / 你们老板是魔鬼吧" } })).status, 200);
    const t2 = await call("/api/try", { method: "POST", body: { text: "今天又加班到十点" } });
    assert.match(t2.data.bubbles.join(""), /魔鬼/);

    // 记忆可以看、可以加
    const mem = await call("/api/memory", { method: "POST", body: { content: "对方对芒果过敏" } });
    assert.equal(mem.status, 200);
    const mems = (await call("/api/memories")).data;
    assert.ok(mems.memories.some((m) => m.content === "对方对芒果过敏"));
    assert.ok(mems.profile.length >= 0);

    // 改人格档案马上生效
    await call("/api/clone", { method: "POST", body: { card: "## 你是谁\n你是小雨，护士。" } });
    assert.match(app.engine.stableSystem, /你是小雨，护士/);

    // 切到预设角色再切回来
    const presetId = st.clones.find((c) => c.preset).id;
    assert.equal((await call("/api/clone/activate", { method: "POST", body: { id: presetId } })).data.clone.kind, "preset");
    assert.equal((await call("/api/clone/activate", { method: "POST", body: { id: st.clone.id } })).data.clone.name, "小雨");
  });
});

test("设置台：保存 API Key 后不回显；换服务商要求填模型", async () => {
  const fakeLlm = { provider: "openai", model: "m", chat: async () => ({ text: "在的", usage: {} }) };
  await withApp(async ({ call, app }) => {
    app.llmFactory = () => fakeLlm;
    const st = (await call("/api/settings", { method: "POST", body: { llm: { provider: "openai", preset: "deepseek", baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-secret", model: "deepseek-chat" } } })).data;
    assert.equal(st.llm.hasKey, true);
    assert.ok(!JSON.stringify(st).includes("sk-secret"));
    // 不填 key 再保存一次，旧 key 保留
    await call("/api/settings", { method: "POST", body: { llm: { provider: "openai", preset: "deepseek", baseUrl: "https://api.deepseek.com/v1", apiKey: "", model: "deepseek-chat" } } });
    assert.equal(app.cfg.llm.apiKey, "sk-secret");
    // 换了服务商（同样是 OpenAI 兼容接口）：拉模型列表、连接测试都不能带上 DeepSeek 的 Key
    const seen = [];
    app.fetchImpl = async (url, init) => (seen.push({ url: String(url), auth: init?.headers?.Authorization ?? "" }), new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 }));
    await call("/api/llm/models", { method: "POST", body: { llm: { provider: "openai", preset: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "" } } });
    assert.deepEqual(seen.at(-1), { url: "https://openrouter.ai/api/v1/models", auth: "" });
    await call("/api/llm/models", { method: "POST", body: { llm: { provider: "openai", preset: "deepseek", baseUrl: "https://api.deepseek.com/v1/", apiKey: "" } } });
    assert.equal(seen.at(-1).auth, "Bearer sk-secret"); // 同一家、同一个地址（末尾多个斜杠也算同一个）：沿用
    let made = null;
    app.llmFactory = (cfg) => ((made = cfg), fakeLlm);
    await call("/api/llm/test", { method: "POST", body: { llm: { provider: "openai", preset: "ollama", baseUrl: "http://localhost:11434/v1", apiKey: "", model: "qwen" } } });
    assert.equal(made.apiKey, ""); // 本机 Ollama 不带 Key
    // 保存成另一家：旧 Key 不跟过去
    await call("/api/settings", { method: "POST", body: { llm: { provider: "openai", preset: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", apiKey: "", model: "qwen" } } });
    assert.equal(app.cfg.llm.apiKey, "");
    assert.equal((await call("/api/status")).data.llm.hasKey, false);
    const r = await call("/api/settings", { method: "POST", body: { llm: { provider: "openai", preset: "custom", baseUrl: "https://x.example/v1", model: "" } } });
    assert.equal(r.status, 400);
    assert.match(r.data.error.message, /模型名/);
  });
});

test("整合：新导入的角色 AI 整合没完成时，不换掉正在用的角色；点「先用着」才切换", async () => {
  await withApp(async ({ call, app }) => {
    await call("/api/settings", { method: "POST", body: { llm: { provider: "mock", preset: "mock" } } });
    const st = (await call("/api/status")).data;
    const presetId = st.clones.find((c) => c.preset).id;
    await call("/api/clone/activate", { method: "POST", body: { id: presetId } });
    // 模型一直给不出能用的东西
    const junk = { provider: "mock", model: "junk", chat: async () => ({ text: "（网络开小差了）", usage: {} }) };
    app.llm = junk;
    app._utility = () => junk;
    const up = await call("/api/import/upload?name=s.txt", { method: "POST", raw: fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.txt")) });
    const { data: job } = await call("/api/import/start", { method: "POST", body: { uploadIds: [up.data.id], target: "小雨", me: "阿伦", depth: "quick" } });
    const done = await waitJob(call, job.id);
    assert.equal(done.status, "done");
    assert.equal(done.result.incomplete, true);
    assert.equal(done.result.switched, false);
    assert.equal((await call("/api/status")).data.clone.kind, "preset"); // 正在用的没换
    assert.equal((await call("/api/clone/activate", { method: "POST", body: { id: done.result.id } })).data.clone.name, "小雨");
  });
});

test("本地接口：请求内容不对回 400，正常的拒绝回 4xx，都不出现英文技术报错", async () => {
  await withApp(async ({ call }) => {
    for (const p of ["/api/try", "/api/llm/test", "/api/import/paste", "/api/memory", "/api/pause", "/api/wechat/verify", "/v1/chat/completions", "/api/clone"]) {
      for (const body of [null, [], "x", 5]) {
        const r = await call(p, { method: "POST", body });
        assert.equal(r.status, 400, `${p} ${JSON.stringify(body)} → ${r.status} ${r.data?.error?.message}`);
        assert.doesNotMatch(r.data.error.message, /Cannot read|is not a function|undefined/);
      }
    }
    let r = await call("/api/import/estimate", { method: "POST", body: { uploadIds: "abc" } });
    assert.equal(r.status, 400);
    r = await call("/api/clone/activate", { method: "POST", body: { id: "c-nope" } });
    assert.ok(r.status >= 400 && r.status < 500, String(r.status));
    r = await call("/api/wechat/verify", { method: "POST", body: { code: "123" } });
    assert.ok(r.status >= 400 && r.status < 500, String(r.status));
  });
});

test("配置里的角色不对（id 不合法、角色已删掉）：照常打开，当作还没选角色，也不留空文件夹；保存时直接拒绝", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-badclone-"));
  for (const bad of ["../../x", "c-gone1234", "preset:nobody"]) {
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ activeClone: bad, llm: { provider: "mock", preset: "mock" } }));
    const app = new App({ home });
    assert.equal(app.engine, null, bad);
    assert.equal(app.status().clone, null, bad);
    assert.ok(!fs.existsSync(path.join(home, "clones")) || fs.readdirSync(path.join(home, "clones")).length === 0, `${bad} 留下了空文件夹`);
    assert.ok(!fs.existsSync(path.join(home, "presets", "nobody")), `${bad} 留下了空文件夹`);
    await app.stop();
  }
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ llm: { provider: "mock", preset: "mock" } }));
  const app = new App({ home });
  for (const bad of ["../../x", "c-gone1234", "preset:nobody", 5]) assert.throws(() => app.saveSettings({ activeClone: bad }), /角色不存在/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")).activeClone, undefined);
  app.saveSettings({ activeClone: "" }); // 清空是可以的
  await app.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("离线体验默认几乎秒回（新用户马上看到效果）；用户自己改过回复速度就照用户的", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-demo-"));
  const app = new App({ home, demo: true });
  assert.equal(app.cfg.humanize.realism, "fast");
  app.saveSettings({ humanize: { realism: "data" } });
  assert.equal(app.cfg.humanize.realism, "data");
  await app.stop();
  // 正式数据不受影响：还是跟 TA 一样
  const real = new App({ home });
  assert.equal(real.cfg.humanize.realism, "data");
  await real.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("离线体验：设置台里一键切到演示（假模型 + 虚构样例），正式数据不动；可以切回来", async () => {
  await withApp(async ({ call, app, home }) => {
    assert.equal((await call("/api/status")).data.demo, false);
    const on = await call("/api/demo", { method: "POST", body: { on: true } });
    assert.equal(on.status, 200);
    assert.equal(on.data.demo, true);
    assert.equal(on.data.llm.provider, "mock");
    assert.equal(on.data.clone.name, "小雨"); // 自带样例已经建好角色
    assert.ok(app.engine);
    assert.ok(fs.existsSync(path.join(home, "demo")));
    // 正式目录里没写进假模型
    const real = path.join(home, "config.json");
    assert.ok(!fs.existsSync(real) || !JSON.parse(fs.readFileSync(real, "utf8")).llm);
    const off = await call("/api/demo", { method: "POST", body: { on: false } });
    assert.equal(off.data.demo, false);
    assert.equal(off.data.llm.ready, false);
    assert.equal(off.data.clone, null);
  });
});

test("切换角色：等旧引擎停完再关旧数据库", async () => {
  await withApp(async ({ call, app }) => {
    await call("/api/settings", { method: "POST", body: { llm: { provider: "mock", preset: "mock" } } });
    const presetId = (await call("/api/status")).data.clones.find((c) => c.preset).id;
    await call("/api/clone/activate", { method: "POST", body: { id: presetId } });
    const old = app.engine;
    const oldStore = app.store;
    let release;
    const order = [];
    old.stop = () => new Promise((r) => (release = r)).then(() => order.push("stopped"));
    const close = oldStore.close.bind(oldStore);
    oldStore.close = () => (order.push("closed"), close());
    app.buildEngine();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, []); // 旧引擎还没停：数据库还开着
    release();
    await waitFor(() => order.length === 2);
    assert.deepEqual(order, ["stopped", "closed"]);
  });
});

test("设置台：网页里扫码连微信（二维码 → 已扫码 → 在线），微信消息由 TA 回复", async () => {
  const mock = await startMockIlink();
  const fetchImpl = (url, init) => fetch(String(url).replace(/^https:\/\/[^/]+/, mock.origin), init);
  try {
    await withApp(
      async ({ call, app }) => {
        await call("/api/settings", { method: "POST", body: { llm: { provider: "mock", preset: "mock" } } });
        const up = await call("/api/import/upload?name=s.txt", { method: "POST", raw: fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.txt")) });
        const { data: job } = await call("/api/import/start", { method: "POST", body: { uploadIds: [up.data.id], target: "小雨", me: "阿伦", depth: "quick" } });
        await waitJob(call, job.id);
        app.start({ wechat: true });

        const states = [];
        app.on("wechat", (w) => states.push(w.status));
        const r = await call("/api/wechat/login", { method: "POST", body: {} });
        assert.equal(r.status, 200);
        await waitFor(() => app.wechatStatus().status === "online", { timeout: 8000 });
        assert.ok(states.includes("qr"));
        assert.ok(states.includes("scaned"));
        // 假 iLink 服务器推来一条"你好呀"，TA 会回复（发到 sendmessage）
        await waitFor(() => mock.log.some((x) => x.path === "/ilink/bot/sendmessage"), { timeout: 8000 });
        const sent = mock.log.filter((x) => x.path === "/ilink/bot/sendmessage").map((x) => x.body.msg.item_list[0].text_item.text);
        assert.ok(sent.length >= 1 && sent.every((t) => !t.endsWith("。")));
        assert.equal((await call("/api/status")).data.wechat.status, "online");
        // 暂停后不再回复
        await call("/api/pause", { method: "POST", body: { paused: true } });
        assert.equal(app.wechatStatus().paused, true);
      },
      { fetchImpl },
    );
  } finally {
    mock.server.close();
    mock.server.closeAllConnections();
  }
});

test("OpenAI 兼容接口：给 OpenClaw 当模型用（非流式、流式、主动消息暗号）", async () => {
  await withApp(async ({ call, base }) => {
    assert.equal((await call("/v1/chat/completions", { method: "POST", body: { messages: [{ role: "user", content: "hi" }] } })).status, 409); // 还没角色
    await call("/api/settings", { method: "POST", body: { llm: { provider: "mock", preset: "mock" }, activeClone: "preset:xiaonian" } });
    const r = await call("/v1/chat/completions", { method: "POST", body: { model: "niannian", messages: [{ role: "system", content: "OpenClaw 自己的提示词" }, { role: "user", content: [{ type: "text", text: "我叫阿伦" }] }] } });
    assert.equal(r.data.object, "chat.completion");
    assert.match(r.data.choices[0].message.content, /阿伦/);

    const stream = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "晚安" }] }) });
    const text = await stream.text();
    const chunks = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
    assert.equal(chunks.map((c) => c.choices[0]?.delta?.content ?? "").join(""), "晚安呀\n\n做个好梦");
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));

    const p = await call("/v1/chat/completions", { method: "POST", body: { messages: [{ role: "user", content: "[[niannian:proactive]]" }] } });
    assert.equal(p.data.choices[0].message.content, "NO_REPLY");
  });
});

test("HTTP 服务：拒绝跨站、DNS 重绑定和非 JSON 写入；非本机监听必须带 apiKey", async () => {
  await withApp(async ({ call, base }) => {
    assert.equal((await call("/api/settings", { method: "POST", body: {}, headers: { Origin: "https://evil.example" } })).status, 403);
    assert.equal((await fetch(`${base}/api/settings`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" })).status, 403);
    assert.equal((await fetch(`${base}/api/import/paste`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "x" })).status, 403);
    const rebind = await new Promise((resolve, reject) => {
      const u = new URL(base);
      http.get({ host: u.hostname, port: u.port, path: "/api/status", headers: { Host: "evil.example" } }, (res) => resolve(res.statusCode)).on("error", reject);
    });
    assert.equal(rebind, 403);
    assert.match(await (await fetch(base)).text(), /<title>loveo/);
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-app-"));
  const app = new App({ home });
  assert.throws(() => createServer({ app, cfg: { server: { host: "0.0.0.0", port: 0, apiKey: "" } } }), /apiKey/);
  const srv = createServer({ app, cfg: { server: { host: "127.0.0.1", port: 0, apiKey: "s3cret" } } });
  const { port } = await srv.listen();
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { Authorization: "Bearer s3cret" } })).status, 200);
  await srv.close();
  await app.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("剥掉 OpenClaw 的消息信封", () => {
  const wrapped = 'Conversation info (untrusted metadata):\n```json\n{"message_id": "1", "sender": "wx"}\n```\n\nSender (untrusted metadata):\n```json\n{"name": "A"}\n```\n\n今天好累啊';
  assert.equal(stripEnvelope(wrapped), "今天好累啊");
  assert.equal(stripEnvelope("[openclaw-weixin o9cq@im.wechat 2026-11-14 21:03 GMT+8] 在吗"), "在吗");
  assert.equal(stripEnvelope("[图片]\n好看吗"), "[图片]\n好看吗");
  assert.equal(stripEnvelope("普通的一句话"), "普通的一句话");
});

// ---------- 模型接入 ----------
test("Claude 接入：直接调接口（不用 SDK）；稳定块带缓存断点；Opus 5.5 默认带拒答兜底；拒答抛出 refusal", async () => {
  const calls = [];
  const fake = (...responses) => async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const [status, body, headers = {}] = responses.length > 1 ? responses.shift() : responses[0];
    return new Response(JSON.stringify(body), { status, headers });
  };
  const ok = { stop_reason: "end_turn", model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "在的" }], usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 8 } };
  const system = [{ text: "人设", cache: true }, { text: "此刻" }];
  const messages = [{ role: "user", content: "在吗" }];
  const env = {};
  const sleep = async () => {};

  const opus = createAnthropicLlm({ model: "claude-opus-5-5", effort: "low", fallbacks: "auto", apiKey: "sk-ant-test" }, { fetchImpl: fake([200, ok]), env, sleep });
  const res = await opus.chat({ system, messages });
  assert.equal(res.text, "在的");
  assert.equal(res.usage.cacheRead, 8);
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0].headers["x-api-key"], "sk-ant-test");
  assert.equal(calls[0].headers["anthropic-version"], "2026-10-21");
  assert.equal(calls[0].headers["anthropic-beta"], "server-side-fallback-2026-07-01");
  assert.deepEqual(calls[0].body, {
    model: "claude-opus-5-5",
    max_tokens: 16000,
    system: [{ type: "text", text: "人设", cache_control: { type: "ephemeral" } }, { type: "text", text: "此刻" }],
    messages,
    output_config: { effort: "low" },
    fallbacks: "default",
  });
  assert.ok(!("temperature" in calls[0].body) && !("thinking" in calls[0].body));

  // Haiku 不支持兜底：不带参数也不带 beta 头；没填 Key 时用环境变量里的令牌
  const haiku = createAnthropicLlm({ model: "claude-haiku-5-5", fallbacks: "auto" }, { fetchImpl: fake([200, ok]), env: { ANTHROPIC_AUTH_TOKEN: "tok" }, sleep });
  await haiku.chat({ system, messages });
  assert.ok(!("fallbacks" in calls[1].body));
  assert.equal(calls[1].headers["anthropic-beta"], undefined);
  assert.equal(calls[1].headers.Authorization, "Bearer tok");

  const refused = createAnthropicLlm({ model: "claude-opus-5-5", apiKey: "k" }, { fetchImpl: fake([200, { stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] }]), env, sleep });
  await assert.rejects(refused.chat({ system, messages }), (err) => err.code === "refusal");

  // 过载会重试；Key 不对直接报错，不重试
  calls.length = 0;
  const busy = createAnthropicLlm({ model: "claude-opus-5-5", apiKey: "k" }, { fetchImpl: fake([529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }], [200, ok]), env, sleep });
  assert.equal((await busy.chat({ system, messages })).text, "在的");
  assert.equal(calls.length, 2);
  calls.length = 0;
  const bad = createAnthropicLlm({ model: "claude-opus-5-5", apiKey: "k" }, { fetchImpl: fake([401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }]), env, sleep });
  await assert.rejects(bad.chat({ system, messages }), /凭据无效/);
  assert.equal(calls.length, 1);
  // 没有任何凭据：说清楚去哪填
  await assert.rejects(createAnthropicLlm({ model: "claude-opus-5-5" }, { fetchImpl: fake([200, ok]), env: {}, sleep }).chat({ system, messages }), /API Key/);
});

test("OpenAI 兼容接入：请求格式正确，5xx 会重试，4xx 直接报错", async () => {
  const seen = [];
  let fail = 1;
  const fetchImpl = async (url, init) => {
    seen.push({ url, init, body: JSON.parse(init.body) });
    if (fail-- > 0) return new Response("overloaded", { status: 503 });
    return new Response(JSON.stringify({ model: "deepseek-chat", choices: [{ message: { content: "在的" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
  };
  const llm = createOpenAiLlm({ baseUrl: "https://api.example.com/v1/", apiKey: "sk-x", model: "deepseek-chat", temperature: 0.8 }, { fetchImpl });
  const res = await llm.chat({ system: [{ text: "A" }, { text: "B" }], messages: [{ role: "user", content: "在吗" }] });
  assert.equal(res.text, "在的");
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, "https://api.example.com/v1/chat/completions");
  assert.equal(seen[0].init.headers.Authorization, "Bearer sk-x");
  assert.deepEqual(seen[0].body.messages, [{ role: "system", content: "A\n\nB" }, { role: "user", content: "在吗" }]);
  assert.equal(seen[0].body.stream, false);

  const bad = createOpenAiLlm({ baseUrl: "https://api.example.com/v1", model: "m" }, { fetchImpl: async () => new Response("bad key", { status: 401 }) });
  await assert.rejects(bad.chat({ messages: [] }), /401/);
  assert.throws(() => createOpenAiLlm({ model: "m" }), /接口地址/);
});

test("模型接口连不上、没填模型名：提示说人话，不出现 fetch failed、llm.model 这种字眼", async () => {
  const refused = async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" }) });
  };
  // 本机 Ollama 没开
  await assert.rejects(fetchModels({ baseUrl: "http://localhost:11434/v1" }, { fetchImpl: refused }), (err) => {
    assert.match(err.message, /Ollama/);
    assert.doesNotMatch(err.message, /fetch failed/);
    return true;
  });
  // 远程服务商连不上
  await assert.rejects(fetchModels({ baseUrl: "https://api.example.com/v1" }, { fetchImpl: refused }), (err) => {
    assert.match(err.message, /api\.example\.com/);
    assert.doesNotMatch(err.message, /fetch failed|Ollama/);
    return true;
  });
  // 聊天请求连不上
  const llm = createOpenAiLlm({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen" }, { fetchImpl: refused });
  await assert.rejects(llm.chat({ messages: [{ role: "user", content: "在吗" }] }), (err) => {
    assert.match(err.message, /Ollama/);
    assert.doesNotMatch(err.message, /fetch failed/);
    return true;
  });
  assert.throws(() => createOpenAiLlm({ baseUrl: "http://localhost:11434/v1" }), (err) => {
    assert.match(err.message, /模型名/);
    assert.doesNotMatch(err.message, /llm\.model/);
    return true;
  });
});
