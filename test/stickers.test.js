// 表情包：认图、起名、统计 TA 多常发、每一轮发不发、和模型之间的标记、引擎里发出去、设置台接口、导出导入。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { App } from "../src/app.js";
import { exportClone, importCloneFile } from "../src/backup.js";
import { cloneDir, loadClone, saveClone } from "../src/clone.js";
import { STYLE_VERSION } from "../src/importer/style.js";
import { parseFiles, runImport } from "../src/importer/index.js";
import { createMockLlm } from "../src/llm/mock.js";
import { buildStableSystem } from "../src/prompt.js";
import { createServer } from "../src/server.js";
import { Store } from "../src/store.js";
import {
  DEFAULT_RATE, OFFER_TITLE, cleanName, habitLine, isHardTime, isUpset, nameFromFile, offerPrompt, peerSentSticker, pickChoices,
  placeStickers, rollSticker, settleOwed, sniffImage, stickerHabit, stickerStats, takeStickers, turnRate,
} from "../src/stickers.js";
import { mulberry32 } from "../src/util/misc.js";
import { fakeChannel, makeEngine, persona, testConfig, waitFor } from "./helpers.js";

// ---------- 造几张最小的图（只要文件头对得上） ----------
const chunk = (type, data = Buffer.alloc(0)) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]); // CRC 不校验，填 0
};
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = ({ animated = false } = {}) =>
  Buffer.concat([PNG_SIG, chunk("IHDR", Buffer.alloc(13)), ...(animated ? [chunk("acTL", Buffer.alloc(8))] : []), chunk("IDAT", Buffer.from([1, 2, 3])), chunk("IEND")]);
const jpg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
/** GIF：全局色表 2 色，frames 帧，每帧带一个图形控制扩展块。 */
function gif(frames = 1) {
  const head = Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.from([1, 0, 1, 0, 0x80, 0, 0]), Buffer.alloc(6)]);
  const frame = Buffer.concat([
    Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0]), // 图形控制扩展
    Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]), // 图像描述，没有局部色表
    Buffer.from([2, 2, 0x4c, 0x01, 0]), // LZW 最小码长 + 一个数据块 + 结束
  ]);
  return Buffer.concat([head, ...Array(frames).fill(frame), Buffer.from([0x3b])]);
}
function webp({ animated = false } = {}) {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(22, 4);
  b.write("WEBP", 8, "latin1");
  b.write(animated ? "VP8X" : "VP8 ", 12, "latin1");
  if (animated) b[20] = 0x02;
  return b;
}

