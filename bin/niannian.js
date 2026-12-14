#!/usr/bin/env node
// loveo 命令行。最常用的只有一条：`loveo`（旧命令 `niannian` 也能用）（打开设置台，按页面上的 4 步走完就能在微信里聊）。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";
import { App } from "../src/app.js";
import { OWNER_PEER } from "../src/channels/wechat/index.js";
import { isCommand } from "../src/commands.js";
import { PROJECT_ROOT, configPath, loadConfig, readUserConfig, resolveHome } from "../src/config.js";
import { getLang, setLang, tr } from "../src/i18n/index.js";
import { parseFiles } from "../src/importer/index.js";
import { PROVIDERS } from "../src/providers.js";
import { createServer } from "../src/server.js";
import { activityLine } from "../src/util/activity.js";
import { createLogger } from "../src/util/misc.js";
import { qrSvg, qrTerminal } from "../src/util/qr.js";

const HELP_TEXT = `loveo —— 用聊天记录复刻一个人，让 TA 在你的微信里回消息

最简单的用法：
  loveo                     打开设置台（浏览器里 4 步：接模型 → 导入聊天记录 → 试聊 → 扫码连微信）

其它命令：
  loveo import <文件…>      在终端里导入聊天记录并整合（--target TA的名字 --me 你的名字 --relation 关系 --depth full|sample --append）
  loveo chat                在终端里和当前角色聊天（调试用）
  loveo wechat              不开网页，只在终端扫码连微信（--relogin 重新扫码，--logout 断开）
  loveo serve               只开设置台和 OpenAI 兼容接口，不连微信（给 OpenClaw 用）
  loveo memory              查看记忆：list | search <词> | add <内容> | forget <编号> | export [文件]
  loveo doctor              自检

通用选项：
  --demo           离线演示：不需要 API Key，用内置假模型 + 自带的样例聊天记录跑通全流程
  --home <目录>    数据目录（默认 ~/.niannian）
  --port <端口>    设置台端口（默认 8787）
  --no-open        不自动打开浏览器
`;
const help = () => tr(HELP_TEXT);

const ARG_OPTIONS = {
  allowPositionals: true,
  options: {
    demo: { type: "boolean" },
    home: { type: "string" },
    port: { type: "string" },
    "no-open": { type: "boolean" },
    relogin: { type: "boolean" },
    logout: { type: "boolean" },
    target: { type: "string" },
    me: { type: "string" },
    name: { type: "string" },
    relation: { type: "string" },
    notes: { type: "string" },
    depth: { type: "string" },
    append: { type: "boolean" },
    speed: { type: "string" },
    desktop: { type: "string" }, // 由桌面版（mac / win）启动：不开浏览器，把地址告诉外壳
    help: { type: "boolean", short: "h" },
  },
};
let parsedArgs;
try {
  parsedArgs = parseArgs(ARG_OPTIONS);
} catch (err) {
  // 打错参数：说清楚哪个不认识，附上用法，不要甩出一大段报错
  const bad = /'(-{1,2}[\w-]+)/.exec(err.message)?.[1] ?? "";
  console.error(
    err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? tr("不认识的选项：{option}", { option: bad })
    : err.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" ? tr("选项 {option} 后面要跟一个值", { option: bad })
    : tr("参数不对：{message}", { message: err.message }),
  );
  console.error(`\n${help()}`);
  process.exit(2);
}
const { values: flags, positionals } = parsedArgs;
const [command = "start", ...rest] = positionals;
const log = createLogger();

function overrides() {
  const o = {};
  if (flags.port) o.server = { port: Number(flags.port) };
  if (flags.speed !== undefined) o.humanize = { speed: Math.max(0, Number(flags.speed) || 0) };
  return o;
}

function makeApp() {
  const app = new App({ home: flags.home, overrides: overrides(), demo: !!flags.demo, log });
  app.ensureHome();
  return app;
}

