import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";
import protocol from "../../../packages/protocol/src/index.ts";

// 清单、文件对话框和外部浏览器在隔离主进程内替换。签名检查使用真实本机命令，绝不运行安装包。
const desktop = desktopTest();
const record = join(desktop.profile, "release-watch.json"),
  errors = [];
const payload = "Orbit 本机未签名的临时样例";
const tag = "v9.8.1",
  name =
    process.platform === "win32"
      ? "Orbit Setup 9.8.1.exe"
      : "Orbit-9.8.1-" + process.arch + ".dmg",
  path = join(desktop.profile, name);
const expected =
  "https://api.github.com/repos/" + protocol.updateRepo + "/releases/latest";
let app, page, dialog;
/** 构造真实大小与摘要相符的离线清单，仅在指定用例中缺失或更换资产。 */
function manifest(
  file = name,
  digest = "sha256:" + createHash("sha256").update(payload).digest("hex"),
) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: protocol.releasePage + "/tag/" + tag,
    body: "<a>保留文字</a>",
    assets: [
      {
        name: file,
        state: "uploaded",
        size: Buffer.byteLength(payload),
        digest,
        browser_download_url:
          protocol.releasePage +
          "/download/" +
          tag +
          "/" +
          encodeURIComponent(file),
      },
    ],
  };
}
/** 测试只能读取固定清单，取消和手动外跳单独计数。 */
async function launch() {
  app = await desktop.launch();
  await app.evaluate(
    ({ dialog, shell, BrowserWindow }, { path, expected, reply }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win.isVisible() || win.isFocused()) throw Error("测试窗口必须隐藏");
      win.setSize(920, 640);
      globalThis.releaseFixture = {
        count: 0,
        opens: 0,
        invalid: 0,
        aborted: 0,
        reply,
      };
      globalThis.fetch = async (url, init) => {
        const f = globalThis.releaseFixture;
        if (
          url !== expected ||
          init.method !== "GET" ||
          init.redirect !== "error" ||
          init.credentials !== "omit" ||
          init.headers.Authorization
        ) {
          f.invalid++;
          throw Error("超出本次测试的清单读取");
        }
        f.count++;
        if (f.reply === "hold") {
          return new Promise((_, reject) =>
            init.signal.addEventListener(
              "abort",
              () => {
                f.aborted++;
                reject(init.signal.reason);
              },
              { once: true },
            ),
          );
        }
        if (typeof f.reply === "number")
          return new Response(null, { status: f.reply });
        return Response.json(f.reply);
      };
      shell.openExternal = async () => {
        globalThis.releaseFixture.opens++;
      };
      dialog.showOpenDialog = async () => ({
        filePaths: [path],
        canceled: false,
      });
    },
    { path, expected, reply: manifest() },
  );
  page = await app.firstWindow();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByRole("button", { name: "关于 Orbit", exact: true }).click();
  await page
    .getByRole("button", { name: "版本更新与校验", exact: true })
    .click();
  dialog = page.locator("dialog[open]").last();
  await dialog.getByText(/数据库 v3/).waitFor();
}
/** 保留真正的主进程、IPC、调度器、文件句柄和窗口交互。 */
async function serve(data) {
  await app.evaluate((_, data) => {
    globalThis.releaseFixture.reply = data;
  }, data);
}
/** 只验证本机替身计数，禁止下载或跳转到外部。 */
async function counts(count, aborted = 0) {
  const seen = await app.evaluate(() => {
    const { count, aborted, opens, invalid } = globalThis.releaseFixture;
    return { count, aborted, opens, invalid };
  });
  assert.deepEqual(seen, { count, aborted, opens: 0, invalid: 0 });
}
/** 以角色和名称选择实际可操作按钮。 */
function button(name) {
  return dialog.getByRole("button", { name, exact: true });
}
/** 切换前后分别等真实状态入库。 */
async function toggle(on) {
  const box = dialog.getByRole("checkbox", { name: "每天检查新版本" });
  assert.equal(await box.isChecked(), !on);
  await box.click();
  await page.waitForFunction(async (on) => {
    const stored = await window.hub.call({ op: "updateSchedule" });
    const box = document.querySelector('input[aria-label="每天检查新版本"]');
    return stored.enabled === on && box.checked === on && !box.disabled;
  }, on);
  assert.equal(JSON.parse(readFileSync(record, "utf8")).enabled, on);
}
try {
  await launch();
  await counts(0);
  assert.equal(existsSync(record), false);
  await toggle(true);
  await dialog.getByText(/上次定期检查.*9\.8\.1/).waitFor();
  await page
    .locator(".avatar i[data-warning=false]")
    .waitFor({ state: "attached" });
  assert.equal(await button("浏览器下载").count(), 0);
  await app.evaluate(({ powerMonitor }) => {
    powerMonitor.emit("resume");
    powerMonitor.emit("resume");
  });
  await counts(1);
  assert.doesNotMatch(readFileSync(record, "utf8"), /ticket|保留文字|https:/);
  await app.close();
  app = undefined;
  await launch();
  await dialog.getByText(/上次定期检查.*9\.8\.1/).waitFor();
  await counts(0);
  await toggle(false);
  await serve("hold");
  await toggle(true);
  await dialog.getByText(/正在检查正式版/).waitFor();
  await toggle(false);
  await counts(1, 1);
  console.log(
    "通过 · 默认不联网，主动开启只读一次，唤醒、重启未到期不重复请求，关闭撤销在途请求",
  );
  await serve(manifest(name, ""));
  await button("检查正式版").click();
  await dialog.getByText(/未提供校验摘要/).waitFor();
  assert.equal(await button("浏览器下载").count(), 0);
  await serve(manifest("Orbit-9.8.1-other-arch.dmg"));
  await button("检查正式版").click();
  await dialog.getByText(/请在发布页核对架构/).waitFor();
  assert.equal(await button("校验已下载的文件").count(), 0);
  await serve(429);
  await button("检查正式版").click();
  await dialog.getByRole("alert").filter({ hasText: "被限制" }).waitFor();
  await serve(manifest());
  await button("检查正式版").click();
  await dialog.getByText("<a>保留文字</a>", { exact: true }).waitFor();
  writeFileSync(path, payload.replace("未", "已"));
  await button("校验已下载的文件").click();
  await dialog.getByText(/SHA-256 与发布清单不符/).waitFor();
  writeFileSync(path, payload);
  await button("校验已下载的文件").click();
  await dialog
    .getByText(/文件大小和 SHA-256 一致.*平台签名未通过.*请勿安装/)
    .waitFor({ timeout: 35000 });
  assert.equal(await dialog.locator(".portable-success").count(), 0);
  assert.ok(
    await dialog
      .locator(".portable")
      .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
  );
  if (process.argv.includes("--capture"))
    await page.screenshot({
      path: "test-results/release-watch.png",
      scale: "css",
    });
  await counts(5, 1);
  await app.close();
  app = undefined;
  await launch();
  assert.equal(
    await dialog.getByRole("checkbox", { name: "每天检查新版本" }).isChecked(),
    false,
  );
  await counts(0);
  assert.deepEqual(errors, []);
  console.log(
    "通过 · 缺摘要、架构不符、限流、同长度错包、实际系统拒绝未签名样包。未下载、未安装、未自动重启",
  );
} finally {
  if (app) await app.close().catch(() => {});
  rmSync(desktop.profile, { recursive: true, force: true });
}
