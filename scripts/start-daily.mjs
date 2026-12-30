import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { build } from "electron-vite";
import { clearLaunchOverrides, desktopBuild } from "./desktop-build.mjs";

/** 始终用本工作区安装的编译工具。打包器在独立目录内运行，禁止写回项目 release。 */
function pack(stage) {
  const mac = process.platform === "darwin";
  const output = join(stage, "package");
  const electron = resolve("node_modules/electron");
  const { version } = JSON.parse(readFileSync(join(electron, "package.json"), "utf8"));
  execFileSync(
    process.execPath,
    [
      resolve("node_modules/electron-builder/cli.js"),
      mac ? "--mac" : "--win",
      "--dir",
      "--publish",
      "never",
      "--config",
      resolve("electron-builder.yml"),
      "-c.electronVersion=" + version,
      "-c.electronDist=" + join(electron, "dist"),
      "-c.directories.output=" + output,
    ],
    { cwd: stage, stdio: "inherit" },
  );
  // 打包器会在目标下另建图标中间目录。只接受本次产物中实际含可执行程序的目录。
  const binary = mac ? "Orbit.app/Contents/MacOS/Orbit" : "Orbit.exe";
  const folders = readdirSync(output, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && existsSync(join(output, entry.name, binary)),
  );
  if (folders.length !== 1) throw Error("无法确定本次日用应用包的位置");
  const folder = join(output, folders[0].name);
  if (!mac) return join(folder, "Orbit.exe");
  const bundle = join(folder, "Orbit.app");
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  return join(bundle, "Contents", "MacOS", "Orbit");
}

/** 类型检查、生产构建和本机打包全部完成后才允许切换日用进程。 */
export async function buildDaily() {
  execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "--noEmit"], {
    stdio: "inherit",
  });
  const { stage, config, cleanup } = desktopBuild(false);
  try {
    await build(config);
    const packaged = process.platform === "darwin" || process.platform === "win32";
    return {
      stage,
      cleanup,
      executable: packaged ? pack(stage) : resolve("node_modules/electron/dist/electron"),
      args: packaged ? [] : [stage],
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// 仅带 --orbit-daily-launch 的进程可返回此冲突码，与桌面主进程的单实例分支对应。
const dailyLockBusy = 75;

/** 旧实例仍持有日用锁时复用本次构建，避免把唤起旧窗口误报为更新成功。 */
export async function startDaily(output, start, retry) {
  try {
    for (;;) {
      const code = await start(output);
      if (code === 0) return;
      if (code !== dailyLockBusy) throw Error("日用版异常退出，退出状态 " + code);
      if (!(await retry())) {
        console.log("已取消启动本次构建。");
        return;
      }
    }
  } finally {
    output.cleanup();
  }
}

/** 只有当前进程结束后才回收应用包，不能在启动完成后立即删除延迟加载的资源。 */
async function run({ executable, args, stage }) {
  const child = spawn(executable, [...args, "--orbit-daily-launch"], {
    cwd: stage,
    stdio: "inherit",
  });
  const [code, signal] = await once(child, "exit");
  return code ?? signal;
}

/** 不向未知进程发信号。旧版可先保存草稿和等待任务完成，随后从托盘正常退出。 */
async function retryAfterQuit() {
  const hint = "旧日用版仍在运行。请保存工作并从托盘退出 Orbit，保留 Orbit Dev。";
  if (!process.stdin.isTTY) throw Error(hint + "退出后请重新执行 pnpm start:daily。");
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await input.question(hint + "\n按回车启动已构建的新版，输入 q 取消。");
    return !answer.trim();
  } finally {
    input.close();
  }
}

/** 命令只接受工作区源码，不允许通过启动参数或开发服务器变更日用身份。 */
async function main() {
  if (process.argv.length !== 2) throw Error("pnpm start:daily 不接受额外启动参数");
  clearLaunchOverrides();
  console.log("正在独立构建 Orbit 日用版…");
  const output = await buildDaily();
  console.log("日用版已构建，正在启动 Orbit…");
  await startDaily(output, run, retryAfterQuit);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