function ask(rl, question, fallback = "") {
  return new Promise((resolve) => rl.question(question, (a) => resolve(a.trim() || fallback)));
}

function onExit(fn) {
  let closing = false;
  const handler = async () => {
    if (closing) return;
    closing = true;
    try {
      await fn();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return handler;
}

function openBrowser(url) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {}
}

/** 演示模式第一次启动时，自动用自带的样例聊天记录建一个角色，打开就能试。 */
async function seedDemo(app) {
  if (flags.demo) await app.seedDemo();
}

// ---------------- 默认：设置台 + 微信 ----------------
async function cmdStart({ wechat = true } = {}) {
  const app = makeApp();
  let server = createServer({ app, log: log.child("http") });
  let addr;
  try {
    addr = await server.listen();
  } catch (err) {
    // 端口被占用（比如命令行版也开着）时，桌面版换一个空闲端口
    if (err.code !== "EADDRINUSE" || !flags.desktop) throw err;
    server = createServer({ app, cfg: { ...app.cfg, server: { ...app.cfg.server, port: 0 } }, log: log.child("http") });
    addr = await server.listen();
  }
  const url = `http://${app.cfg.server.host === "::1" ? "[::1]" : app.cfg.server.host}:${addr.port}`;
  app.start({ wechat });
  app.on("activity", (a) => {
    // 桌面版的日志写进文件：不记聊天内容
    const line = activityLine(a, { name: app.engine?.persona.name ?? tr("TA"), content: !flags.desktop });
    if (line) log.info(line);
    if (a.type === "error") log.error(a.message);
  });
  const lines = [
    "",
    flags.demo ? tr("loveo 已启动（离线演示模式）") : tr("loveo 已启动"),
    `  ${tr("设置台：{url}", { url })}`,
    ...(wechat ? [] : [`  ${tr("OpenAI 兼容接口：{url}", { url: `${url}/v1` })}`]),
    "",
    app.engine
      ? app.wx.loggedIn && wechat
        ? tr("当前角色「{name}」，微信已连接。Ctrl+C 退出。", { name: app.engine.persona.name })
        : tr("当前角色「{name}」。Ctrl+C 退出。", { name: app.engine.persona.name })
      : tr("按页面上的步骤完成设置。Ctrl+C 退出。"),
    "",
  ];
  console.log(lines.join("\n"));
  const exit = onExit(async () => {
    await server.close();
    await app.stop();
  });
  if (flags.desktop) {
    // 桌面外壳从标准输出读这一行拿到地址；外壳退出（标准输入关闭）时一起退出
    process.stdout.write(`NIANNIAN_READY ${JSON.stringify({ url, platform: flags.desktop })}\n`);
    // 之后每当微信在线状态或相关设置变化，再告诉外壳一次（菜单栏状态、开机自启、防睡眠都靠它）
    let last = "";
    const pushState = () => {
      const s = JSON.stringify(app.desktopState());
      if (s === last) return;
      last = s;
      process.stdout.write(`NIANNIAN_STATE ${s}\n`);
    };
    app.on("wechat", pushState);
    app.on("status", pushState);
    pushState();
    process.stdin.on("end", exit);
    process.stdin.on("error", exit);
    process.stdin.resume();
  } else if (!flags["no-open"]) openBrowser(url);
}

// ---------------- 导入 ----------------
async function cmdImport() {
  if (!rest.length) throw new Error(tr("用法：loveo import <聊天记录文件…> [--target TA的名字] [--me 你的名字] [--relation 关系]"));
  const app = makeApp();
  if (!app.llmReady) throw new Error(tr("还没有接入大模型。先运行 `loveo` 在设置台第 1 步填好 API（或加 --demo 离线体验）。"));
  for (const f of rest) if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new Error(tr("找不到文件：{file}", { file: f }));
  const files = rest.map((f) => ({ name: path.basename(f), data: fs.readFileSync(f) }));
  const parsed = parseFiles(files, { tz: app.cfg.user.timezone });
  for (const p of parsed) console.log(`✓ ${tr("{name}：{format}，{n} 条", { name: p.name, format: tr(p.format), n: p.messages.length })}`);
  const parts = new Map();
  for (const p of parsed) for (const x of p.participants) parts.set(x.name, (parts.get(x.name) ?? 0) + x.count);
  const list = [...parts.entries()].sort((a, b) => b[1] - a[1]);
  let target = flags.target;
  let me = flags.me;
  if (!target || (!me && list.length > 2)) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log(`\n${tr("聊天里的人：")}`);
    list.forEach(([n, c], i) => console.log(`  ${i + 1}) ${tr("{name}（{n} 条）", { name: n, n: c })}`));
    if (!target) target = list[Number(await ask(rl, tr("要复刻的是第几位？[1] "), "1")) - 1]?.[0];
    if (!me) me = list[Number(await ask(rl, tr("你自己是第几位？[2] "), "2")) - 1]?.[0];
    rl.close();
  }
  const uploadIds = files.map((f) => app.addUpload(f.name, f.data).id);
  const depth = flags.depth || "full";
  const job = app.startImport({ uploadIds, target, me, name: flags.name ?? "", relation: flags.relation ?? "", notes: flags.notes ?? "", depth, appendTo: flags.append ? app.activeId : "" });
  await new Promise((resolve) => {
    app.on("import", (j) => {
      if (j.id !== job.id) return;
      const cur = j.steps.find((s) => s.status === "running");
      if (cur) process.stdout.write(`\r… ${cur.label}${cur.key === "distill" && j.progress ? `（${j.progress.done}/${j.progress.total}）` : ""}        `);
      if (j.status !== "running") {
        process.stdout.write("\r");
        for (const s of j.steps) console.log(`${s.status === "done" ? "✓" : s.status === "failed" ? "✗" : "·"} ${s.label}${s.message ? ` —— ${s.message}` : ""}`);
        if (j.status === "done") {
          console.log(`\n${tr("「{name}」整合完成。", { name: j.result.name })}${(j.result.warnings ?? []).join(" ")}\n${tr("运行 loveo 打开设置台试聊、扫码连微信；或 loveo chat 在终端里先聊。")}`);
        } else console.log(`\n${tr("整合失败：{error}", { error: j.error })}`);
        resolve();
      }
    });
  });
  await app.stop();
}

