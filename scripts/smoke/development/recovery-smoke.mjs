import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  lstatSync,
  readdirSync,
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

// 在独立的真实临时目录产生中断现场。用 node --import tsx 启动，不依赖 Codex 或用户登录。
const load = createRequire(import.meta.url);
const { Development, developmentPlan } = load(
  "../../../apps/engine/src/development/project-development.ts",
);
const { captureProject, readPlan } = load(
  "../../../apps/engine/src/development/project-snapshot.ts",
);
const { step } = load(resolve("resources/patch.node"));
const test = desktopTest();
const dir = realpathSync(mkdtempSync(join(tmpdir(), "orbit-recovery-")));
const path = join(dir, "source"),
  home = join(dir, "home"),
  file = join(path, "sample.txt");
let app;
/** 原生准备或交换成功后返回失败，模拟临时位或交换进度未登记。 */
async function interrupt(gap = false) {
  mkdirSync(path, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(file, "original");
  const ino = lstatSync(file).ino,
    s = lstatSync(path, { bigint: true }),
    id = randomUUID();
  const root = {
    id: randomUUID(),
    path,
    identity: [s.dev, s.ino, s.birthtimeNs].join("/"),
  };
  const plan = readPlan(
    root,
    {
      home,
      key: "local",
      label: "local",
      fallback: [],
      maxBytes: 32768,
      disabled: [],
    },
    test.profile,
  );
  const signal = AbortSignal.timeout(15000);
  const snapshot = await captureProject(plan, "demo", signal);
  try {
    const dev = new Development(
      snapshot,
      plan,
      { ...developmentPlan(plan, "demo", id, false, false), tools: {} },
      id,
      (...args) => {
        const ok = step(...args);
        return args[0] === (gap ? 0 : 1) ? false : ok;
      },
    );
    await dev.run(id, false, signal, async (copy) =>
      writeFileSync(join(copy.cwd, "sample.txt"), "edited"),
    );
    const { scan } = await dev.diff(1);
    const m = {
      op: "chatDevelopmentPublish",
      id,
      projectId: randomUUID(),
      version: randomUUID(),
      revision: 1,
      scan,
      action: { kind: "apply", indices: [0] },
    };
    const preview = await dev.publish(m, "preview", () => {});
    await assert.rejects(
      dev.publish(m, "accept:" + preview.ticket, () => {}),
      /中断/,
    );
    assert.equal(readFileSync(file, "utf8"), gap ? "original" : "edited");
    if (gap) {
      const slot = join(
        path,
        readdirSync(path).find((n) => n.startsWith(".orbit-write-")),
      );
      writeFileSync(slot, Buffer.from([0xe4, 0xb8]));
    }
    return ino;
  } finally {
    snapshot.close();
  }
}
/** 把第一笔真实交换扩展为旧版可接受的 1790 字符批次，剩余各项尚未开始。 */
function legacySelection() {
  const { readJournal, savePrivate } = load(
    "../../../apps/engine/src/development/project-journal.ts",
  );
  const { fingerprint } = load("../../../apps/engine/src/agent/agent-access.ts");
  const { withPair } = load("../../../apps/engine/src/development/project-write-files.ts");
  const record = join(
    test.profile,
    readdirSync(test.profile).find((n) => n.startsWith("orbit-dev-v1-")),
  );
  const book = readJournal(record),
    items = book.pending.items;
  const total =
    1790 -
    [
      path,
      "开发版本 v1 · 共 24 项",
      "修改  sample.txt",
      "会改变原项目工作树，删除也可能涉及未跟踪文件。逐件执行，可能部分完成，不修改 Git 暂存区。",
    ].join("\n").length -
    23 * 5;
  for (let i = 0; i < 23; i++) {
    const name =
      String(i).padStart(2, "0") +
      "x".repeat(Math.floor(total / 23) - 6 + Number(i < total % 23)) +
      ".txt";
    writeFileSync(join(path, name), "initial");
    const item = {
      path: name,
      parent: items[0].parent,
      slot: ".orbit-write-" + randomUUID(),
      after: "next",
    };
    items.push({ ...item, before: withPair(path, item, (a) => a) });
  }
  savePrivate(join(record, "write-v1.json"), {
    book,
    digest: fingerprint(book),
  });
}
/** 每次重启均在临时配置中打开隐藏的对话窗口。 */
async function openChat() {
  app = await test.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await page.getByRole("textbox", { name: "输入消息" }).waitFor();
  return page;
}
try {
  const ino = await interrupt();
  legacySelection();
  const page = await openChat();
  await app.evaluate(({ dialog }) => {
    let attempts = 0,
      pages = 0;
    dialog.showMessageBox = async (_win, options) => {
      if (
        options.defaultId !== 0 ||
        options.cancelId !== 0 ||
        options.detail.length > 1800 ||
        options.detail.includes("original")
      )
        throw Error("恢复确认内容异常");
      if (options.buttons[1] === "下一页") {
        if (pages++ !== 0 || !options.detail.includes("sample.txt"))
          throw Error("缺少首项");
        return { response: 1 };
      }
      if (pages !== 1 || !options.detail.includes("可能部分完成"))
        throw Error("未完整核对清单");
      pages = 0;
      return { response: attempts++ === 0 ? 0 : 1 };
    };
  });
  await page.getByRole("button", { name: /待恢复回写/ }).click();
  const dialog = page.getByRole("dialog", { name: "待恢复回写" });
  await dialog.getByText(/sample.txt/).waitFor();
  const button = dialog.getByRole("button", { name: "本机恢复" });
  await button.click();
  await dialog.getByText(/已取消/).waitFor();
  assert.equal(readFileSync(file, "utf8"), "edited");
  await button.click();
  await dialog.getByText(/恢复完成/).waitFor();
  assert.equal(readFileSync(file, "utf8"), "original");
  assert.equal(lstatSync(file).ino, ino);
  await app.close();
  app = undefined;
  const reopened = await openChat();
  assert.deepEqual(
    await reopened.evaluate(() => window.hub.call({ op: "chatRecoveryList" })),
    [],
  );
  assert.equal(
    await reopened.getByRole("button", { name: /待恢复回写/ }).count(),
    0,
  );
  await app.close();
  app = undefined;
  const previous = await interrupt(true);
  const slot = join(
    path,
    readdirSync(path).find((n) => n.startsWith(".orbit-write-")),
  );
  const kept = lstatSync(slot).ino;
  const second = await openChat();
  await app.evaluate(({ dialog }) => {
    let archives = 0;
    dialog.showMessageBox = async (_win, options) => {
      if (options.defaultId !== 0 || options.cancelId !== 0)
        throw Error("确认默认值错误");
      if (options.message.includes("归档")) {
        if (!options.detail.includes(".orbit-write-"))
          throw Error("提醒未显示临时文件");
        return { response: archives++ === 0 ? 0 : 1 };
      }
      if (!options.detail.includes("保留未登记临时文件"))
        throw Error("未显示保留项");
      return { response: 1 };
    };
  });
  await second.getByRole("button", { name: /待恢复回写/ }).click();
  const panel = second.getByRole("dialog", { name: "待恢复回写" });
  await panel.getByRole("button", { name: "本机恢复" }).click();
  const archive = panel.getByRole("button", { name: "已人工核对" });
  await archive.click();
  await panel.getByText(/已取消，保留提醒/).waitFor();
  await archive.click();
  await panel.getByText(/已归档提醒/).waitFor();
  assert.equal(lstatSync(file).ino, previous);
  assert.equal(lstatSync(slot).ino, kept);
  assert.deepEqual(readFileSync(slot), Buffer.from([0xe4, 0xb8]));
  await app.close();
  app = undefined;
  const final = await openChat();
  assert.deepEqual(
    await final.evaluate(() => window.hub.call({ op: "chatRecoveryList" })),
    [],
  );
  assert.equal(
    await final.getByRole("button", { name: /待恢复回写|待人工核对/ }).count(),
    0,
  );
  console.log(
    "通过 · 中断入口、旧长清单分页、系统取消、确认、原件身份、残缺临时位保留、归档取消和确认、重启清单",
  );
} finally {
  try {
    await app?.close();
  } finally {
    rmSync(test.profile, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}
