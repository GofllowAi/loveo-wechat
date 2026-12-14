import assert from "node:assert/strict";
import { test } from "node:test";
import { isSkip, planDelivery, toBubbles } from "../src/humanize.js";
import { rhythmAt } from "../src/mind.js";
import { parsePersona } from "../src/persona.js";
import { extractJson, mulberry32 } from "../src/util/misc.js";
import { qrMatrix, qrSvg } from "../src/util/qr.js";
import { jaccard, tokenize } from "../src/util/text.js";
import { inRange, localParts, parseLocalDateTime, zonedToTs } from "../src/util/time.js";
import { TZ, at, persona } from "./helpers.js";

test("分词：英文按词，汉字出单字和二字组（高频虚字不单独成项）", () => {
  assert.deepEqual(tokenize("我喜欢 Latte"), ["我喜", "喜", "喜欢", "欢", "latte"]);
  assert.ok(jaccard(new Set(tokenize("对方养了一只猫")), new Set(tokenize("对方养了一只猫叫年糕"))) > 0.6);
});

test("宽松 JSON 解析：围栏、废话、尾逗号", () => {
  assert.deepEqual(extractJson('好的：\n```json\n{"a": [1, 2,], "b": "x}y"}\n```\n以上'), { a: [1, 2], b: "x}y" });
  assert.deepEqual(extractJson('["a", "b"]'), ["a", "b"]);
  assert.equal(extractJson("没有 JSON"), null);
});

test("时间：时区换算往返一致，区间支持跨零点", () => {
  const ts = zonedToTs({ y: 2026, m: 11, d: 14, hh: 20, mm: 30 }, TZ);
  assert.equal(ts, at("2026-11-14 20:30"));
  const lp = localParts(ts, TZ);
  assert.equal(`${lp.date} ${lp.hm} ${lp.weekdayLabel}`, "2026-11-14 20:30 周六");
  assert.equal(parseLocalDateTime("2026-11-15T19:00", TZ), at("2026-11-15 19:00"));
  assert.equal(parseLocalDateTime("2026-11-15", TZ, "19:00"), at("2026-11-15 19:00"));
  assert.equal(parseLocalDateTime("明天", TZ), null);
  assert.ok(inRange(23 * 60 + 45, "23:30-08:00") && inRange(7 * 60, "23:30-08:00") && !inRange(12 * 60, "23:30-08:00"));
  // 纽约有夏令时，也要对
  assert.equal(localParts(zonedToTs({ y: 2026, m: 7, d: 4, hh: 9, mm: 0 }, "America/New_York"), "America/New_York").hm, "09:00");
});

test("气泡：一行一条，清掉 Markdown、角色名和句号", () => {
  assert.deepEqual(toBubbles("小念：刚被年糕踩了一脚键盘。\n\n**稿子**多了一行乱码\n- 你呢？", { name: "小念" }), ["刚被年糕踩了一脚键盘", "稿子多了一行乱码", "你呢？"]);
  assert.deepEqual(toBubbles("<think>要不要回？</think>嗯嗯"), ["嗯嗯"]);
  assert.deepEqual(toBubbles("5.20那天你有空吗"), ["5.20那天你有空吗"]);
});

test("气泡：过长的行按句子拆开，条数超限时合并", () => {
  const long = "今天真的累死了，从早上九点开会开到下午三点。中午饭都没吃上，只啃了半个面包！然后甲方又说要改第三版方案，我人都麻了。你说这日子什么时候是个头？我现在只想躺着。";
  const parts = toBubbles(long, { maxBubbles: 6, maxLen: 20 });
  assert.ok(parts.length >= 2 && parts.every((p) => [...p].length <= 60), JSON.stringify(parts));
  assert.equal(toBubbles("一\n二\n三\n四\n五\n六", { maxBubbles: 3 }).length, 3);
});

test("气泡：[SKIP] 表示不说话", () => {
  assert.ok(isSkip("[SKIP]") && isSkip(" 【跳过】 ") && !isSkip("skip 这个话题吧"));
  assert.deepEqual(toBubbles("[SKIP]"), []);
});

test("发送节奏：打字时长随字数增长，speed=0 时秒回", () => {
  const rng = mulberry32(1);
  const plan = planDelivery(["嗯", "我刚刚在想一件事情想了很久还是决定告诉你"], { rng });
  assert.ok(plan.readDelayMs >= 500 && plan.readDelayMs <= 9000);
  assert.ok(plan.items[1].typingMs > plan.items[0].typingMs);
  assert.ok(plan.items.every((i) => i.typingMs >= 650 && i.typingMs <= 9000));
  assert.equal(plan.items.at(-1).pauseMs, 0);
  const instant = planDelivery(["嗯", "好"], { speed: 0 });
  assert.equal(instant.readDelayMs + instant.items.reduce((n, i) => n + i.typingMs + i.pauseMs, 0), 0);
});

test("没有聊天记录的预设角色：按作息，忙的时候真的会晚回；选「快一点」就不会", () => {
  const busy = { state: "busy", factor: 1.8 };
  const real = planDelivery(["好"], { rhythm: busy, rng: mulberry32(2) });
  const faster = planDelivery(["好"], { rhythm: busy, realism: "faster", rng: mulberry32(2) });
  assert.ok(real.readDelayMs >= 20_000 && faster.readDelayMs <= 9000);
  // 旧配置里的 natural / immersive 都按"跟聊天记录一样"处理
  assert.equal(planDelivery(["好"], { rhythm: busy, realism: "immersive", rng: mulberry32(2) }).readDelayMs, real.readDelayMs);
});

test("人设解析与作息", () => {
  const p = persona();
  assert.equal(p.name, "小念");
  assert.deepEqual(p.busy, ["10:30-12:00", "14:00-18:00"]);
  assert.equal(rhythmAt(p, at("2026-11-16 03:00"), TZ).state, "asleep"); // 周一凌晨
  assert.equal(rhythmAt(p, at("2026-11-16 09:20"), TZ).state, "waking");
  assert.equal(rhythmAt(p, at("2026-11-16 15:00"), TZ).state, "busy");
  assert.equal(rhythmAt(p, at("2026-11-14 15:00"), TZ).state, "free"); // 周六不赶稿
  assert.equal(rhythmAt(p, at("2026-11-16 00:10"), TZ).state, "winding_down");
  assert.equal(parsePersona("没有 front matter 的纯文本").body, "没有 front matter 的纯文本");
});

test("二维码：尺寸和三个定位图形正确", () => {
  const m = qrMatrix("https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=0123456789abcdef&bot_type=3");
  const n = m.length;
  assert.equal((n - 17) % 4, 0);
  const finder = (x0, y0) => {
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 7; x++) {
        const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        assert.equal(m[y0 + y][x0 + x], ring !== 2, `finder(${x0},${y0}) @${x},${y}`);
      }
    }
  };
  finder(0, 0);
  finder(n - 7, 0);
  finder(0, n - 7);
  assert.ok(qrSvg("hi").startsWith("<svg"));
  assert.throws(() => qrMatrix("x".repeat(4000)));
});
