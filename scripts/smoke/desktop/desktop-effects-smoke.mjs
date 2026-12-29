import assert from "node:assert/strict";
import { mkdtempSync,readFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopTest } from "../../desktop-test.mjs";

// 限于独立资料和测试密钥。通过导航事件注入快捷键结果，跳过系统注册。
const root = mkdtempSync(join(tmpdir(), "orbit-effects-"));
process.env.HOME = root;
process.env.CODEX_HOME = join(root, "codex");
const sample = desktopTest({ parent: root });
let app;

/** 生成本机解码所需的无声样本。 */
function silence(seconds = 0.1) {
  const length = 16000 * seconds;
  const wav = Buffer.alloc(44 + length);
  wav.write("RIFF");
  wav.writeUInt32LE(36 + length, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(length, 40);
  return { name: "sample.wav", buffer: wav, mimeType: "audio/wav" };
}

try {
  app = await sample.launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluate(() => window.hub.call({ op: "state" }).then(() => true));
  await app.evaluate(({ BrowserWindow, app, dialog }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.webContents.setAudioMuted(true);
    globalThis.icons = [];
    if (app.dock)
      Object.defineProperty(app.dock, "setIcon", {
        configurable: true,
        value: (image) => globalThis.icons.push(image.getSize().width),
      });
    dialog.showMessageBox = async (...args) => ({ response: args.at(-1).cancelId ?? 1 });
  });
  /** 在真实 sqlite 中写入偏好，等待窗口端收到刷新后再核验消费结果。 */
  const change = (data) => page.evaluate((data) => window.hub.call({ op: "pref", data }), data);
  const btn = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  await change({
    preferenceDrafts: {
      smooth: false,
      spelling: false,
      translucent: true,
      icon: "深色",
      includeText: true,
      offscreenText: true,
      snapshotMode: "自定义",
    },
    miniPet: "sprout",
    snapshotEnabled: true,
  });
  if (process.platform === "darwin")
    await page.waitForFunction(
      () =>
        document.documentElement.dataset.glass === "true" &&
        document.documentElement.dataset.fontSmoothing === "auto",
    );
  const inspect = () =>
    app.evaluate(({ BrowserWindow }) => ({
      spelling: BrowserWindow.getAllWindows()[0].webContents.session.isSpellCheckerEnabled(),
      icons: globalThis.icons,
    }));
  const first = await inspect();
  assert.equal(first.spelling, false);
  if (process.platform === "darwin") assert.deepEqual(first.icons, [256]);
  console.log("✓ 外观开关、拼写检查、图标实际生效");
  await btn("设置").click();
  await btn("通知", page.getByRole("navigation", { name: "设置目录" })).click();
  await page.getByLabel("导入音频", { exact: true }).setInputFiles(silence());
  await btn("应用提示音").click();
  await btn("移除自定义提示音").waitFor();
  /** 验证持久化副本、编号和偏好开关一致。 */
  const readTone = () =>
    page.evaluate(async () => {
      const { prefs } = await window.hub.call({ op: "state" });
      const ids = await new Promise((resolve, reject) => {
        const req = indexedDB.open("orbit-notice");
        req.onsuccess = () => {
          const db = req.result;
          const read = db.transaction("audio").objectStore("audio").getAllKeys();
          read.onsuccess = () => {
            resolve(read.result);
            db.close();
          };
          read.onerror = () => reject(read.error);
        };
        req.onerror = () => reject(req.error);
      });
      return { ids, on: prefs.useNoticeAudio, id: prefs.noticeAudio?.id };
    });
  const tone = await readTone();
  assert(tone.on);
  assert.deepEqual(tone.ids, [tone.id]);
  await btn("移除自定义提示音").click();
  await page.waitForFunction(
    async () => !(await window.hub.call({ op: "state" })).prefs.useNoticeAudio,
  );
  assert.deepEqual((await readTone()).ids, []);
  console.log("✓ 自定义提示音导入和删除本机副本");
  const nav = page.getByRole("navigation", { name: "设置目录" });
  await btn("语音", nav).click();
  await page
    .getByLabel("选择录音与转录文本")
    .setInputFiles([
      silence(),
      { name: "sample.txt", mimeType: "text/plain", buffer: Buffer.from("转录副本") },
    ]);
  await btn("回放", page.getByRole("region", { name: "最近录音" })).click();
  await btn("保存本机副本").click();
  await btn("确认保存副本").click();
  await page.getByText("已保存到本机，不会同步或发送。").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("dialog[open]").waitFor({ state: "hidden" });
  await btn("通知", nav).click();
  await btn("语音", nav).click();
  await btn("回放", page.getByRole("region", { name: "最近录音" })).click();
  await page.getByText("转录副本", { exact: true }).waitFor();
  // 文件对话框仅返回本轮隔离目录中的目标；实际数据写入和防覆盖检查走主进程。
  const targetPath=join(root,"sample-copy.wav");
  await app.evaluate(({dialog},filePath)=>{
    dialog.showSaveDialog=async()=>({filePath,canceled:false})
  },targetPath);
  await btn("下载音频").click();
  await btn("请求下载").click();
  await page.getByText("已保存录音副本。").waitFor();
  assert.deepEqual(readFileSync(targetPath),silence().buffer);
  await btn("下载音频").click();
  await btn("请求下载").click();
  await page.getByText(/保存失败，请核对/).waitFor();
  assert.deepEqual(readFileSync(targetPath),silence().buffer);
  await btn("删除录音").click();
  await btn("确认删除本机副本").click();
  await page.getByText(/暂无录音/).waitFor();
  await page.keyboard.press("Escape");
  await page.locator("dialog[open]").waitFor({ state: "hidden" });
  await btn("通知", nav).click();
  await btn("语音", nav).click();
  await page.getByText("查看全部录音（0）").waitFor();
  assert.equal(
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          const req = indexedDB.open("orbit-recordings");
          req.onsuccess = () => {
            const db = req.result;
            const read = db.transaction("audio").objectStore("audio").count();
            read.onsuccess = () => {
              resolve(read.result);
              db.close();
            };
          };
        }),
    ),
    0,
  );
  assert.deepEqual(readFileSync(targetPath),silence().buffer);
  console.log("✓ 保存录音和配对文本、离页回读、导出防覆盖并删除本机副本");
  await page.evaluate(() => {
    const root = document.querySelector(".app");
    for (const [name, top, privateText] of [
      ["SHOWN", 25, false],
      ["SCROLLED", 9000, false],
      ["BLOCKED", 45, true],
    ]) {
      const node = document.createElement("span");
      node.textContent = name;
      node.style.cssText = "position:fixed;left:40px;top:" + top + "px";
      if (privateText) node.dataset.private = "true";
      root.prepend(node);
    }
  });
  for (const [key, target] of [
    ["发送到智能伙伴", "partner"],
    ["发送到新聊天", "new:"],
  ]) {
    await app.evaluate(
      ({ BrowserWindow }, key) =>
        BrowserWindow.getAllWindows()[0].webContents.send("hub:event", {
          kind: "navigate",
          id: "desk:key:" + key,
        }),
      key,
    );
    const sheet = page.locator("dialog[open]");
    await sheet.getByLabel("快照加入目标").waitFor();
    assert.equal(await sheet.getByLabel("快照加入目标").inputValue(), target);
    const text = await sheet.locator("pre").allInnerTexts();
    assert.equal(text.length, 2);
    assert(text[0].includes("SHOWN"));
    assert(text[1].includes("SCROLLED"));
    assert(!text.join("").includes("BLOCKED"));
    assert(!(await sheet.getByLabel("附加可见文本").isChecked()));
    assert(!(await sheet.getByLabel("附加屏外文本").isChecked()));
    await btn("剔除屏外文本", sheet).click();
    assert.equal(await sheet.locator("pre").count(), 1);
    await btn("取消", sheet).click();
    await sheet.waitFor({ state: "hidden" });
  }
  await change({
    snapshotEnabled: false,
    preferenceDrafts: { smooth: true, spelling: true, translucent: false, icon: "默认" },
  });
  await page.waitForFunction(
    () =>
      document.documentElement.dataset.glass === "false" &&
      document.documentElement.dataset.fontSmoothing === "antialiased",
  );
  const last = await inspect();
  assert(last.spelling);
  assert.deepEqual(errors, []);
  console.log("✓ 热键导航事件路由至新聊天和伙伴，窗口与屏外文字按范围剔除、取消和释放");
} finally {
  if (app) await app.close().catch(() => app.process().kill());
  rmSync(root, { recursive: true, force: true });
}