// ---------------- 终端聊天 ----------------
async function cmdChat() {
  const app = makeApp();
  await seedDemo(app);
  const engine = app.engine;
  if (!engine) throw new Error(app.llmReady ? tr("还没有角色。先运行 `loveo` 导入聊天记录（或 loveo import <文件>）。") : tr("还没有接入大模型。先运行 `loveo` 完成设置。"));
  const name = engine.persona.name;
  const out = process.stdout;
  const rl = readline.createInterface({ input: process.stdin, output: out, prompt: tr("你: ") });
  const clear = () => {
    if (!out.isTTY) return;
    readline.clearLine(out, 0);
    readline.cursorTo(out, 0);
  };
  // TA 按真实节奏回，可能要等几分钟：等久了提示一句，免得以为卡住了
  let waitTimer = null;
  const stopWaiting = () => {
    clearTimeout(waitTimer);
    waitTimer = null;
  };
  const channel = {
    id: "cli",
    async send(_peer, text) {
      stopWaiting();
      clear();
      out.write(text.startsWith("〔loveo〕") ? `\x1b[2m${text}\x1b[0m\n` : `\x1b[36m${name}\x1b[0m: ${text}\n`);
      rl.prompt(true);
    },
    async typing(_peer, on) {
      if (on) stopWaiting();
      if (!out.isTTY) return;
      clear();
      if (on) out.write(`\x1b[2m${tr("{name} 正在输入…", { name })}\x1b[0m`);
      else rl.prompt(true);
    },
  };
  engine.attach(channel);
  engine.on("error", ({ error }) => {
    clear();
    console.error(`\x1b[31m${tr("出错了：{message}", { message: error.message })}\x1b[0m`);
    rl.prompt(true);
  });
  app.start({ wechat: false });
  console.log(`\n${flags.demo ? tr("和「{name}」聊天中（离线演示）。可以用 #不像 / #记住 / #帮助，Ctrl+C 退出。", { name }) : tr("和「{name}」聊天中。可以用 #不像 / #记住 / #帮助，Ctrl+C 退出。", { name })}\n`);
  rl.prompt();
  rl.on("line", async (line) => {
    const text = line.trim();
    if (text) await engine.receive({ channel, peer: OWNER_PEER, text });
    if (text && !isCommand(text) && !waitTimer) {
      waitTimer = setTimeout(() => {
        waitTimer = null;
        clear();
        out.write(`\x1b[2m${tr("（{name}还没回，可能在忙，会像平时一样过一会儿回你。想马上回，在设置里把「回复速度」改成「几乎秒回」。）", { name })}\x1b[0m\n`);
        rl.prompt(true);
      }, 20_000);
      waitTimer.unref?.();
    }
    rl.prompt();
  });
  const exit = onExit(async () => {
    await engine.reflect(OWNER_PEER).catch(() => {});
    await app.stop();
  });
  rl.on("close", exit);
}

