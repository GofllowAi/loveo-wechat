// 所在地区：TA 按这个地区的时间过日子；聊天记录里的钟点按这个地区理解，换地区时钟点不变。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { App } from "../src/app.js";
import { cloneDir, loadClone, saveClone } from "../src/clone.js";
import { parseFiles, runImport } from "../src/importer/index.js";
import { createMockLlm } from "../src/llm/mock.js";
import { rezone, syncCloneZones } from "../src/retime.js";
import { Store } from "../src/store.js";
import { localParts } from "../src/util/time.js";
import { setLang } from "../src/i18n/index.js";

process.env.NIANNIAN_LANG = "zh-CN"; // 断言按简体中文写
setLang("zh-CN");

const NY = "America/New_York", SH = "Asia/Shanghai";
const LOG = ["2025-01-08 21:43:12 小雨", "伦伦", "2025-01-08 21:43:20 阿伦", "在呢", "2025-07-08 23:05:40 小雨", "睡了吗",
  "2025-07-08 23:06:02 阿伦", "还没", "2025-07-09 00:10:00 小雨", "晚安", "2025-07-09 00:10:30 阿伦", "晚安"].join("\n");

test("换地区：钟点不变（冬令时、夏令时都对），秒也保留", () => {
  const toSh = rezone(NY, SH);
  for (const [s, want] of [["2025-01-08T21:43:12-05:00", "2025-01-08 21:43"], ["2025-07-08T23:05:40-04:00", "2025-07-08 23:05"]]) {
    const ts = Date.parse(s);
    const moved = toSh(ts);
    const lp = localParts(moved, SH);
    assert.equal(`${lp.date} ${lp.hm}`, want);
    assert.equal(moved % 60_000, ts % 60_000);
  }
  assert.equal(toSh(null), null);
});

async function makeClone(home, tz) {
  // 再补几十天的聊天，TA 说的话够学说话风格
  const more = Array.from({ length: 40 }, (_, i) => {
    const d = `2025-03-${String((i % 28) + 1).padStart(2, "0")}`;
    return `${d} ${String(10 + (i % 12)).padStart(2, "0")}:${String(i).padStart(2, "0")}:00 小雨\n今天第${i}件事 笑死\n${d} ${String(10 + (i % 12)).padStart(2, "0")}:${String(i).padStart(2, "0")}:30 阿伦\n哈哈 好`;
  });
  const parsed = parseFiles([{ name: "记录.txt", data: Buffer.from([LOG, ...more].join("\n")) }], { tz });
  return runImport({ home, parsed, target: "小雨", me: "阿伦", llm: createMockLlm(), tz });
}

test("按新地区理解导入的聊天记录；微信上真实聊过的消息不动；旧版角色只补记地区", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loveo-tz-"));
  try {
    const clone = await makeClone(home, NY);
    assert.equal(loadClone(home, clone.id).tz, NY);
    const db = path.join(cloneDir(home, clone.id), "data.db");
    let store = new Store(db);
    const live = Date.now();
    store.addMessage({ peer: "owner", role: "user", content: "现在几点了", ts: live, channel: "wechat" });
    const before = store.allHistory()[0];
    const importedBefore = store.db.prepare("SELECT id, ts FROM messages WHERE channel = 'import' ORDER BY id").all().map((m) => localParts(m.ts, NY).hm);
    store.close();

    syncCloneZones(home, SH);
    const after = loadClone(home, clone.id);
    assert.equal(after.tz, SH);
    store = new Store(db);
    try {
      const first = store.allHistory()[0];
      assert.equal(first.text, before.text);
      assert.equal(localParts(first.ts, SH).hm, localParts(before.ts, NY).hm); // 21:43 还是 21:43
      assert.equal(localParts(first.ts, SH).hm, "21:43");
      const msgs = store.db.prepare("SELECT channel, ts FROM messages").all();
      assert.ok(msgs.some((m) => m.channel === "wechat" && m.ts === live), "真实聊过的消息不动");
      const importedAfter = store.db.prepare("SELECT id, ts FROM messages WHERE channel = 'import' ORDER BY id").all().map((m) => localParts(m.ts, SH).hm);
      assert.ok(importedAfter.length > 0);
      assert.deepEqual(importedAfter, importedBefore, "接进对话的那段，钟点也不变");
    } finally {
      store.close();
    }
    assert.equal(localParts(after.style.span.from, SH).hm, "21:43");

    syncCloneZones(home, SH); // 再来一次不会重复挪
    const again = new Store(db);
    assert.equal(localParts(again.allHistory()[0].ts, SH).hm, "21:43");
    again.close();

    // 旧版角色没记地区：当作就是按现在的地区导入的，只补上，不挪
    const { tz, ...old } = loadClone(home, clone.id);
    saveClone(home, old);
    syncCloneZones(home, NY);
    assert.equal(loadClone(home, clone.id).tz, NY);
    const s2 = new Store(db);
    assert.equal(localParts(s2.allHistory()[0].ts, SH).hm, "21:43");
    s2.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("设置里选地区：马上按这个地区算时间，导入的记录跟着改；不认识的地区不收", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loveo-tz-app-"));
  try {
    const app = new App({ home, overrides: { server: { host: "127.0.0.1", port: 0 }, humanize: { speed: 0 } } });
    const system = app.cfg.user.timezone;
    const other = system === SH ? NY : SH;
    const clone = await makeClone(home, system);
    app.saveSettings({ activeClone: clone.id });
    let st = app.status();
    assert.deepEqual({ chosen: st.settings.timezone.chosen, effective: st.settings.timezone.effective }, { chosen: "", effective: system });

    st = app.saveSettings({ user: { timezone: other } });
    assert.equal(st.settings.timezone.chosen, other);
    assert.equal(st.settings.timezone.effective, other);
    assert.equal(app.cfg.user.timezone, other);
    assert.equal(loadClone(home, clone.id).tz, other);
    const store = new Store(path.join(cloneDir(home, clone.id), "data.db"));
    assert.equal(localParts(store.allHistory()[0].ts, other).hm, "21:43");
    store.close();

    assert.throws(() => app.saveSettings({ user: { timezone: "Mars/Olympus" } }), /不认识这个地区/);
    st = app.saveSettings({ user: { timezone: "" } }); // 改回跟随电脑
    assert.equal(st.settings.timezone.effective, system);
    assert.equal(loadClone(home, clone.id).tz, system);
    await app.engine?.stop?.();
    app.store?.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
