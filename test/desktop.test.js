import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PROJECT_ROOT } from "../src/config.js";

process.env.NIANNIAN_LANG = "zh-CN"; // 断言按简体中文写

test("桌面模式：服务启动后把地址和在线状态告诉外壳；开关一变再告诉一次；外壳退出时服务跟着退出", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-desktop-"));
  const child = spawn(process.execPath, [path.join(PROJECT_ROOT, "bin", "niannian.js"), "--demo", "--home", home, "--port", "0", "--desktop", "mac"], { stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  child.stdout.on("data", (d) => (buf += d));
  const waitFor = (re, what) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const check = () => {
        const m = re.exec(buf);
        if (m) return resolve(m);
        if (Date.now() - started > 10_000) return reject(new Error(`没有等到 ${what}`));
        setTimeout(check, 20);
      };
      check();
    });
  const states = () => [...buf.matchAll(/NIANNIAN_STATE (\{.*\})\n/g)].map((m) => JSON.parse(m[1]));
  try {
    const url = JSON.parse((await waitFor(/NIANNIAN_READY (\{.*\})\n/, "NIANNIAN_READY"))[1]).url;
    await waitFor(/NIANNIAN_STATE /, "NIANNIAN_STATE");
    const { lang, text, ...first } = states()[0];
    assert.deepEqual(first, { name: "", online: false, paused: false, loggedIn: false, expired: false, autoStart: true, keepAwake: true, clear: true });
    // 外壳菜单和通知的文字跟着设置台的语言走
    assert.equal(lang, "zh-CN");
    assert.equal(text.quit, "退出 loveo");
    await fetch(`${url}/api/settings`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ desktop: { keepAwake: false } }) });
    await waitFor(/"keepAwake":false/, "keepAwake 变化");
    assert.equal(states().at(-1).keepAwake, false);
    // 窗口背景：默认透明；改成磨砂后外壳马上知道，页面一打开就是对的；不认识的值当透明
    const bg = (background) => fetch(`${url}/api/settings`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ desktop: { background } }) }).then((r) => r.json());
    assert.match(await (await fetch(`${url}/?desktop=mac`)).text(), /LOVEO_BG = "clear"/);
    assert.equal((await bg("frosted")).settings.desktop.background, "frosted");
    await waitFor(/"clear":false/, "背景变化");
    assert.equal(states().at(-1).keepAwake, false);
    assert.match(await (await fetch(`${url}/?desktop=mac`)).text(), /LOVEO_BG = "frosted"/);
    assert.equal((await bg("<b>")).settings.desktop.background, "clear");
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await (await fetch(`${url}/health`)).json()).ok, true);
    const page = await (await fetch(`${url}/?desktop=mac`)).text();
    assert.match(page, /html\.desktop body \{ background: transparent; \}/);
    const exited = new Promise((resolve) => child.on("exit", resolve));
    child.stdin.end();
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 5000))]);
    assert.notEqual(code, "timeout");
  } finally {
    child.kill();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("桌面外壳：用到的文字服务都给了；外壳里写的默认值（简体中文）和服务给的一样", async () => {
  const { desktopText } = await import("../src/app.js");
  const { setLang } = await import("../src/i18n/index.js");
  setLang("zh-CN");
  try {
    const en = desktopText();
    const mac = fs.readFileSync(path.join(PROJECT_ROOT, "desktop/macos/main.swift"), "utf8");
    const win = fs.readFileSync(path.join(PROJECT_ROOT, "desktop/windows/Program.cs"), "utf8");
    const used = [...mac.matchAll(/\bt\("(\w+)"\)/g), ...win.matchAll(/UiText\.Get\("(\w+)"\)/g)].map((m) => m[1]);
    assert.ok(used.length > 20, "外壳里认出了用到的文字");
    for (const k of used) assert.ok(k in en, `外壳用到的「${k}」服务没给`);
    // 外壳里除了默认值表，没有别处写死的中文（注释除外）
    for (const [file, src] of [["main.swift", mac], ["Program.cs", win]]) {
      const code = src.split("\n").filter((l) => !/^\s*\/\//.test(l) && !/^\s*("\w+": |\["\w+"\] = )/.test(l)).join("\n");
      const strings = [...code.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)].map((m) => m[1]);
      assert.deepEqual(strings.filter((s) => /[㐀-鿿]/.test(s)), [], `${file} 里还有写死的中文`);
    }
    // 第一次启动、服务还没起来时外壳用自己的默认值（简体中文），要和服务给的一致
    for (const [k, v] of Object.entries(en)) {
      if (typeof v !== "string") continue;
      const lit = JSON.stringify(v);
      if (mac.includes(`"${k}": `)) assert.ok(mac.includes(`"${k}": ${lit}`), `main.swift 的默认「${k}」和服务不一致`);
      if (win.includes(`["${k}"] = `)) assert.ok(win.includes(`["${k}"] = ${lit}`), `Program.cs 的默认「${k}」和服务不一致`);
    }
    assert.ok(mac.includes(`"pages": [${en.pages.map((p) => JSON.stringify(p)).join(", ")}]`), "main.swift 的默认页面名和服务一致");
  } finally {
    setLang("zh-CN");
  }
});
