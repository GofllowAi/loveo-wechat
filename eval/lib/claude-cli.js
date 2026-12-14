// 测评用的模型接入：调用本机已登录的 Claude 命令行（claude -p），不需要 API Key。
// 只给测评脚本用，产品本身不走这里。接口和 src/llm 一样：chat({ system, messages }) → { text, usage, model }。
//
// 注意：命令行一次只收一段话，所以多轮聊天会被摊平成一段「聊天记录 + 对方最新发来的」。
// 前后两次测评用的是同一种摊平方式，比较前后差别是公平的；但和直连接口的效果不完全一样。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 找 Claude 命令行：LOVEO_EVAL_CLAUDE → PATH 里的 claude → 桌面版自带的（取最新版本）。 */
export function findClaudeBin() {
  if (process.env.LOVEO_EVAL_CLAUDE) return process.env.LOVEO_EVAL_CLAUDE;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, "claude");
    if (fs.existsSync(p)) return p;
  }
  const root = path.join(os.homedir(), "Library", "Application Support", "Claude", "claude-code");
  const versions = fs.existsSync(root) ? fs.readdirSync(root).filter((v) => /^\d+\.\d+\.\d+$/.test(v)) : [];
  versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const v of versions.reverse()) {
    for (const h of fs.readdirSync(path.join(root, v))) {
      const p = path.join(root, v, h, "claude.app", "Contents", "MacOS", "claude");
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error("找不到 Claude 命令行：设置 LOVEO_EVAL_CLAUDE 指向它");
}

/** 并发闸门：同时最多 n 个调用。 */
export function gate(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

/** 多轮 messages → 一段话。只有一条用户消息时原样给。 */
export function flatten(messages) {
  if (messages.length === 1 && messages[0].role === "user") return String(messages[0].content);
  const last = messages.at(-1);
  const head = last?.role === "user" ? messages.slice(0, -1) : messages;
  const lines = [];
  for (const m of head) for (const l of String(m.content).split("\n")) lines.push(`${m.role === "user" ? "对方" : "你"}：${l}`);
  const out = [];
  if (lines.length) out.push(`【你们最近的微信聊天记录】（"对方"是对方发的，"你"是你自己发过的）\n${lines.join("\n")}`);
  if (last?.role === "user") out.push(`【对方刚发来的】\n${last.content}`);
  out.push("现在轮到你回。直接输出你要发的内容，不要加「你：」前缀。");
  return out.join("\n\n");
}

// 子进程里去掉宿主会话的环境变量，让命令行用它自己登录的账号
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k === "ANTHROPIC_BASE_URL" || k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k.startsWith("CLAUDE_AGENT_SDK")) delete env[k];
  return env;
}

// 没登录、额度用完：再试也没用，整轮测评要停下（不然失败的回答会被当成分数记下来）
export const FATAL = /log ?in|login|credential|usage limit|limit reached|hit your .{0,20}limit|rate_limit|resets? (at |in )?\d/i;

function runOnce(bin, args, input, { timeoutMs, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Claude 命令行超时（${timeoutMs / 1000} 秒）`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const res = JSON.parse(out);
        if (res.is_error) reject(Object.assign(new Error(`Claude 命令行出错：${res.result || res.api_error || "未知"}`), { fatal: FATAL.test(`${res.result} ${res.api_error}`) }));
        else resolve(res);
      } catch {
        const text = (err || out).slice(0, 300);
        reject(Object.assign(new Error(`Claude 命令行没有返回 JSON：${text}`), { fatal: FATAL.test(text) }));
      }
    });
    child.stdin.end(input);
  });
}

export function createClaudeCliLlm({ model = "sonnet", bin = findClaudeBin(), concurrency = 4, timeoutMs = 240_000, retries = 2, run = null } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "loveo-eval-cli-")); // 空目录：不让命令行读到任何项目说明
  // 测评跑完（或中途按 Ctrl+C）就把这个空目录删掉，别在系统临时目录里越攒越多
  const cleanup = () => fs.rmSync(cwd, { recursive: true, force: true });
  process.once("exit", cleanup);
  const limit = run ?? gate(concurrency);
  const stats = { calls: 0, failures: 0, ms: 0, fatal: "" };
  return {
    provider: "claude-cli",
    model,
    stats,
    dir: cwd,
    close() {
      cleanup();
      process.removeListener("exit", cleanup);
    },
    async chat({ system = [], messages = [] }) {
      const sys = system.map((s) => s.text).filter(Boolean).join("\n\n");
      const args = ["-p", "--model", model, "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "", "--output-format", "json"];
      if (sys) args.push("--system-prompt", sys);
      const input = flatten(messages);
      return limit(async () => {
        if (stats.fatal) throw Object.assign(new Error(stats.fatal), { fatal: true });
        let lastErr;
        for (let i = 0; i <= retries; i++) {
          const t0 = Date.now();
          try {
            stats.calls++;
            const res = await runOnce(bin, args, input, { timeoutMs, cwd });
            stats.ms += Date.now() - t0;
            return { text: String(res.result ?? ""), usage: res.usage ?? null, model };
          } catch (e) {
            stats.failures++;
            lastErr = e;
            if (e.fatal) {
              stats.fatal = e.message;
              break;
            }
            await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
          }
        }
        throw lastErr;
      });
    },
  };
}
