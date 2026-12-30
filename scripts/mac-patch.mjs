import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
// 和通知模块一样使用本机 Node-API 头文件。构建过程不启动任何项目测试或脚本。
if (process.platform === "darwin") {
  mkdirSync("resources", { recursive: true });
  execFileSync(
    "xcrun",
    [
      "clang++",
      "-std=c++17",
      "-I" + resolve(dirname(process.execPath), "../include/node"),
      "-arch",
      process.arch === "arm64" ? "arm64" : "x86_64",
      "-mmacosx-version-min=12.0",
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      fileURLToPath(new URL("../apps/engine/src/patches/patch-mac.cc", import.meta.url)),
      "-o",
      "resources/patch.node",
    ],
    { stdio: "inherit" },
  );
}
