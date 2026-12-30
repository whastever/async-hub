import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** 只生成独立启动所需的最小包清单。引擎、预加载、界面、资源与缓存共用本轮临时根。 */
export function desktopBuild(development) {
  const prefix = development ? "orbit-dev-build-" : "orbit-daily-build-";
  const stage = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  /** 只回收本次申请的目录，不遍历旧构建或应用数据。 */
  const cleanup = () => rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  try {
    const { name, main, version, description, author, license } = JSON.parse(
      readFileSync("package.json", "utf8"),
    );
    const identity = development
      ? { name: "orbit-development", productName: "Orbit Dev" }
      : { name, productName: "Orbit" };
    writeFileSync(
      join(stage, "package.json"),
      JSON.stringify({
        ...identity,
        main,
        version,
        description,
        author,
        license,
      }),
    );
    for (const script of ["icons.mjs", "mac-permission.mjs"]) {
      execFileSync(process.execPath, [resolve("scripts", script)], {
        cwd: stage,
        stdio: "inherit",
      });
    }
    return {
      stage,
      cleanup,
      config: {
        // 只有独立开发构建切换身份，日用包复用标准构建的目录与凭据规则。
        define: { __ORBIT_ISOLATED__: JSON.stringify(development) },
        cacheDir: join(stage, "cache"),
        build: { outDir: join(stage, "out"), emptyOutDir: false },
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** 避免继承其他 Electron 启动器的参数、调试端口或渲染服务。 */
export function clearLaunchOverrides() {
  for (const key of [
    "ELECTRON_RUN_AS_NODE",
    "ELECTRON_CLI_ARGS",
    "ELECTRON_RENDERER_URL",
    "ELECTRON_LOG_FILE",
    "CHROME_LOG_FILE",
    "NO_SANDBOX",
    "NODE_OPTIONS",
    "REMOTE_DEBUGGING_PORT",
    "V8_INSPECTOR_PORT",
    "V8_INSPECTOR_BRK_PORT",
  ])
    delete process.env[key];
}
