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
export default defineConfig({
  main: {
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
    build: {
      externalizeDeps: false,
      rollupOptions: {
        input: { index: resolve("apps/desktop/src/preload/index.ts") },
        output,
      },
    },
  },
  renderer: {
    worker: { format: "es" },
    root: "apps/desktop/src/renderer",
    plugins: [tailwind(), noticesPlugin()],
    build: {
      rollupOptions: { input: resolve("apps/desktop/src/renderer/index.html") },
    },
  },
});
