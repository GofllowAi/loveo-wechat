// 写东西用聊天本身的语言：先认出聊天记录是什么语言，非中文时在请求最后点名（只靠系统提示里一句话，有的模型还是写中文）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { App } from "../src/app.js";
import { PROJECT_ROOT } from "../src/config.js";
import { detectLang, inLang, langDirective } from "../src/util/misc.js";
import { makeEngine, persona, testConfig, waitFor } from "./helpers.js";
import os from "node:os";

test("detectLang：认出常见语言，看不出来返回空", () => {
  assert.equal(detectLang(["今天好累", "哈哈 ok"]), "zh");
  assert.equal(detectLang(["what are you doing", "i'm so tired lol"]), "en");
  assert.equal(detectLang(["今日は疲れた", "そうだね"]), "ja");
  assert.equal(detectLang(["오늘 너무 피곤해"]), "ko");
  assert.equal(detectLang(["estoy muy cansada", "pero que dices"]), "es");
  assert.equal(detectLang(["je suis fatiguée", "c'est pas grave"]), "fr");
  assert.equal(detectLang(["ich bin müde", "das ist nicht schlimm"]), "de");
  assert.equal(detectLang(["я устала", "ну ладно"]), "ru");
  assert.equal(detectLang(["Hôm nay mệt quá", "được rồi"]), "vi");
  assert.equal(detectLang(["😂😂", "[图片]"].slice(0, 1)), "");
});

test("inLang：非中文聊天在最后一条用户消息后点名语言；中文聊天原样", async () => {
  const seen = [];
  const llm = { provider: "x", chat: async (req) => (seen.push(req), { text: "ok" }) };
  assert.equal(inLang(llm, "zh"), llm);
  assert.equal(inLang(llm, ""), llm);
  const en = inLang(llm, "en");
  await en.chat({ messages: [{ role: "user", content: "写一句日记" }, { role: "assistant", content: "好" }] });
  assert.match(seen[0].messages[0].content, /写一句日记\n\n（这份聊天记录是英文的/);
  assert.equal(seen[0].messages[1].content, "好");
  assert.equal(en.provider, "x");
  assert.match(langDirective("ja"), /日文/);
});

test("导入英文聊天：记下语言，整合时每次请求都点名用英文写；中文聊天不加", async () => {
  for (const [file, want] of [["sample-chat.en.txt", "en"], ["sample-chat.txt", "zh"]]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nn-lang-"));
    try {
      const app = new App({ home, demo: true });
      const calls = [];
      const real = app.llm.chat.bind(app.llm);
      app.llm.chat = (req) => (calls.push(req), real(req));
      const up = app.addUpload(file, fs.readFileSync(path.join(PROJECT_ROOT, "examples", file)));
      const [ta, me] = want === "en" ? ["Yu", "Alan"] : ["小雨", "阿伦"];
      const job = app.startImport({ uploadIds: [up.id], target: ta, me, relation: "x", depth: "full" });
      await waitFor(() => app.jobSnapshot(job.id).status !== "running", { timeout: 15000 });
      assert.equal(app.engine.persona.style.lang, want);
      const distill = calls.filter((c) => String(c.purpose).startsWith("distill"));
      assert.ok(distill.length > 0);
      for (const c of distill) {
        const last = c.messages.findLast((m) => m.role === "user").content;
        if (want === "en") assert.match(last, /都用英文写/, c.purpose);
        else assert.doesNotMatch(last, /这份聊天记录是/, c.purpose);
      }
      await app.stop();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("引擎写日记、整理记忆时也点名聊天的语言；中文角色不包", async () => {
  const { engine, llm } = makeEngine();
  assert.equal(engine.utilityLlm, llm, "中文角色不包");
  const { Companion } = await import("../src/engine.js");
  const p = persona();
  const en = new Companion({ cfg: testConfig(), store: engine.store, llm, persona: { ...p, style: { ...(p.style ?? {}), lang: "en" } }, now: () => Date.parse("2026-11-14T20:00:00+08:00") });
  await en.utilityLlm.chat({ messages: [{ role: "user", content: "写日记" }], purpose: "diary" });
  assert.match(llm.calls.at(-1).messages.at(-1).content, /都用英文写/);
});

test("假模型和真模型一致：点名英文时日记用英文", async () => {
  const { createMockLlm } = await import("../src/llm/mock.js");
  const llm = inLang(createMockLlm(), "en");
  const r = await llm.chat({ messages: [{ role: "user", content: "写日记" }], purpose: "diary" });
  assert.doesNotMatch(r.text, /[一-鿿]/);
});
