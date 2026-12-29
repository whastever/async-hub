import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, sep, dirname } from "node:path";
import { Problem } from "../../../packages/protocol/src";
import { identity } from "./project-folders";
import type { Store } from "./store";
/** 项目外会话只在明确选择后绑定新目录，已关联的会话不迁移。 */
export function standalone(
  db: Store,
  action: "read" | "apply" | "reset",
  ticket?: string,
) {
  if (action === "apply") {
    const [parent, expected] = JSON.parse(ticket ?? "[]");
    if (
      typeof parent !== "string" ||
      !isAbsolute(parent) ||
      identity(parent) !== expected
    )
      throw new Problem("请重新选择聊天文件夹");
    const real = realpathSync(parent);
    if (
      real.split(sep).some((v) => /^\.(git|codex|aws|ssh|gnupg)$/i.test(v)) ||
      real.startsWith(dirname(dirname(db.codexRoot())) + sep)
    )
      throw new Problem("不能选择凭据或应用数据目录");
    const path = join(real, "Orbit Chats");
    const last = db.record<{ path: string; stamp: string }>(
      "standalone-root",
      "current",
    );
    if (last?.path === path && last.stamp === identity(path)) return path;
    if (lstatSync(path, { throwIfNoEntry: false })) {
      const stamp = db.record<string>("standalone-allowed", path);
      if (!stamp || stamp !== identity(path))
        throw new Problem("请使用没有同名 Orbit Chats 的目录");
    } else {
      if (identity(parent) !== expected)
        throw new Problem("目录已变化，请重新选择");
      mkdirSync(path, { mode: 0o700 });
    }
    const stamp = identity(path);
    db.putRecord("standalone-allowed", path, stamp);
    db.putRecord("standalone-root", "current", { path, stamp });
  } else if (action === "reset") db.dropRecord("standalone-root", "current");
  return db.record<{ path: string }>("standalone-root", "current")?.path ?? "";
}
