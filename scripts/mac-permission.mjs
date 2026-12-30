import "./mac-patch.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// 开发时使用随 Node 安装的 Node-API 头文件。签名时作为 macOS 专用资源，Windows 不带入该二进制。
if (process.platform === "darwin") {
  const include = resolve(dirname(process.execPath), "../include/node");
  if (!existsSync(resolve(include, "node_api.h")))
    throw Error("请安装带 Node-API 头文件的 Node.js");
  mkdirSync("resources", { recursive: true });
  execFileSync(
    "xcrun",
    [
      "clang++",
      "-std=c++17",
      "-fobjc-arc",
      "-I" + include,
      "-arch",
      process.arch === "arm64" ? "arm64" : "x86_64",
      "-mmacosx-version-min=12.0",
      "-framework",
      "Foundation",
      "-framework",
      "UserNotifications",
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      fileURLToPath(new URL("../apps/desktop/src/main/system/notifications.mm", import.meta.url)),
      "-o",
      "resources/notifications.node",
    ],
    { stdio: "inherit" },
  );
}

// 单独构建语音模块，未选择听写时不加载语音和音频框架。
if (process.platform === "darwin") {
  const include = resolve(dirname(process.execPath), "../include/node");
  execFileSync(
    "xcrun",
    [
      "clang++",
      "-std=c++17",
      "-fobjc-arc",
      "-I" + include,
      "-arch",
      process.arch === "arm64" ? "arm64" : "x86_64",
      "-mmacosx-version-min=12.0",
      "-framework",
      "Foundation",
      "-framework",
      "AVFoundation",
      "-framework",
      "Speech",
      ...["AppKit","AudioToolbox","CoreMedia","CoreGraphics","CoreAudio","ScreenCaptureKit"].flatMap(name=>["-framework",name]),
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      fileURLToPath(new URL("../apps/desktop/src/main/voice/dictation.mm", import.meta.url)),
      "-o",
      "resources/dictation.node",
    ],
    { stdio: "inherit" },
  );
}
