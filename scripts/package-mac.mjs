import {
  mkdtempSync,
  copyFileSync,
  readdirSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
// iCloud 会给 .app 内的文件附加 Finder 元数据。仅把签名与制镜放到系统临时目录。
const staging = mkdtempSync(join(tmpdir(), "async-hub-sign-"));
try {
  const args = [
    "--mac",
    "--publish",
    "never",
    "-c.directories.output=" + staging,
    ...process.argv.slice(2),
  ];
  const out = spawnSync("electron-builder", args, { stdio: "inherit" });
  if (out.error) throw out.error;
  if (out.status !== 0) throw Error("macOS 打包失败");
  mkdirSync("release", { recursive: true });
  const artifacts = readdirSync(staging).filter((file) =>
    /\.dmg(\.blockmap)?$/.test(file),
  );
  if (!artifacts.some((p) => p.endsWith(".dmg")))
    throw Error("没有生成磁盘映像");
  for (const file of artifacts)
    copyFileSync(join(staging, file), join("release", file));
  console.log("macOS 打包完成", artifacts);
} finally {
  // 只删除本次创建的临时工作区。
  rmSync(staging, { recursive: true, force: true });
}
