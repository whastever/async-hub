import { lstat, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { DirectoryUsage } from "../../../packages/protocol/src";
import { identity } from "./project-folders";

// 只在用户打开存储面板时按需统计，限制大依赖目录耗时；不读取任何文件内容。
export type ScanBudget = { left: number; until: number;
  // 同一统计跨多个授权目录时，把硬链接分组交给上级去重，不向界面暴露设备或文件编号。
  linked?:(root:string,key:string,bytes:number)=>void;
};
/** 只统计确认过身份的目录，排除软链、其他挂载点和同一目录内的重复硬链接。 */
export async function directoryUsage(path: string, stamp: string, budget: ScanBudget) {
  const result: DirectoryUsage = { bytes: 0, files: 0, media: 0 };
  const dirs = [{ path, media: false }];
  const linked = new Set<string>();
  try {
    if (identity(path) !== stamp) return;
    const volume = (await lstat(path)).dev;
    while (dirs.length) {
      const dir = dirs.pop()!;
      if ((await realpath(dir.path)) !== dir.path || identity(path) !== stamp) return;
      const handle = await opendir(dir.path);
      for await (const file of handle) {
        if (--budget.left < 0 || Date.now() > budget.until) return { ...result, incomplete: true };
        const child = join(dir.path, file.name);
        if (file.isSymbolicLink()) continue;
        try {
          const info = await lstat(child);
          if (info.dev !== volume || info.isSymbolicLink()) continue;
          if (info.isDirectory()) {
            dirs.push({
              path: child,
              media: dir.media || file.name === "attachments" || file.name === "images",
            });
          } else if (info.isFile()) {
            if (info.nlink > 1) {
              const key = info.dev + ":" + info.ino;
              if (linked.has(key)) continue;
              linked.add(key);
              budget.linked?.(path,key,info.size);
            }
            result.files++;
            result.bytes += info.size;
            if (dir.media) result.media += info.size;
          }
        } catch {
          result.incomplete = true;
        }
      }
    }
    if (identity(path) === stamp) return result;
  } catch {
    // 包括外置卷离线或统计途中被替换，不能用零值冒充空目录。
  }
}
