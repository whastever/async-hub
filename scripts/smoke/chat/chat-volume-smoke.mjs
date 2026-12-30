import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../../../apps/engine/src/store.ts";
import { desktopTest } from "../../desktop-test.mjs";

// 末尾 12 轮完全相同，长会话在其前插入图片、长代码和公开操作明细。时间相同，不能用时间戳分页。
const desktop = desktopTest(),
  file = join(desktop.profile, "hub.sqlite");
const short = randomUUID(),
  long = randomUUID();
const baseline = process.argv.includes("--baseline");
const db = new Store(file);
const choice = {
  providerId: randomUUID(),
  model: "demo",
  protocol: "chat",
  host: "https://model.test",
  mode: "chat",
  effort: "auto",
};
const png =
  "data:image/png;base64," +
  readFileSync("resources/icon.png").toString("base64");
const time = Date.now();
const text =
  "export const sample = { name: '多页代码验证', value: '旧记录' };\n".repeat(
    240,
  );
const ids = new Map();
db.tx(() => {
  for (const [id, length, title] of [
    [short, 12, "短历史"],
    [long, 144, "含旧图片的长历史"],
  ]) {
    db.putChatThread({
      id,
      choice,
      title,
      updated: time,
      pinned: true,
      archived: false,
    });
    ids.set(id, []);
    for (let i = length; i >= 1; i--) {
      const turnId = randomUUID();
      ids.get(id).push(turnId);
      const large = i > 12;
      db.putChatTurn(id, {
        id: turnId,
        time,
        choice,
        providerName: "本机隔离",
        status: "已完成",
        input: { text: "检查记录 " + i, files: [] },
        reply: large ? "\n```ts\n" + text + "```" : "记录 " + i + " 完毕",
        ...(large && {
          activity: Array.from(
            { length: 20 },
            (_, k) => "旧操作 " + k + " 内容".repeat(30),
          ),
        }),
        ...(large && i % 12 === 0 && { generatedImages: [png] }),
      });
    }
  }
});
db.close();
const sql = new DatabaseSync(file, { readOnly: true });
let app;
try {
  app = await desktop.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  await app.evaluate(({ ipcMain, app }) => {
    const original = ipcMain._invokeHandlers.get("hub:call");
    const samples = (globalThis.orbitVolume = []);
    // 采样当前隔离 app 的渲染进程工作集。系统指标单位 KiB，不跨进程读取用户数据。
    globalThis.orbitMeter = setInterval(() => {
      const metrics = app.getAppMetrics().filter((m) => m.type === "Tab");
      const latest = samples.at(-1);
      if (latest)
        latest.peakKiB = Math.max(
          latest.peakKiB,
          ...metrics.map((m) => m.memory.workingSetSize),
        );
    }, 20);
    ipcMain.removeHandler("hub:call");
    ipcMain.handle("hub:call", async (e, cmd) => {
      const result = await original(e, cmd);
      if (cmd.op === "chatRead" && result.data) {
        samples.push({
          id: cmd.id,
          turns: result.data.turns.map((t) => t.id),
          bytes: Buffer.byteLength(JSON.stringify(result.data)),
          peakKiB: 0,
        });
      }
      return result;
    });
  });
  await page.getByRole("button", { name: "对话", exact: true }).click();
  /** 从窗口点击切换开始，到目标末轮出现且输入框可实际编辑并绘制两帧。 */
  async function measure(id, title) {
    const item = page.locator(".chat-link").filter({ hasText: title }).first();
    await item.waitFor();
    const start = performance.now();
    await item.click();
    const node = page.locator("#chat-turn-" + ids.get(id).at(-1));
    await node.waitFor();
    const box = page.getByLabel("输入消息", { exact: true });
    await box.fill("测量可操作性");
    assert.equal(await box.inputValue(), "测量可操作性");
    await box.fill("");
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done(true))),
        ),
    );
    const ms = Math.round(performance.now() - start);
    const sample = await app.evaluate(() => globalThis.orbitVolume.at(-1));
    assert.equal(sample.id, id);
    const bytes = sql
      .prepare(
        "SELECT SUM(length(CAST(data AS BLOB))) n FROM chat_turns WHERE thread=? AND id IN (SELECT value FROM json_each(?))",
      )
      .get(id, JSON.stringify(sample.turns)).n;
    const summary = {
      title,
      ms,
      rows: sample.turns.length,
      sqlBytes: bytes,
      ipcBytes: sample.bytes,
      peakKiB: sample.peakKiB,
    };
    console.log(JSON.stringify(summary));
    return summary;
  }
  const s = await measure(short, "短历史");
  const l = await measure(long, "含旧图片的长历史");
  await measure(short, "短历史");
  await measure(long, "含旧图片的长历史");
  if (!baseline) {
    assert.equal(s.rows, l.rows);
    assert.equal(l.sqlBytes, s.sqlBytes);
    assert.ok(l.ipcBytes < s.ipcBytes + 2048);
    await page.getByRole("button", { name: "生成需求画布 · 144 轮" }).waitFor();
    const box = page.getByLabel("输入消息", { exact: true });
    await box.fill("浏览前的草稿");
    for (let i = 1; i <= 14; i++) {
      await box.press("ArrowUp");
      await page.waitForFunction(
        (i) =>
          document.querySelector(".chat-composer textarea").value ===
          "检查记录 " + i,
        i,
      );
    }
    assert.equal(await page.locator(".chat-turn").count(), 12);
    for (let i = 13; i >= 0; i--) {
      await box.press("ArrowDown");
      await page.waitForFunction(
        (i) =>
          document.querySelector(".chat-composer textarea").value ===
          (i ? "检查记录 " + i : "浏览前的草稿"),
        i,
      );
    }
    const earlier = page.getByRole("button", {
      name: "加载更早的消息",
      exact: true,
    });
    await earlier.waitFor();
    await page.locator(".chat-transcript").evaluate((el) => (el.scrollTop = 0));
    const first = page.locator(".chat-turn").first();
    const anchor = await first.getAttribute("id");
    const top = (await first.boundingBox()).y;
    await earlier.click();
    await page.waitForFunction(
      (id) => document.querySelector(".chat-turn").id !== id,
      anchor,
    );
    await page.waitForFunction(
      ({ id, y }) =>
        Math.abs(document.getElementById(id).getBoundingClientRect().top - y) <
        2,
      { id: anchor, y: top },
    );
    const seen = await page
      .locator(".chat-turn")
      .evaluateAll((rows) => rows.map((el) => el.id.slice(10)));
    assert.deepEqual(seen, ids.get(long).slice(-seen.length));
    assert.ok(seen.length > l.rows);
    const history = await page.evaluate(
      async (id) =>
        (await window.hub.call({ op: "chatRead", id })).turns.map((t) => t.id),
      long,
    );
    assert.deepEqual(history, ids.get(long));
    console.log("通过 · 首页与历史长度无关，补页顺序、相同时间和阅读锚点正确");
  }
  assert.deepEqual(errors, []);
} finally {
  sql.close();
  await app?.close();
  rmSync(desktop.profile, { recursive: true, force: true });
}
