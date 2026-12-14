import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { PROJECT_ROOT } from "../src/config.js";

const read = (f) => fs.readFileSync(path.join(PROJECT_ROOT, f), "utf8");

test("发版：各处版本号一致", () => {
  const version = JSON.parse(read("package.json")).version;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(/<Version>([^<]+)<\/Version>/.exec(read("desktop/windows/NianNian.csproj"))?.[1], version, "Windows 工程的版本号和 package.json 不一致");
});

test("没有运行时依赖", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
  assert.deepEqual(Object.keys(pkg.optionalDependencies ?? {}), []);
});
