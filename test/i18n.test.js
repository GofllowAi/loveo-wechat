// 多语言：每种语言都翻全、占位符不丢；默认简体中文；设置里换语言马上生效；微信指令中英文都认。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { collectKeys, placeholders } from "../scripts/i18n-keys.mjs";
import { App } from "../src/app.js";
import { PROJECT_ROOT } from "../src/config.js";
import { DEFAULT_LANG, LANGS, dictFor, getLang, normLang, rawDict, setLang, translate, tr } from "../src/i18n/index.js";
import { createServer } from "../src/server.js";
import { makeEngine, waitFor } from "./helpers.js";

const KEYS = collectKeys();
// 量词在有的语言里不需要，译成空串是有意的
const MAY_BE_EMPTY = new Set(["件", "段"]);

test("每种语言都翻全了，占位符一个不少、一个不多", () => {
  assert.ok(KEYS.length > 700, "词条收集正常");
  for (const { code } of LANGS) {
    if (code === "zh-CN") continue; // 原文
    const file = path.join(PROJECT_ROOT, "src/i18n/locales", `${code}.json`);
    assert.ok(fs.existsSync(file), `${code}.json 存在`);
    const dict = rawDict(code);
    const missing = KEYS.filter((k) => !(k in dict));
    assert.deepEqual(missing, [], `${code} 缺词条`);
    for (const k of KEYS) {
      assert.deepEqual(placeholders(dict[k]), placeholders(k), `${code}：「${k}」的占位符`);
      if (!MAY_BE_EMPTY.has(k)) assert.ok(String(dict[k]).trim() || /^\s*$/.test(k), `${code}：「${k}」不能是空的`);
    }
  }
});

test("语言标签：没设置用简体中文，认得出的归到支持的语言，认不出的外语用英文", () => {
  assert.equal(DEFAULT_LANG, "zh-CN");
  assert.equal(normLang(""), "zh-CN");
  assert.equal(normLang(undefined), "zh-CN");
  assert.equal(LANGS[0].code, "zh-CN", "菜单里简体中文排第一");
  assert.equal(normLang("zh"), "zh-CN");
  assert.equal(normLang("zh_CN"), "zh-CN");
  assert.equal(normLang("zh-Hant"), "zh-TW");
  assert.equal(normLang("zh-HK"), "zh-TW");
  assert.equal(normLang("ja-JP"), "ja");
  assert.equal(normLang("pt-BR"), "pt");
  assert.equal(normLang("KO"), "ko");
  assert.equal(normLang("klingon"), "en");
});

test("翻译：缺的退回英文，再退回原文；占位符换成值", () => {
  assert.equal(translate("zh-CN", "{n} 分钟", { n: 5 }), "5 分钟");
  assert.equal(translate("en", "{n} 分钟", { n: 5 }), "5 min");
  assert.equal(translate("ja", "保存"), "保存");
  assert.equal(translate("ko", "保存"), "저장");
  assert.equal(translate("zh-TW", "设置"), "設定");
  assert.equal(translate("fr", "这句话不在词典里"), "这句话不在词典里");
  assert.equal(translate("en", "Claude 接口错误 {0}：{message}", [429]).startsWith("Claude API error 429"), true);
  // 页面拿到的词典：别的语言缺的用英文补
  assert.equal(dictFor("de")["保存"], "Speichern");
  assert.deepEqual(dictFor("zh-CN"), {});
  const before = getLang();
  setLang("es");
  assert.equal(tr("保存"), "Guardar");
  setLang(before);
});

test("设置台默认简体中文；换成日文后页面、接口和桌面菜单都跟着变", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loveo-i18n-"));
  // 测试辅助把环境里的语言设成了简体中文，这里清掉，看真正的默认值
  const saved = process.env.NIANNIAN_LANG;
  delete process.env.NIANNIAN_LANG;
  const app = new App({ home, overrides: { server: { host: "127.0.0.1", port: 0, apiKey: "" }, user: { timezone: "Asia/Shanghai" } } });
  const srv = createServer({ app });
  const { port } = await srv.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const page = await (await fetch(base + "/")).text();
    assert.match(page, /<html lang="zh-CN"/);
    assert.match(page, /window\.LOVEO_I18N = /);
    const injected = JSON.parse(/window\.LOVEO_I18N = (.*?);<\/script>/.exec(page)[1].replace(/\\u003c/g, "<"));
    assert.equal(injected.lang, "zh-CN");
    assert.deepEqual(injected.dict, {}, "简体中文就是原文，不用词典");
    assert.equal(injected.langs.length, LANGS.length);
    const status = await (await fetch(base + "/api/status")).json();
    assert.equal(status.lang, "zh-CN");
    assert.equal(app.desktopState().text.quit, "退出 loveo");
    // 中文界面拿到中文样例（小雨和阿伦）
    const zhSample = await (await fetch(base + "/api/import/sample", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json();
    assert.match(zhSample.name, /小雨/);

    const res = await fetch(base + "/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ui: { lang: "ja-JP" } }) });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")).ui.lang, "ja", "存进配置文件");
    assert.equal((await (await fetch(base + "/api/status")).json()).lang, "ja");
    assert.match(await (await fetch(base + "/")).text(), /<html lang="ja"/);
    assert.equal(app.desktopState().text.quit, "loveo を終了");
    // 非中文界面拿到英文样例（Yu 和 Alan），中文界面拿到中文样例（小雨和阿伦）
    const sample = await (await fetch(base + "/api/import/sample", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json();
    assert.match(sample.name, /Yu and Alan/);
  } finally {
    await srv.close();
    await app.stop();
    fs.rmSync(home, { recursive: true, force: true });
    if (saved === undefined) delete process.env.NIANNIAN_LANG;
    else process.env.NIANNIAN_LANG = saved;
    setLang("zh-CN");
  }
});

