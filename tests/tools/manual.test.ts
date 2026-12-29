import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** 用一册独立的临时手册验证生成入口。放在测试输出目录以复用已安装依赖。 */
function manualFixture(t: TestContext) {
  mkdirSync("test-results", { recursive: true });
  const dir = mkdtempSync(join("test-results", "manual-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const docs = join(dir, "docs/operation manual");
  mkdirSync(join(docs, "images"), { recursive: true });
  mkdirSync(join(dir, "scripts"));
  cpSync("scripts/manual", join(dir, "scripts/manual"), { recursive: true });
  copyFileSync(
    "scripts/operation-manual.mjs",
    join(dir, "scripts/operation-manual.mjs"),
  );
  writeFileSync(join(dir, "package.json"), '{"version":"1.2.3"}');
  const home =
    "# 演示手册\n\n**适用版本 1.2.3　·　中文**\n\n## 分章目录\n\n### 支持\n\n- [01 帮助](01-help.md)　排查演示\n";
  const page =
    "# 01 帮助\n\n[返回](README.md) · [排查](01-help.md#排查)\n\n## 排查\n\n测试内容\n";
  /** 复用相同正文，分别模拟 Git 的 LF 与 CRLF 检出。 */
  function save(text = page, source = home, newline = "\n") {
    writeFileSync(join(docs, "README.md"), source.replaceAll("\n", newline));
    writeFileSync(join(docs, "01-help.md"), text.replaceAll("\n", newline));
  }
  /** 直接调用用户将使用的 CLI，返回退出状态与诊断。 */
  function run(...args: string[]) {
    const child = spawnSync(
      process.execPath,
      ["scripts/operation-manual.mjs", ...args],
      { cwd: dir, encoding: "utf8" },
    );
    assert.ifError(child.error);
    return { status: child.status, message: child.stderr };
  }
  save();
  return { docs, home, page, run, save };
}

test("操作手册在 LF 与 CRLF 下可复现，检查模式不改写过期产物", (t) => {
  const { docs, run, page, home, save } = manualFixture(t);
  const build = run("--single");
  assert.equal(build.status, 0, build.message);
  const file = join(docs, "index.html");
  const original = readFileSync(file, "utf8");
  assert.match(original, /href="#01-help-排查"/);
  save(page, home, "\r\n");
  const windows = run("--single", "--check");
  assert.equal(windows.status, 0, windows.message);
  save(page + "新增操作\n");
  const outdated = run("--check");
  assert.equal(outdated.status, 1);
  assert.match(outdated.message, /与正文或阅读器不同步/);
  assert.equal(readFileSync(file, "utf8"), original);
});
test("操作手册阻止封面版本漂移、失效锚点和漏登记的章节", (t) => {
  const { docs, run, page, home, save } = manualFixture(t);
  save(page, home.replace("1.2.3", "0.9.0"));
  assert.match(run().message, /封面版本与应用不符/);
  save(page.replace("#排查", "#失效"));
  assert.match(run().message, /目标不存在/);
  save();
  writeFileSync(join(docs, "02-extra.md"), "# 02 新章");
  assert.match(run().message, /手册章节与目录不一致/);
});
