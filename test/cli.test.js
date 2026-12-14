import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PROJECT_ROOT } from "../src/config.js";

const BIN = path.join(PROJECT_ROOT, "bin", "niannian.js");
const run = (args, home) => spawnSync(process.execPath, [BIN, "--home", home, ...args], { encoding: "utf8" });

test("命令行：打错选项、选项缺值、导入不存在的文件，都给一句看得懂的话，不甩出报错堆栈", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-cli-"));
  try {
    let r = run(["--bogus", "doctor"], home);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /不认识的选项：--bogus/);
    assert.doesNotMatch(r.stderr, /\n\s+at |ERR_PARSE_ARGS/);
    r = run(["--port"], home);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /选项 --port 后面要跟一个值/);
    r = run(["--demo", "import", path.join(home, "没有这个文件.txt"), "--target", "小雨", "--me", "阿伦"], home);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /找不到文件：/);
    assert.doesNotMatch(r.stdout + r.stderr, /ENOENT/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("桌面版日志不记聊天内容；终端里自己看时才带内容", async () => {
  const { activityLine } = await import("../src/util/activity.js");
  const secret = "下周三去上海出差";
  for (const a of [{ type: "inbound", text: secret }, { type: "bubble", text: secret }]) {
    const quiet = activityLine(a, { name: "小雨", content: false });
    assert.ok(quiet && !quiet.includes(secret), quiet);
    assert.ok(activityLine(a, { name: "小雨", content: true }).includes(secret));
  }
  assert.equal(activityLine({ type: "thought", text: secret }), null);
  // 桌面版启动路径确实按「不带内容」写
  const src = fs.readFileSync(BIN, "utf8");
  assert.match(src, /content: !flags\.desktop/);
});

test("桌面版：外壳断开输入后，后台服务自己收尾、正常退出（Windows 退出时靠这个，不用强杀）", async () => {
  const { spawn } = await import("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "niannian-desk-"));
  try {
    const p = spawn(process.execPath, [BIN, "--home", home, "--desktop", "win", "--port", "0", "--demo"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`没等到启动：${out}`)), 20_000);
      p.stdout.on("data", (d) => {
        out += d;
        if (out.includes("NIANNIAN_READY ")) {
          clearTimeout(t);
          resolve();
        }
      });
    });
    const started = Date.now();
    p.stdin.end();
    const code = await new Promise((resolve) => p.on("exit", resolve));
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 3000, "收尾太慢，Windows 外壳 3 秒后会强杀");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