// ---------------- 终端扫码连微信 ----------------
async function cmdWechat() {
  const app = makeApp();
  const wx = app.wx;
  if (flags.logout) {
    wx.logout();
    console.log(tr("已断开微信。"));
    return;
  }
  if (!app.engine) throw new Error(tr("还没有可以上线的角色。先运行 `loveo` 完成设置。"));
  if (flags.relogin) wx.logout();
  if (!wx.loggedIn) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      await wx.login({
        onQr: (content) => {
          const svg = path.join(app.home, "wechat", "login-qr.svg");
          fs.mkdirSync(path.dirname(svg), { recursive: true });
          fs.writeFileSync(svg, qrSvg(content));
          console.log(`\n${tr("手机微信打开「微信 ClawBot」→「连接新的 OpenClaw」→「开始扫一扫」，扫描下面的二维码：")}\n\n${qrTerminal(content)}\n\n${tr("扫不出来就用浏览器打开：{path}", { path: svg })}\n`);
        },
        onStatus: (s) => s === "scaned" && console.log(tr("已扫码，请在手机上确认…")),
        askVerifyCode: () => ask(rl, tr("请输入手机微信上显示的验证码: ")),
      });
    } finally {
      rl.close();
    }
  }
  app.start({ wechat: true });
  app.on("activity", (a) => {
    const line = activityLine(a, { name: app.engine?.persona.name ?? tr("TA"), content: true });
    if (line) log.info(line);
  });
  wx.onExpired = () => console.error(`\n${tr("微信登录已失效。请运行：loveo wechat --relogin")}\n`);
  console.log(tr("「{name}」已在微信上线。Ctrl+C 退出。", { name: app.engine.persona.name }));
  onExit(() => app.stop());
}

