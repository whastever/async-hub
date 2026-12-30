import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "electron-vite";
import { clearLaunchOverrides, desktopBuild } from "./desktop-build.mjs";

/** 每次启动只构建自己的应用包和 Vite 缓存。稳定的用户数据由 Electron 单独选择。 */
export function isolatedBuild() {
  const output = desktopBuild(true);
  process.once("exit", output.cleanup);
  return output;
}

/** 保留 electron-vite 的监听与热更新，拒绝继承其他启动器传入的路径和调试参数。 */
async function launch() {
  if (process.argv.length !== 2) throw Error("pnpm dev:isolated 使用固定开发目录，不接受额外参数");
  clearLaunchOverrides();
  const { stage, config } = isolatedBuild();
  process.env.ELECTRON_ENTRY = stage;
  // 日用源码入口默认使用 5173。为开发页优先分配独立回环来源，避免因启动次序改变本地存储。
  await createServer(
    {
      ...config,
      server: { host: "127.0.0.1", port: 5174 },
      build: { ...config.build, watch: {} },
    },
    {},
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await launch();
