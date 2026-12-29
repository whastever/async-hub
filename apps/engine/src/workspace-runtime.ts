import { execFile } from "node:child_process";
import { realpathSync, statSync, accessSync, constants } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import {
  Problem,
  redact,
  type RuntimeCommand,
  type InstalledRuntime,
  type RuntimeResult,
} from "../../../packages/protocol/src";
import { profileTarget } from "./host-profile";
import type { Store } from "./store";
import type { CodexAccounts } from "./codex-accounts";
/** 登记已安装的本机解释器，系统升级或换盘后必须重新选择。 */
function stamp(path: string) {
  if (!isAbsolute(path) || realpathSync(path) !== path)
    throw new Problem("请重新选择真实路径");
  const st = statSync(path, { bigint: true });
  if (!st.isFile()) throw new Problem("请选择可执行文件");
  accessSync(path, constants.X_OK);
  return [st.dev, st.ino, st.size, st.mtimeNs].join("/");
}
/** 只向解释器传入版本查询或用户本次确认的源码。失败不覆盖上次登记。 */
export async function runtimes(
  db: Store,
  accounts: CodexAccounts,
  m: RuntimeCommand,
  authorization?: string,
): Promise<RuntimeResult> {
  const { key } = profileTarget(accounts, m.host),
    kind = "host:runtime:" + key,
    a = m.action;
  const items = db.records<InstalledRuntime>(kind).map((item) => {
    try {
      return { ...item, valid: stamp(item.path) === item.stamp };
    } catch {
      return { ...item, valid: false };
    }
  });
  if (a.kind === "inspect") return { items };
  const prior = items.find((r) => r.runtime === a.runtime);
  if (a.kind === "disable") {
    db.dropRecord(kind, a.runtime);
    return { items: items.filter((i) => i.runtime !== a.runtime) };
  }
  const python = a.runtime === "Python",
    install = a.kind === "install";
  const path = install ? authorization : prior?.path;
  if (
    !path ||
    (!install &&
      (authorization !== "confirmed-runtime" ||
        !prior?.valid ||
        prior.stamp !== a.stamp))
  )
    throw new Problem("未授权或程序已变化");
  if (
    !(
      python ? /^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i : /^node(?:\.exe)?$/i
    ).test(basename(path))
  )
    throw new Problem("文件名与所选解释器不符");
  try {
    const st = stamp(path);
    const args = install
      ? ["--version"]
      : python
        ? ["-I", "-c", a.code]
        : ["-e", a.code];
    const result = await promisify(execFile)(path, args, {
      cwd: tmpdir(),
      windowsHide: true,
      timeout: install ? 5000 : 30000,
      maxBuffer: 131072,
      env: { LANG: "en_US.UTF-8", SystemRoot: process.env.SystemRoot },
    });
    if (stamp(path) !== st || key !== profileTarget(accounts, m.host).key)
      throw Error();
    if (!install)
      return {
        items,
        output:
          redact(result.stdout + "\n" + result.stderr).trim() || "执行完成",
      };
    const version = result.stdout.trim();
    if (!(python ? /^Python 3\.\d+\.\d+$/ : /^v\d+\.\d+\.\d+$/).test(version))
      throw Error();
    const next = { runtime: a.runtime, path, stamp: st, version, valid: true };
    db.putRecord(kind, a.runtime, next);
    return { items: [...items.filter((i) => i.runtime !== a.runtime), next] };
  } catch {
    throw new Problem(
      install
        ? "登记失败，保留原登记。请检查版本和文件权限。"
        : "执行失败、超时或输出过大，请核对本机解释器。",
    );
  }
}
