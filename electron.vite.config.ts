import { defineConfig } from "electron-vite";
import tailwind from "@tailwindcss/vite";
import { resolve } from "node:path";
import { noticesPlugin } from "./scripts/third-party";
/** 打包共享依赖，发布时不依赖全局 Node、pnpm 或开发目录。 */
const output = {
  format: "cjs" as const,
  entryFileNames: "[name].cjs",
  chunkFileNames: "chunks/[name]-[hash].cjs",
};
/** 与 tsconfig 的路径保持一致，三个进程均从工作区源码打包协议。 */
const alias = { "@orbit/protocol": resolve("packages/protocol/src") };
export default defineConfig({
  main: {
    resolve: { alias },
    build: {
      externalizeDeps: false,
      rollupOptions: {
        input: {
          index: resolve("apps/desktop/src/main/index.ts"),
          engine: resolve("apps/engine/src/worker.ts"),
        },
        output,
      },
    },
  },
  preload: {
    resolve: { alias },
    build: {
      externalizeDeps: false,
      rollupOptions: {
        input: { index: resolve("apps/desktop/src/preload/index.ts") },
        output,
      },
    },
  },
  renderer: {
    resolve: { alias },
    worker: { format: "es" },
    root: "apps/desktop/src/renderer",
    plugins: [tailwind(), noticesPlugin()],
    build: {
      rollupOptions: { input: resolve("apps/desktop/src/renderer/index.html") },
    },
  },
});
