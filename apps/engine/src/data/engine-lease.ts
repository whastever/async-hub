import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  verifyDevelopment,
  type DevelopmentProfile,
} from "@orbit/protocol/data/development-profile";
import { DevelopmentProfileError } from "./development-store";

/** 单独区分写入权冲突，禁止通过反复启动和过期时间抢占。 */
export class EngineLeaseError extends Error {}

/** 仅持有空旁库上的 SQLite 排他锁，不占用业务库事务。异常退出时由操作系统释放，不根据文件年龄删锁。 */
export function acquireEngineLease(
  file: string,
  development?: Pick<DevelopmentProfile, "root" | "id">,
) {
  if (development) {
    try {
      if (
        !development.id ||
        verifyDevelopment(development.root, development.id).database !== file
      )
        throw Error();
    } catch {
      throw new DevelopmentProfileError("引擎写入锁与当前开发身份不符");
    }
  }
  const path = file + ".writer";
  let lock: DatabaseSync | undefined;
  try {
    // 不修改已有非空文件。空库从不写入任何表、日志或用户信息。
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1 || st.size !== 0)) throw Error();
    for (const suffix of ["-wal", "-shm", "-journal"])
      if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw Error();
    lock = new DatabaseSync(path);
    // 即使空事务，SQLite 默认也会创建回滚日志。空旁库永不提交，单独使用内存日志，
    // 避免被强制结束后遗留文件妨碍下次启动。业务库继续使用原来的 WAL 设置。
    lock.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    return lock;
  } catch {
    lock?.close();
    throw new EngineLeaseError("无法独占当前数据目录的引擎写入权");
  }
}