test("认图：按文件内容认格式、认动图，不看扩展名；认不出的返回 null", () => {
  assert.deepEqual(sniffImage(png()), { mime: "image/png", animated: false });
  assert.deepEqual(sniffImage(png({ animated: true })), { mime: "image/png", animated: true });
  assert.deepEqual(sniffImage(jpg()), { mime: "image/jpeg", animated: false });
  assert.deepEqual(sniffImage(gif(1)), { mime: "image/gif", animated: false });
  assert.deepEqual(sniffImage(gif(3)), { mime: "image/gif", animated: true });
  assert.deepEqual(sniffImage(webp()), { mime: "image/webp", animated: false });
  assert.deepEqual(sniffImage(webp({ animated: true })), { mime: "image/webp", animated: true });
  assert.equal(sniffImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")), null);
  assert.equal(sniffImage(Buffer.from("GIF89a")), null); // 太短
  assert.equal(sniffImage(Buffer.alloc(0)), null);
});

test("起名：文件名看得出意思就用，手机和聊天软件自动起的名字留空", () => {
  const cases = {
    "抱抱.gif": "抱抱", "哈哈哈哈 (2).gif": "哈哈哈哈", "我/目录/晚安.PNG": "晚安", "good_night.webp": "good night",
    "666.png": "666", "520.jpg": "520", "88.gif": "88",
    "IMG_0231.JPG": "", "mmexport1700000000000.jpg": "", "微信图片_20241001123456.jpg": "", "截屏2024-10-01 12.00.00.png": "",
    "Screenshot 2024-10-01 at 12.00.00.png": "", "3f2a9c1e-77b0-4d1e-9a3c-0e5f2b1c4d6a.gif": "", "image (1).png": "",
  };
  for (const [file, want] of Object.entries(cases)) assert.equal(nameFromFile(file), want, file);
  assert.equal(cleanName("  [抱抱]\n【晚安】 "), "抱抱 晚安");
  assert.equal([...cleanName("字".repeat(50))].length, 30);
});

// ---------- 统计 ----------
const T = (text) => ({ type: "text", text });
const S = { type: "sticker", text: "[表情]" };
const I = { type: "image", text: "[图片]" };
const V = { type: "voice", text: "[语音]" };
/** 一来一回 n 次：对方说一句，TA 回 reply(i)。 */
const convo = (n, reply, peerMsg = () => [T("在干嘛")]) => Array.from({ length: n }, (_, i) => [{ who: "me", msgs: peerMsg(i) }, { who: "ta", msgs: reply(i) }]).flat();

test("统计 TA 多常发：记录里有表情包时按实际比例；单独发、先发、对方刚发表情包时分开算", () => {
  // 100 次开口，每 4 次发一张；其中一半只发表情包；对方先发表情包的那几轮 TA 都回了表情包
  const turns = convo(100, (i) => (i % 4 ? [T("好")] : i % 8 ? [T("哈哈"), S] : [S]), (i) => (i % 4 ? [T("在干嘛")] : [S]));
  const st = stickerStats(turns);
  assert.equal(st.marks, "yes");
  assert.equal(st.n, 100);
  assert.equal(st.hit, 25);
  assert.equal(st.solo, 13);
  assert.deepEqual(st.back, [25, 25]);
  assert.deepEqual(st.plain, [75, 0]);
  const h = stickerHabit(st);
  assert.equal(h.source, "data");
  assert.equal(h.rate, 0.25);
  assert.ok(h.back > 0.7 && h.plain < 0.05, "对方发表情包时 TA 更爱回表情包（样本少时往平均拉一点）");
  assert.equal(habitLine(h, (s, v) => s.replace("{n}", v?.n)), "TA 以前大约每说 4 次话发一次");
});

test("统计 TA 多常发：样本少折中、从不发、看不出来、[图片] 分不清，各有各的说法", () => {
  const t = (s, v) => s.replace("{n}", v?.n);
  // 只开口 10 次、发了 5 次：和默认值折中，不会直接当成一半
  const few = stickerHabit(stickerStats(convo(10, (i) => (i % 2 ? [T("嗯")] : [T("嗯"), S]))));
  assert.equal(few.source, "few");
  assert.ok(few.rate > DEFAULT_RATE && few.rate < 0.5);
  assert.match(habitLine(few, t), /^聊天记录不多/);
  // 有语音占位、就是没有表情包，说了 300 次：TA 不发
  const never = stickerHabit(stickerStats(convo(300, (i) => (i % 10 ? [T("好")] : [V]))));
  assert.equal(never.source, "never");
  assert.equal(never.rate, 0);
  assert.equal(habitLine(never, t), "TA 以前不发表情包");
  assert.equal(turnRate(never, "data"), 0);
  assert.equal(turnRate(never, "more"), DEFAULT_RATE, "TA 从来不发、用户却选了多一点：按默认值");
  // 同样没表情包，只说了 50 次：还不能断定
  assert.equal(stickerHabit(stickerStats(convo(50, (i) => (i % 10 ? [T("好")] : [V])))).source, "few");
  // 一个占位都没有：看不出来，用默认值
  const unknown = stickerHabit(stickerStats(convo(80, () => [T("好")])));
  assert.equal(unknown.source, "unknown");
  assert.equal(unknown.rate, DEFAULT_RATE);
  assert.equal(habitLine(unknown, t), "聊天记录里看不出 TA 多常发，先按大约每回你 10 次发一次");
  // QQ 那种把表情包也写成 [图片] 的：分不清，也当看不出来
  assert.equal(stickerHabit(stickerStats(convo(80, (i) => (i % 3 ? [T("好")] : [I])))).source, "unknown");
  assert.equal(habitLine(unknown, t, { preset: true }), "大约每回你 10 次发一次");
});

test("档位：少一点减半、多一点加量、不发为 0", () => {
  const h = { plain: 0.2, back: 0.6 };
  assert.equal(turnRate(h, "data"), 0.2);
  assert.equal(turnRate(h, "data", { afterSticker: true }), 0.6);
  assert.equal(turnRate(h, "less"), 0.1);
  assert.ok(Math.abs(turnRate(h, "more") - 0.32) < 1e-9);
  assert.equal(turnRate(h, "off"), 0);
  assert.equal(turnRate({ plain: 0.8 }, "more"), 0.9, "最多 0.9");
});

test("长期频率：掷骰子 + 记账，长期平均等于 TA 的比例，又不会死板地隔几轮来一张", () => {
  for (const p of [0.03, 0.1, 0.25, 0.5]) {
    const rng = mulberry32(42);
    let owed = 0, sent = 0;
    const gaps = new Set();
    let last = 0;
    const N = 20000;
    for (let i = 1; i <= N; i++) {
      const hit = rollSticker(p, owed, rng);
      owed = settleOwed(owed, p, hit);
      if (hit) {
        sent++;
        gaps.add(i - last);
        last = i;
      }
    }
    assert.ok(Math.abs(sent / N - p) < 0.01, `p=${p} 实际 ${sent / N}`);
    if (p < 0.5) assert.ok(gaps.size >= 4, `p=${p} 间隔要有变化`);
  }
  assert.equal(rollSticker(0, 4, () => 0), false, "比例为 0 时永远不发");
});

test("这时候不发：对方难过、生病、吵架、危机；只是抱怨两句、笑哭了不算；TA 自己在气头上也不发", () => {
  for (const s of ["我发烧了", "今天好难过", "我们分手了", "头好疼", "不想活了", "I'm so sad today", "my dog died"]) assert.ok(isHardTime(s), s);
  for (const s of ["加班烦死了", "笑哭了哈哈哈", "哭死我 太好笑了", "今天吃了火锅", "this meme killed me"]) assert.ok(!isHardTime(s), s);
  assert.ok(isUpset("生气"));
  assert.ok(isUpset("有点难过"));
  assert.ok(!isUpset("开心"));
  assert.ok(peerSentSticker("[表情]") && peerSentSticker("哈哈\n[动画表情]") && peerSentSticker("[图片]"));
  assert.ok(!peerSentSticker("哈哈") && !peerSentSticker("给你看[图片]这个"));
});

test("挑给模型看的：没写意思的不给，最近发过的先歇着", () => {
  const list = [
    { id: 1, name: "抱抱", last_used_at: 900 },
    { id: 2, name: "晚安", last_used_at: 800 },
    { id: 3, name: "", last_used_at: null },
    { id: 4, name: "哈哈", last_used_at: null },
    { id: 5, name: "好的", last_used_at: null },
    { id: 6, name: "无语", last_used_at: 100 },
  ];
  const ids = pickChoices(list, mulberry32(1)).map((s) => s.id).sort();
  assert.ok(!ids.includes(3), "没写意思的不给");
  assert.ok(!ids.includes(1), "刚发过的先不发");
  assert.ok(ids.includes(4) && ids.includes(5));
  assert.deepEqual(pickChoices([{ id: 1, name: "抱抱", last_used_at: 1 }], mulberry32(1)).map((s) => s.id), [1], "只有一张时照样给");
});

test("和模型的约定：提示里列出编号和意思；从输出里取出标记，按位置放进气泡之间", () => {
  const choices = [{ id: 11, name: "抱抱" }, { id: 12, name: "晚安" }];
  const offer = { choices, max: 1 };
  const prompt = offerPrompt({ choices, place: "after", max: 1, cues: ["我先睡了"] });
  assert.ok(prompt.startsWith(OFFER_TITLE));
  assert.match(prompt, /1\. 抱抱\n2\. 晚安/);
  assert.match(prompt, /「我先睡了」/);
  assert.equal(offerPrompt({ choices: [] }), "");

  let r = takeStickers("好呀\n早点睡\n[表情包:2]", offer);
  assert.equal(r.text, "好呀\n早点睡");
  assert.deepEqual(r.picks.map((p) => [p.sticker.id, p.at]), [[12, 2]]);
  r = takeStickers("[表情包：抱抱] 来抱抱", offer); // 按意思写、写在话前面
  assert.equal(r.text, "来抱抱");
  assert.deepEqual(r.picks.map((p) => [p.sticker.id, p.at]), [[11, 0]]);
  r = takeStickers("[表情包:1]\n[表情包:2]\n[表情包:9]", offer); // 最多一张；编号不存在的不算
  assert.deepEqual(r.picks.map((p) => p.sticker.id), [11]);
  assert.equal(r.text, "");
  assert.equal(r.marks, 3);
  r = takeStickers("晚安【表情包:2】", null); // 没让发：标记照样拿掉
  assert.equal(r.text, "晚安");
  assert.deepEqual(r.picks, []);
  assert.equal(r.marks, 1);

  // 两行话拆成四条气泡：放在第 1 行后面 → 第 2 条后面
  assert.deepEqual(placeStickers([{ sticker: choices[0], at: 1 }], 2, 4).map((p) => p.at), [2]);
  assert.deepEqual(placeStickers([{ sticker: choices[0], at: 0 }], 2, 4).map((p) => p.at), [0]);
  assert.deepEqual(placeStickers([{ sticker: choices[0], at: 2 }], 2, 4).map((p) => p.at), [4]);
});

test("固定提示词：没放表情包时和原来一样；放了才说「写了那个标题才能发」", () => {
  const p = persona();
  const plain = buildStableSystem(p, { stickers: false });
  const withS = buildStableSystem(p, { stickers: true });
  assert.ok(!plain.includes(OFFER_TITLE));
  assert.match(buildStableSystem({ ...p, kind: "clone", style: null, anchors: [] }, { stickers: false }), /发不了图片、语音和表情包/);
  assert.ok(withS.includes(OFFER_TITLE));
  assert.equal(buildStableSystem(p), plain, "默认和没放表情包时一样");
});

// ---------- 引擎 ----------
/** 能发表情包的渠道（像微信那样）。fail：发表情包时出错。 */
function stickerChannel({ fail = false } = {}) {
  const ch = fakeChannel("wechat");
  ch.stickers = [];
  ch.sendSticker = async (peer, s) => {
    if (fail) throw new Error("上传失败");
    ch.stickers.push({ peer, id: s.id, bytes: s.data.length });
  };
  return ch;
}
const scripted = (...replies) => {
  let i = 0;
  return { provider: "script", model: "script", chat: async ({ purpose }) => (purpose === "thought" ? { text: "（心里：嗯。心情：平静）", usage: {} } : { text: replies[Math.min(i++, replies.length - 1)], usage: {} }) };
};
function stickerEngine({ llm, level = "data", fail = false, channel: mk = () => stickerChannel({ fail }) } = {}) {
  const made = makeEngine({ llm, cfg: testConfig({ stickers: { level } }) });
  const { engine, store } = made;
  engine.rng = () => 0.01; // 这一轮一定轮到能发（概率本身在上面单独测）
  const img = gif(2);
  store.addSticker({ sha: crypto.createHash("sha256").update(img).digest("hex"), name: "抱抱", mime: "image/gif", animated: true, data: img, now: 1 });
  const unnamed = png();
  store.addSticker({ sha: crypto.createHash("sha256").update(unnamed).digest("hex"), name: "", mime: "image/png", data: unnamed, now: 2 });
  const channel = engine.attach(mk());
  // 这一轮给了能发的那几张（固定提示词里提到这个标题不算）
  const offered = () => made.llm.calls.filter((c) => c.purpose === "chat").some((c) => JSON.stringify(c.system).includes(`${OFFER_TITLE}你手头有这些`));
  return { ...made, channel, offered };
}
const history = (store) => store.db.prepare("SELECT content, meta FROM messages WHERE role = 'assistant' ORDER BY id").all();

test("引擎：微信里按标记发出表情包，记成 [表情包：意思]；只给有意思的图", async () => {
  const { engine, store, channel, llm, offered } = stickerEngine({ llm: scripted("好呀\n[表情包:1]") });
  await engine.receive({ channel, peer: "u", text: "抱抱我" });
  await waitFor(() => channel.stickers.length === 1 && channel.sent.length === 1);
  assert.ok(offered());
  const chat = llm.calls.find((c) => c.purpose === "chat");
  const sys = JSON.stringify(chat.system);
  assert.match(sys, /1\. 抱抱/);
  assert.ok(!/2\. /.test(sys.split(OFFER_TITLE)[1]), "没写意思的那张不给");
  assert.deepEqual(channel.sent.map((s) => s.text), ["好呀"]);
  assert.equal(channel.stickers[0].id, 1);
  assert.equal(channel.stickers[0].bytes, gif(2).length);
  const rows = history(store);
  assert.deepEqual(rows.map((r) => r.content), ["好呀", "[表情包：抱抱]"]);
  assert.equal(JSON.parse(rows[1].meta).sticker, 1);
  assert.ok(store.getSticker(1).last_used_at > 0);
  await engine.stop();
});

test("引擎：表情包发不出去就跳过，话照常发；只回了一张又没发出去时改成说话", async () => {
  {
    const { engine, store, channel } = stickerEngine({ llm: scripted("好呀\n[表情包:1]"), fail: true });
    await engine.receive({ channel, peer: "u", text: "抱抱我" });
    await waitFor(() => channel.sent.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(history(store).map((r) => r.content), ["好呀"]);
    await engine.stop();
  }
  {
    const { engine, store, channel } = stickerEngine({ llm: scripted("[表情包:1]", "在呢"), fail: true });
    await engine.receive({ channel, peer: "u", text: "抱抱我" });
    await waitFor(() => channel.sent.length === 1);
    assert.deepEqual(channel.sent.map((s) => s.text), ["在呢"]);
    assert.ok(!history(store).some((r) => r.content.startsWith("[表情包")));
    await engine.stop();
  }
});

test("引擎：发不了图的渠道、「不发」档、对方正难受时，都不给发；模型自己写了标记也拿掉", async () => {
  const cases = [
    { name: "没有 sendSticker 的渠道", opts: { channel: () => fakeChannel("cli") }, text: "抱抱我" },
    { name: "不发", opts: { level: "off" }, text: "抱抱我" },
    { name: "对方生病", opts: {}, text: "我发烧了 好难受" },
  ];
  for (const { name, opts, text } of cases) {
    const { engine, store, channel, offered } = stickerEngine({ llm: scripted("好呀\n[表情包:1]"), ...opts });
    await engine.receive({ channel, peer: "u", text });
    await waitFor(() => channel.sent.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(!offered(), name);
    assert.deepEqual(channel.sent.map((s) => s.text), ["好呀"], name);
    assert.equal(channel.stickers?.length ?? 0, 0, name);
    assert.ok(!history(store).some((r) => r.content.includes("表情包")), name);
    await engine.stop();
  }
});

test("引擎：试聊（replyOnce）把表情包放在 plan.items 里，bubbles 只有文字", async () => {
  const { engine } = stickerEngine({ llm: scripted("[表情包:1]\n来了") });
  const r = await engine.replyOnce("owner", "抱抱", { channelId: "console", stickers: true });
  assert.deepEqual(r.bubbles, ["来了"]);
  assert.deepEqual(r.plan.items.map((i) => i.text), ["[表情包：抱抱]", "来了"]);
  assert.deepEqual(r.plan.items[0].sticker, { id: 1, name: "抱抱", mime: "image/gif", animated: true });
  // 调用方显示不了图：不给发
  const r2 = await engine.replyOnce("owner", "再抱抱", { channelId: "api" });
  assert.ok(r2.plan.items.every((i) => !i.sticker));
  await engine.stop();
});

// ---------- 设置台接口、导出导入、旧角色补算 ----------
async function withDemoApp(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loveo-stk-"));
  const app = new App({ home, overrides: { server: { host: "127.0.0.1", port: 0, apiKey: "" }, humanize: { speed: 0, debounceMs: 10 }, user: { timezone: "Asia/Shanghai" } } });
  const srv = createServer({ app });
  const { port } = await srv.listen();
  const base = `http://127.0.0.1:${port}`;
  const call = async (p, { method = "GET", body, raw } = {}) => {
    const headers = raw !== undefined ? { "Content-Type": "application/octet-stream" } : body !== undefined ? { "Content-Type": "application/json" } : {};
    const res = await fetch(base + p, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const type = res.headers.get("content-type") ?? "";
    return { status: res.status, headers: res.headers, data: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  try {
    assert.equal((await call("/api/demo", { method: "POST", body: { on: true } })).status, 200);
    await fn({ app, call, home });
  } finally {
    await srv.close();
    await app.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}
const upload = (call, name, data) => call(`/api/sticker/upload?name=${encodeURIComponent(name)}`, { method: "POST", raw: data });

test("设置台：上传（重复的只算一张、不是图的不收）→ 改意思 → 取图 → 删除；档位能存", async () => {
  await withDemoApp(async ({ call, app }) => {
    let r = await call("/api/stickers");
    assert.deepEqual(r.data.items, []);
    assert.match(r.data.habit, /大约每回你 10 次发一次/);

    r = await upload(call, "抱抱.gif", gif(1));
    assert.deepEqual(r.data, { id: 1, name: "抱抱", animated: false });
    r = await upload(call, "IMG_0231.png", png());
    assert.deepEqual(r.data, { id: 2, name: "", animated: false });
    r = await upload(call, "再来一张.gif", gif(1));
    assert.equal(r.data.existed, true);
    assert.equal(r.data.id, 1);
    r = await upload(call, "假图.gif", Buffer.from("<html><script>alert(1)</script></html>"));
    assert.ok(r.status >= 400 && r.status < 500);
    assert.match(r.data.error.message, /只能放 PNG、JPG、GIF、WebP/);
    // 目前只支持静图：三种动图都不收
    for (const [name, data] of [["动.gif", gif(2)], ["动.png", png({ animated: true })], ["动.webp", webp({ animated: true })]]) {
      r = await upload(call, name, data);
      assert.ok(r.status >= 400 && r.status < 500, name);
      assert.match(r.data.error.message, /只支持静图/);
    }

    r = await call("/api/sticker", { method: "POST", body: { id: 2, name: "  [晚安]\n" } });
    assert.deepEqual(r.data, { id: 2, name: "晚安", animated: false });
    assert.ok((await call("/api/sticker", { method: "POST", body: { id: 99, name: "x" } })).status >= 400);

    r = await call("/api/sticker/1");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/gif");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.match(r.headers.get("content-security-policy"), /sandbox/);
    assert.deepEqual(r.data, gif(1));
    assert.equal((await call("/api/sticker/99")).status, 404);

    assert.equal((await call("/api/sticker/2", { method: "DELETE", body: {} })).status, 200);
    assert.deepEqual((await call("/api/stickers")).data.items.map((s) => s.id), [1]);
    assert.ok((await call("/api/sticker/2", { method: "DELETE", body: {} })).status >= 400);

    assert.equal((await call("/api/status")).data.settings.stickers.level, "data");
    r = await call("/api/settings", { method: "POST", body: { stickers: { level: "less" } } });
    assert.equal(r.data.settings.stickers.level, "less");
    assert.equal(app.cfg.stickers.level, "less");
    assert.ok((await call("/api/settings", { method: "POST", body: { stickers: { level: "lots" } } })).status >= 400);

    // 试聊：能显示图，接口带上表情包
    r = await call("/api/try", { method: "POST", body: { text: "在吗" } });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.data.plan.items));
  });
});

test("设置台：单张超过 5 MB 不收", async () => {
  await withDemoApp(async ({ call }) => {
    const big = Buffer.concat([gif(1), Buffer.alloc(5 * 1024 * 1024)]);
    const r = await upload(call, "大图.gif", big).catch((err) => ({ status: 0, err }));
    assert.notEqual(r.status, 200); // 超限时服务端直接断开，页面上会先拦一道
    assert.deepEqual((await call("/api/stickers")).data.items, []);
  });
});

test("导出再导入：表情包跟着角色走", async () => {
  await withDemoApp(async ({ call, app }) => {
    await upload(call, "抱抱.gif", gif(1));
    const id = app.status().clone.id;
    const file = path.join(app.home, "out.loveo");
    exportClone(app.home, id, file);
    const copy = importCloneFile(app.home, file);
    const store = new Store(path.join(cloneDir(app.home, copy.id), "data.db"));
    try {
      assert.deepEqual(store.listStickers().map((s) => [s.name, s.animated]), [["抱抱", false]]);
      assert.deepEqual(Buffer.from(store.stickerData(store.listStickers()[0].id)), gif(1));
    } finally {
      store.close();
    }
  });
});

test("导入聊天记录时统计表情包；旧版角色（统计口径旧）打开时用已导入的记录补算", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loveo-stk-old-"));
  try {
    const lines = [];
    for (let i = 0; i < 60; i++) {
      const d = `2025-03-${String((i % 28) + 1).padStart(2, "0")}`;
      const hh = String(10 + (i % 12)).padStart(2, "0");
      const mm = String(i).padStart(2, "0");
      lines.push(`${d} ${hh}:${mm}:00 阿伦`, "在干嘛", `${d} ${hh}:${mm}:30 小雨`, i % 3 ? "刚下班" : "[动画表情]");
    }
    const parsed = parseFiles([{ name: "记录.txt", data: Buffer.from(lines.join("\n")) }], { tz: "Asia/Shanghai" });
    const clone = await runImport({ home, parsed, target: "小雨", me: "阿伦", llm: createMockLlm(), tz: "Asia/Shanghai" });
    const st = loadClone(home, clone.id).style;
    assert.equal(st.v, STYLE_VERSION);
    assert.equal(st.stickers.marks, "yes");
    assert.equal(st.stickers.hit, 20);
    // 假装是旧版：没有表情包统计
    const { stickers, ...old } = st;
    saveClone(home, { ...loadClone(home, clone.id), style: { ...old, v: STYLE_VERSION - 1 } });
    const app = new App({ home, overrides: { llm: { provider: "mock", preset: "mock" }, server: { host: "127.0.0.1", port: 0 }, humanize: { speed: 0 }, user: { timezone: "Asia/Shanghai" } } });
    try {
      app.saveSettings({ activeClone: clone.id });
      const fixed = loadClone(home, clone.id).style;
      assert.equal(fixed.v, STYLE_VERSION);
      assert.equal(fixed.stickers.hit, 20);
      assert.match(app.stickersInfo().habit, /TA 以前大约每说 3 次话发一次/);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
