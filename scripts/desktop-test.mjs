import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";
import installTestWindows from "./desktop-window.cjs";

/** 用本轮临时密钥模拟系统凭据，避免后台测试触发钥匙串授权弹窗。 */
function mockVault({ safeStorage }, password) {
  const crypto = process.getBuiltinModule("node:crypto");
  const key = crypto.createHash("sha256").update(password).digest();
  // 只替换本次 Playwright 启动的临时进程中的凭据服务，不修改分发的程序。
  Object.defineProperties(safeStorage, {
    getSelectedStorageBackend: { value: () => "gnome_libsecret" },
    isAsyncEncryptionAvailable: { value: async () => true },
    encryptStringAsync: {
      value: async (value) => {
        const iv = crypto.randomBytes(12),
          cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        const data = Buffer.concat([
          cipher.update(value, "utf8"),
          cipher.final(),
        ]);
        return Buffer.concat([iv, cipher.getAuthTag(), data]);
      },
    },
    decryptStringAsync: {
      value: async (blob) => {
        const cipher = crypto.createDecipheriv(
          "aes-256-gcm",
          key,
          blob.subarray(0, 12),
        );
        cipher.setAuthTag(blob.subarray(12, 28));
        return {
          result: Buffer.concat([
            cipher.update(blob.subarray(28)),
            cipher.final(),
          ]).toString("utf8"),
        };
      },
    },
  });
}

/** 为首次启动、重启和单实例唤起共用同一临时目录和后台窗口策略。 */
export function desktopTest({
  parent = tmpdir(),
  executablePath,
  isolatedEntry,
  isolatedRenderer,
  cert,
  systemVault = false,
} = {}) {
  // 只接受父目录，强制为每组测试创建新配置，避免与运行中的应用争用单实例锁。
  if (executablePath && isolatedEntry) throw Error("独立开发入口只用于本地测试构建");
  const root = realpathSync(mkdtempSync(join(parent, "hub-desktop-")));
  const testKey = randomUUID();
  const options = { root, executablePath, systemVault, cert, testKey };
  if (!isolatedEntry) return instance({ ...options, profile: root });
  // 共享同一临时 appData 和底层模拟密钥，强制两套构建亲自选择身份、目录和锁。
  return {
    ...instance({ ...options, profile: join(root, "orbit-development", "profile"), entry: isolatedEntry, isolatedRenderer }),
    daily: instance({ ...options, profile: join(root, "async-hub"), entry: "." }),
  };
}

/** 同一组启动及第二实例参数仅来自本次临时目录，外部不能指定已有数据目录。 */
function instance({ root, profile, entry, isolatedRenderer, testKey, executablePath, cert, systemVault }) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  if (isolatedRenderer) {
    if (!/^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}\/?$/.test(isolatedRenderer))
      throw Error("桌面测试只接受当前 Vite 的回环地址");
    env.ELECTRON_RENDERER_URL = isolatedRenderer;
  }
  delete env.HUB_TEST_APP_DATA;
  for (const key of Object.keys(env))
    if (/^(?:CODEX_|OPENAI_)/i.test(key)) delete env[key];
  env.CODEX_HOME = join(root, "test-codex");
  if (entry) env.HUB_TEST_APP_DATA = root;
  if (cert) env.NODE_EXTRA_CA_CERTS = cert;
  const preload = fileURLToPath(
    new URL("./desktop-window.cjs", import.meta.url),
  );
  // 安装包不经过 Electron 默认应用的 -r 加载器，必须先用已有登录入口阻止主窗口弹出。
  const args = [
    ...(executablePath ? ["--login-start"] : ["-r", preload, resolve(entry ?? ".")]),
    "--user-data-dir=" + root,
  ];

  /** 校验实例和用户目录，安装包先接管窗口再触发应用内部的打开逻辑。 */
  async function launch(login = false) {
    const app = await electron.launch({
      args: login && !executablePath ? [...args, "--login-start"] : args,
      env,
      executablePath,
      timeout: 25000,
    });
    try {
      const info = await app.evaluate(({ app }) => ({
        dir: app.getPath("userData"),
        pack: app.isPackaged,
      }));
      assert.equal(realpathSync(info.dir), profile);
      assert.equal(info.pack, Boolean(executablePath));
      if (executablePath) await app.evaluate(installTestWindows);
      if (!systemVault) {
        await app.evaluate(mockVault, testKey);
        console.log("测试替身 · 临时凭据服务");
      }
      if (executablePath && !login)
        await app.evaluate(async ({ app }) => {
          await app.whenReady();
          app.emit("activate");
        });
      return app;
    } catch (error) {
      await app.close().catch(() => app.process().kill());
      throw error;
    }
  }

  /** 真实启动第二个进程，确保它只唤起同一测试目录的已有实例。 */
  async function secondLaunch(app, daily = false) {
    // Windows 的 Playwright 可能通过命令解释器启动，直接使用实例的 Electron 路径。
    const binary = await app.evaluate(() => process.execPath);
    const child = spawn(binary, daily ? [...args, "--orbit-daily-launch"] : args, {
      env,
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      const [code] = await once(child, "exit", {
        signal: AbortSignal.timeout(15000),
      });
      // start:daily 必须能区分旧包仍占用日用锁和新包已正常运行、退出。
      assert.equal(code, daily ? 75 : 0);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
    }
    assert.equal(
      await app.evaluate(
        ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
      ),
      1,
    );
    return child.exitCode;
  }
  return { profile, launch, secondLaunch };
}