test("微信指令：英文界面下 #help / #remember 用英文回复，中文指令也照样认", async () => {
  setLang("en");
  try {
    const { engine, channel } = makeEngine();
    await engine.receive({ channel, peer: "owner", text: "#help" });
    await waitFor(() => channel.sent.length >= 1);
    assert.match(channel.sent.at(-1).text, /#wrong/);
    assert.match(channel.sent.at(-1).text, /Commands you can use/);
    await engine.receive({ channel, peer: "owner", text: "#remember she is allergic to mango" });
    await waitFor(() => channel.sent.length >= 2);
    assert.match(channel.sent.at(-1).text, /Remembered|Already remembered/);
    await engine.receive({ channel, peer: "owner", text: "#记住 她对芒果过敏" });
    await waitFor(() => channel.sent.length >= 3);
    assert.match(channel.sent.at(-1).text, /remembered/i);
    await engine.stop();
  } finally {
    setLang("zh-CN");
  }
});

test("命令行输出跟设置里选的界面语言走", async () => {
  const { execFileSync } = await import("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nn-cli-"));
  const bin = path.join(PROJECT_ROOT, "bin", "niannian.js");
  const run = (args) => execFileSync(process.execPath, [bin, ...args, "--home", home], { env: { ...process.env, NIANNIAN_LANG: "" }, encoding: "utf8" });
  try {
    assert.match(run(["--help"]), /用聊天记录复刻一个人/, "没选语言时默认中文");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ ui: { lang: "en" } }));
    const help = run(["--help"]);
    assert.match(help, /recreate someone from your chat history/);
    assert.doesNotMatch(help, /[一-鿿]/, "英文帮助里不该有中文");
    const doctor = run(["doctor"]);
    assert.match(doctor, /Config file/);
    assert.match(doctor, /Model: not set yet/);
    assert.match(doctor, /WeChat: not connected/);
    // 演示模式的设置在 <home>/demo 里，语言也从那里读
    fs.mkdirSync(path.join(home, "demo"));
    fs.writeFileSync(path.join(home, "demo", "config.json"), JSON.stringify({ ui: { lang: "ja" } }));
    assert.match(run(["doctor", "--demo"]), /WeChat：未接続/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("整合进度：步骤名和说话习惯的总结跟界面语言走", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nn-steps-"));
  try {
    const app = new App({ home, demo: true });
    app.saveSettings({ ui: { lang: "en" } });
    const up = app.addUpload("sample.txt", fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.en.txt")));
    const job = app.startImport({ uploadIds: [up.id], target: "Yu", me: "Alan", relation: "girlfriend", depth: "full" });
    await waitFor(() => app.jobSnapshot(job.id).status !== "running", { timeout: 15000 });
    const snap = app.jobSnapshot(job.id);
    assert.equal(snap.steps[0].label, "Reading the chat history");
    for (const s of snap.steps) assert.doesNotMatch(`${s.label} ${s.message}`, /[一-鿿]/, s.key);
    await app.stop();
  } finally {
    setLang("zh-CN");
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("界面换成英文，交给模型的说话习惯还是中文原文（提示词是中文写的）", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nn-guide-"));
  try {
    const app = new App({ home, demo: true });
    app.saveSettings({ ui: { lang: "en" } });
    const calls = [];
    const real = app.llm.chat.bind(app.llm);
    app.llm.chat = (req) => (calls.push(req), real(req));
    const up = app.addUpload("sample.txt", fs.readFileSync(path.join(PROJECT_ROOT, "examples", "sample-chat.en.txt")));
    const job = app.startImport({ uploadIds: [up.id], target: "Yu", me: "Alan", relation: "girlfriend", depth: "full" });
    await waitFor(() => app.jobSnapshot(job.id).status !== "running", { timeout: 15000 });
    const distill = calls.filter((c) => String(c.purpose).startsWith("distill")).map((c) => JSON.stringify(c.messages)).join("\n");
    assert.match(distill, /每条消息一般/);
    assert.doesNotMatch(distill, /Messages are usually about/);
    await app.stop();
  } finally {
    setLang("zh-CN");
    fs.rmSync(home, { recursive: true, force: true });
  }
});
