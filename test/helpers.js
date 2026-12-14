// 测试公用：内存数据库 + 假时钟 + 记录型渠道。
import fs from "node:fs";
import path from "node:path";
import { DEFAULTS, PROJECT_ROOT } from "../src/config.js";
import { Companion } from "../src/engine.js";
import { createMockLlm } from "../src/llm/mock.js";
import { parsePersona, personaCard } from "../src/persona.js";
import { Store } from "../src/store.js";
import { mulberry32 } from "../src/util/misc.js";
import { setLang } from "../src/i18n/index.js";

export const TZ = "Asia/Shanghai";

// 测试里的断言按简体中文写：界面语言固定成简体中文（英文等其他语言在 i18n.test.js 里单独测）。
process.env.NIANNIAN_LANG = "zh-CN";
setLang("zh-CN");

export function persona() {
  const p = parsePersona(fs.readFileSync(path.join(PROJECT_ROOT, "personas", "xiaonian.md"), "utf8"));
  return { ...p, kind: "preset", card: personaCard(p), style: null, anchors: [] };
}

export function testConfig(extra = {}) {
  const cfg = structuredClone(DEFAULTS);
  cfg.user.timezone = TZ;
  cfg.ui.lang = "zh-CN";
  cfg.humanize.speed = 0;
  cfg.humanize.debounceMs = 15;
  for (const [k, v] of Object.entries(extra)) cfg[k] = { ...cfg[k], ...v };
  return cfg;
}

/** 把模型包一层，记录每次调用的入参。 */
export function spy(llm) {
  const calls = [];
  return {
    calls,
    provider: llm.provider,
    model: llm.model,
    async chat(args) {
      calls.push(structuredClone(args));
      return llm.chat(args);
    },
  };
}

export function fakeChannel(id = "test") {
  const ch = {
    id,
    canPush: true,
    sent: [],
    typingEvents: [],
    async send(peer, text) {
      ch.sent.push({ peer, text });
    },
    async typing(peer, on) {
      ch.typingEvents.push(on);
    },
  };
  return ch;
}

/** 本地时间 "2026-11-14 20:00"（Asia/Shanghai）→ 时间戳。 */
export function at(local) {
  return Date.parse(`${local.replace(" ", "T")}:00+08:00`);
}

export function makeEngine({ llm = createMockLlm(), cfg = testConfig(), start = at("2026-11-14 20:00"), sleep } = {}) {
  const clock = { t: start };
  const wrapped = spy(llm);
  const store = new Store(":memory:");
  const engine = new Companion({
    cfg,
    store,
    llm: wrapped,
    persona: persona(),
    now: () => clock.t,
    rng: mulberry32(7),
    ...(sleep ? { sleep } : {}),
  });
  const channel = engine.attach(fakeChannel());
  return { engine, store, clock, llm: wrapped, channel, cfg };
}

export async function waitFor(cond, { timeout = 3000, step = 5 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, step));
  }
  throw new Error("waitFor 超时");
}
