import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";
const desktop = desktopTest(),
  id = randomUUID();
let app;
try {
  const db = new Store(join(desktop.profile, "hub.sqlite"));
  db.putRecord("demandPattern", id, {
    id,
    version: 1,
    steps: [
      {
        slot: 1,
        kind: "人工",
        sign: true,
        required: true,
        automatic: false,
        inputs: [],
        deps: [],
        skills: [],
      },
    ],
  });
  db.close();
  app = await desktop.launch();
  const page = await app.firstWindow(),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(4500);
  await page.getByText("自动化", { exact: true }).first().click();
  await page
    .getByRole("button", { name: /日报草稿/ })
    .first()
    .click();
  const sheet = page.getByRole("dialog", { name: "配置自动化规则" });
  await sheet.getByLabel("触发动作").selectOption(id);
  await sheet.getByLabel("模拟日期").fill("2026-12-21");
  await sheet.getByRole("button", { name: "预览命中" }).click();
  await sheet.getByText(/模拟，不创建/).waitFor();
  await sheet.getByRole("button", { name: "保存并停用" }).click();
  await sheet
    .getByRole("button", { name: "保存并停用" })
    .waitFor({ state: "hidden" });
  const [rules, boards] = await page.evaluate(() =>
    Promise.all(
      ["ruleIndex", "demandIndex"].map((op) => window.hub.call({ op })),
    ),
  );
  assert.equal(boards.length, 0);
  assert.equal(rules.rules[0].draft.pattern, id);
  assert.equal(rules.rules[0].enabled, false);
  assert.deepEqual(errors, []);
  console.log("PASS 自动化选定路径、只读模拟与保存停用");
} finally {
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