// ---------------- 记忆 ----------------
async function cmdMemory() {
  const app = makeApp();
  const engine = app.engine;
  if (!engine) throw new Error(tr("还没有角色。"));
  const store = engine.store;
  const [sub = "list", ...args] = rest;
  const arg = args.join(" ").trim();
  if (sub === "list") {
    const profile = store.getProfile(OWNER_PEER);
    if (profile.length) console.log(`${tr("【档案】")}\n${profile.map((p) => `  ${p.key}: ${p.value}`).join("\n")}`);
    const mems = store.listMemories(OWNER_PEER);
    console.log(tr("【记忆 {n} 条】", { n: mems.length }));
    for (const m of mems) console.log(`  #${m.id} [${m.kind} · ${tr("重要度 {n}", { n: Math.round(m.importance) })}] ${m.content}`);
  } else if (sub === "search") {
    for (const h of await engine.memory.recall(OWNER_PEER, arg, { k: 10, touch: false })) console.log(`  #${h.id} (${h.score.toFixed(2)}) ${h.content}`);
  } else if (sub === "add") {
    const r = await engine.memory.add(OWNER_PEER, { content: arg, importance: 8, source: "manual" });
    console.log(r ? tr("已记住（#{id}）", { id: r.id }) : tr("内容不能为空"));
  } else if (sub === "forget") console.log(store.deleteMemory(Number(arg)) ? tr("已删除。") : tr("没有这条记忆。"));
  else if (sub === "export") {
    const file = path.resolve(arg || `niannian-export-${new Date().toISOString().slice(0, 10)}.json`);
    fs.writeFileSync(file, JSON.stringify(store.exportPeer(OWNER_PEER), null, 2), { mode: 0o600 });
    console.log(tr("已导出到 {file}", { file }));
  } else console.log(tr("用法：loveo memory list | search <词> | add <内容> | forget <编号> | export [文件]"));
  await app.stop();
}

// ---------------- 自检 ----------------
async function cmdDoctor() {
  const ok = (b) => (b ? "✓" : "✗");
  const [major, minor] = process.versions.node.split(".").map(Number);
  console.log(`${ok(major > 22 || (major === 22 && minor >= 13))} ${tr("Node {version}（需要 ≥ 22.13）", { version: process.versions.node })}`);
  const home = resolveHome(flags.home);
  console.log(`${ok(!!readUserConfig(home) || flags.demo)} ${tr("配置文件 {path}", { path: configPath(home) })}`);
  const app = makeApp();
  const llm = app.cfg.llm;
  if (!app.llmReady) console.log(`✗ ${tr("模型：{error}", { error: app.llmError || tr("还没设置") })}`);
  else {
    const r = await app.testLlm();
    const label = PROVIDERS.find((p) => p.id === llm.preset)?.label ?? llm.provider;
    console.log(`${ok(r.ok)} ${r.ok ? tr("模型 {label} / {model}（{s} 秒）", { label, model: llm.model, s: (r.ms / 1000).toFixed(1) }) : tr("模型 {label} / {model}：{error}", { label, model: llm.model, error: r.error })}`);
  }
  const c = app.cloneInfo();
  console.log(`${ok(!!c)} ${c ? tr("角色：{name}（{history} 条聊天记录，{memories} 条记忆）", { name: c.name, history: c.counts?.history ?? 0, memories: c.counts?.memories ?? 0 }) : tr("角色：还没有")}`);
  console.log(`${ok(app.wx.loggedIn)} ${app.wx.loggedIn ? tr("微信：已登录") : tr("微信：未连接")}`);
  await app.stop();
}

const commands = {
  start: () => cmdStart({ wechat: true }),
  serve: () => cmdStart({ wechat: false }),
  import: cmdImport,
  chat: cmdChat,
  wechat: cmdWechat,
  memory: cmdMemory,
  doctor: cmdDoctor,
  init: () => cmdStart({ wechat: true }),
  help: async () => console.log(help()),
};

// 命令行输出跟设置台选的界面语言走（config.json 的 ui.lang，或环境变量 NIANNIAN_LANG）
try {
  // 演示模式的数据和设置在 <home>/demo 里（和 App 一样）
  setLang(loadConfig({ home: flags.demo ? path.join(resolveHome(flags.home), "demo") : flags.home }).ui?.lang);
} catch {}

if (flags.help || !commands[command]) {
  console.log(help());
  process.exit(commands[command] || flags.help ? 0 : 1);
}
commands[command]().catch((err) => {
  console.error(`\n✗ ${err.message}`);
  if (process.env.NIANNIAN_DEBUG) console.error(err.stack);
  process.exit(1);
});
