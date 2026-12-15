// 配置：默认值 ← ~/.niannian/config.json ← 环境变量 ← 命令行。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidTimeZone } from "./util/time.js";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULTS = {
  llm: {
    provider: "", // anthropic | openai（任何 OpenAI 兼容接口）| mock（离线演示）；空 = 还没设置
    preset: "", // 设置台里选的服务商（见 providers.js）
    model: "",
    baseUrl: "", // openai 兼容接口必填，例如 https://api.deepseek.com/v1
    apiKey: "", // 留空则读环境变量
    effort: "low", // 仅 anthropic：聊天场景用 low 就够，响应更快；换成不支持 effort 的旧模型时设为 ""
    fallbacks: "auto", // 仅 anthropic：模型拒答时由服务端自动换模型重试
    temperature: 0.9, // 仅 openai 兼容接口
    maxTokens: null,
  },
  // 记忆整理、日记、生活小事等后台任务用的模型；留空 = 和 llm 相同。
  // 想省钱可以在这里换成便宜的模型，这是你的选择，默认不替你降级。
  utility: {},
  // 可选：向量检索（OpenAI 兼容 /embeddings）。不配也能用，走本地词法检索。
  embedding: { baseUrl: "", apiKey: "", model: "" },
  // 界面语言（设置台、微信里的指令回复、桌面版菜单）。可选的见 src/i18n/index.js 的 LANGS
  ui: { lang: "zh-CN" },
  activeClone: "", // 当前上线的角色（clones/<id> 或 preset:xiaonian）
  persona: "xiaonian", // 旧版命令行用的预设人设
  user: { name: "", timezone: "" },
  humanize: {
    speed: 1, // 打字/停顿的时间倍率；0 = 秒回（调试用）
    debounceMs: 2500, // 等对方把话说完：最后一条消息后静默多久再回
    maxBubbles: 4,
    maxBubbleLen: 48,
    realism: "data", // data：跟聊天记录一样（按 TA 真实回你的时间）；faster：快一点（最多等 3 分钟）；fast：几乎秒回
    length: "data", // 消息长短和条数：data 跟聊天记录一样；shorter 更简短；longer 多说一点
  },
  stickers: { level: "data" }, // 表情包发得多不多：data 跟聊天记录里一样；less 少一点；more 多一点；off 不发
  // 作息：data 按聊天记录推出来的（TA 几点睡、几点起）；custom 用下面的时间；always 不睡觉，随时回
  schedule: { mode: "data", wake: "", sleep: "" },
  mind: { innerThought: true }, // 回复前先在心里想一句（更像真人；关掉会快一点、省一点）
  // 自动备份：每天把每个角色的数据库完整备份一份，保留最近 keep 天
  backup: { enabled: true, keep: 14 },
  // 桌面版：连上微信后开机自动启动（在后台运行）；连着微信时不让电脑自动睡眠（屏幕照常熄灭）
  desktop: { autoStart: true, keepAwake: true, background: "clear" }, // background：窗口背景，clear 透明（透出桌面）/ frosted 磨砂（只透出一点桌面的颜色）
  memory: {
    recallK: 6,
    reflectEvery: 6, // 每攒够几条新消息整理一次记忆
    reflectIdleMinutes: 3, // 或者聊天停下这么久后整理
    historyMessages: 40,
    forgetting: "human", // human：像真人一样，久了没想起会慢慢淡忘；never：什么都记得清清楚楚
  },
  proactive: {
    enabled: true,
    level: "data", // data：和 TA 以前主动找你的频率一样；more：多一点；less：少一点
    maxPerDay: 3,
    windowHours: 24, // 微信 ClawBot 只在你最后一条消息后的 24 小时内接收回复
    minGapMinutes: 40,
    quietHours: "23:30-08:00", // 你的免打扰时段
  },
  server: { host: "127.0.0.1", port: 8787, apiKey: "" },
  wechat: { botAgent: "NianNian", allowFrom: [] },
};

function merge(base, extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return extra === undefined ? base : extra;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = base && typeof base[k] === "object" && base[k] !== null && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

export function resolveHome(home) {
  return path.resolve(home || process.env.NIANNIAN_HOME || path.join(os.homedir(), ".niannian"));
}

export function configPath(home) {
  return path.join(resolveHome(home), "config.json");
}

export function readUserConfig(home) {
  try {
    return JSON.parse(fs.readFileSync(configPath(home), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new Error(`配置文件解析失败（${configPath(home)}）：${err.message}`);
  }
}

export function writeUserConfig(home, cfg) {
  const file = configPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** 载入最终配置。overrides 是命令行等最高优先级的覆盖项。 */
export function loadConfig({ home, overrides = {}, env = process.env } = {}) {
  const dir = resolveHome(home);
  let cfg = merge(DEFAULTS, readUserConfig(dir) ?? {});

  const envLlm = {};
  if (env.NIANNIAN_LLM_PROVIDER) envLlm.provider = env.NIANNIAN_LLM_PROVIDER;
  if (env.NIANNIAN_LLM_BASE_URL) envLlm.baseUrl = env.NIANNIAN_LLM_BASE_URL;
  if (env.NIANNIAN_LLM_API_KEY) envLlm.apiKey = env.NIANNIAN_LLM_API_KEY;
  if (env.NIANNIAN_LLM_MODEL) envLlm.model = env.NIANNIAN_LLM_MODEL;
  cfg = merge(cfg, { llm: envLlm });
  if (env.NIANNIAN_LANG) cfg = merge(cfg, { ui: { lang: env.NIANNIAN_LANG } }); // 界面语言，比如 zh-CN、ja
  cfg = merge(cfg, overrides);

  if (cfg.llm.provider === "openai" && !cfg.llm.apiKey) cfg.llm.apiKey = env.OPENAI_API_KEY ?? "";
  if (cfg.llm.provider === "openai" && !cfg.llm.baseUrl) cfg.llm.baseUrl = env.OPENAI_BASE_URL ?? "";

  if (!cfg.user.timezone || !isValidTimeZone(cfg.user.timezone)) {
    cfg.user.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  }
  cfg.home = dir;
  cfg.dbPath = path.join(dir, "data.db");
  return cfg;
}

/** 人设文件查找顺序：绝对/相对路径 → ~/.niannian/personas → 项目自带 personas。 */
export function resolvePersonaPath(cfg) {
  const name = cfg.persona || "xiaonian";
  const candidates = [
    path.resolve(name),
    path.join(cfg.home, "personas", name),
    path.join(cfg.home, "personas", `${name}.md`),
    path.join(PROJECT_ROOT, "personas", `${name}.md`),
  ];
  for (const file of candidates) {
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  throw new Error(`找不到人设「${name}」。可以放一个 Markdown 文件到 ${path.join(cfg.home, "personas")}，或用自带的 xiaonian / azhe。`);
}
