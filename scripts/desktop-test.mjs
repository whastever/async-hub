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
  cert,
  systemVault = false,
} = {}) {
  // 只接受父目录，强制为每组测试创建新配置，避免与运行中的应用争用单实例锁。
  const profile = realpathSync(mkdtempSync(join(parent, "hub-desktop-")));
  const testKey = randomUUID();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  if (cert) env.NODE_EXTRA_CA_CERTS = cert;
  const preload = fileURLToPath(
    new URL("./desktop-window.cjs", import.meta.url),
  );
  // 安装包不经过 Electron 默认应用的 -r 加载器，必须先用已有登录入口阻止主窗口弹出。
  const args = [
    ...(executablePath ? ["--login-start"] : ["-r", preload, resolve(".")]),
    "--user-data-dir=" + profile,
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
  async function secondLaunch(app) {
    // Windows 的 Playwright 可能通过命令解释器启动，直接使用实例的 Electron 路径。
    const binary = await app.evaluate(() => process.execPath);
    const child = spawn(binary, args, {
      env,
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      const [code] = await once(child, "exit", {
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(code, 0);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
    }
    assert.equal(
      await app.evaluate(
        ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
      ),
      1,
    );
  }
  return { profile, launch, secondLaunch };
}
