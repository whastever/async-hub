import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Problem, type Repository } from "@orbit/protocol";
import type { Store } from "../store";
import {identity} from "../development/project-folders";
import {fingerprint} from "../agent/agent-access";
const execute = promisify(execFile);
/** 仅在用户选择的目录运行固定只读 Git 子命令，不刷新索引、不拉取远端。 */
async function git(path: string, args: string[]) {
  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
  };
  const { stdout } = await execute(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "--no-optional-locks",
      ...args,
    ],
    {
      env,
      cwd: path,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    },
  );
  return stdout;
}
/** 目录替换为符号链接时要求重新选择，避免将旧授权指向别处。 */
export async function validDirectory(path: string) {
  const current = await realpath(path).catch(() => "");
  if (!current || current !== path || !(await stat(path)).isDirectory())
    throw new Problem("目录失效，请重新选择");
  return current;
}
/** 读取当前分支、本地跟踪引用和工作树差异，未配置上游不按零处理。 */
export async function inspectRepository(
  path: string,
  id: string = randomUUID(),
): Promise<Repository> {
  const repo: Repository = {
    id,
    name: basename(path),
    path,
    time: Date.now(),
    branch: "未知",
    upstream: "",
    sha: "",
    files: [],
    submodules: [],
  };
  try {
    await validDirectory(path);
    repo.directory=fingerprint(identity(path));
    if (
      (await realpath(
        (await git(path, ["rev-parse", "--show-toplevel"])).trim(),
      )) !== path
    )
      throw new Error();
    const lines = (
      await git(path, [
        "status",
        "--porcelain=v2",
        "--branch",
        "--ignore-submodules=none",
        "-z",
      ])
    ).split("\0");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      if (line.startsWith("# branch.head ")) repo.branch = line.slice(14);
      else if (line.startsWith("# branch.oid ")) repo.sha = line.slice(13);
      else if (line.startsWith("# branch.upstream "))
        repo.upstream = line.slice(18);
      else if (line.startsWith("# branch.ab ")) {
        const m = line.match(/\+(\d+) -(\d+)/);
        if (m) {
          repo.ahead = Number(m[1]);
          repo.behind = Number(m[2]);
        }
      } else if (!line.startsWith("#")) {
        const file = line
          .split(" ")
          .slice(
            line[0] === "?"
              ? 1
              : line[0] === "1"
                ? 8
                : line[0] === "2"
                  ? 9
                  : 10,
          )
          .join(" ");
        repo.files.push(file);
        if (/^([12]|u) .. S/.test(line))
          repo.submodules.push(file + " · 指针或工作树有差异");
        if (line[0] === "2") i++;
      }
    }
    const fetchPath = (
      await git(path, ["rev-parse", "--git-path", "FETCH_HEAD"])
    ).trim();
    repo.fetched = (await stat(resolve(path, fetchPath)).catch(() => null))
      ?.mtimeMs;
    for (const row of (await git(path, ["ls-files", "--stage", "-z"])).split(
      "\0",
    )) {
      if (!row.startsWith("160000 ")) continue;
      const file = row.slice(row.indexOf("\t") + 1);
      if (!repo.submodules.some((s) => s.startsWith(file + " · ")))
        repo.submodules.push(
          file + " · 索引 " + row.split(" ")[1].slice(0, 10),
        );
    }
  } catch {
    repo.error = "未能读取 Git 状态，请核对目录与 Git 可用性";
  }
  return repo;
}
/** 限定用户所选根目录，跳过符号链接、依赖和输出目录。 */
export async function selectRepositories(db: Store, root: string) {
  const result: Repository[] = [],
    pending = [await realpath(root)],
    seen = new Map(db.records<Repository>("repo").map((x) => [x.path, x.id]));
  let checked = 0;
  while (pending.length) {
    const path = pending.shift()!;
    if (++checked > 5000 || result.length > 200)
      throw new Problem("目录过大，请缩小选择范围");
    const entries = await readdir(path, { withFileTypes: true }).catch(
      () => [],
    );
    const repo = entries.some((x) => x.name === ".git" && !x.isSymbolicLink());
    if (repo) {
      const info = await inspectRepository(path, seen.get(path));
      result.push(info);
      // 仓库内部仅继续检查已登记子模块，不遍历所有源文件。
      for (const item of info.submodules) {
        const child = join(path, item.split(" · ")[0]);
        if (
          child.startsWith(
            path + (process.platform === "win32" ? "\\" : "/"),
          ) &&
          (await lstat(child).catch(() => null))?.isDirectory() &&
          (await realpath(child)) === child
        )
          pending.push(child);
      }
    } else
      for (const child of entries)
        if (
          child.isDirectory() &&
          !child.name.startsWith(".") &&
          ![
            "node_modules",
            "out",
            "dist",
            "target",
            "build",
            "vendor",
          ].includes(child.name)
        )
          pending.push(join(path, child.name));
  }
  if (!result.length) throw new Problem("所选目录未找到 Git 仓库");
  db.tx(() => {
    for (const x of result) db.putRecord("repo", x.id, x);
  });
  return result;
}
/** 只从已登记编号解析本机路径。 */
export function repository(db: Store, id: string) {
  const repo = db.record<Repository>("repo", id);
  if (!repo) throw new Problem("请重新关联本地仓库");
  return repo;
}

/** 本机显式选择后才查当前分支的作者提交。邮箱仅参与本机比对，不进入返回结果。 */
export async function authored(repo: Repository, from: number, to: number) {
  const path = await validDirectory(repo.path);
  const email = (await git(path, ["config", "--get", "user.email"])).trim();
  if (
    !email ||
    (await realpath(
      (await git(path, ["rev-parse", "--show-toplevel"])).trim(),
    )) !== path
  )
    throw new Problem("请核对 Git 账号和目录");
  const rows = await git(path, [
    "log",
    "--no-show-signature",
    "-n",
    "1001",
    "--since=@" + Math.floor(from / 1000),
    "--until=@" + Math.floor(to / 1000),
    "--format=%H%x00%ae%x00%ct%x00%s",
    "HEAD",
    "--",
  ]);
  const entries = rows.split("\n").filter(Boolean);
  return {
    truncated: entries.length > 1000,
    items: entries
      .slice(0, 1000)
      .map((line) => line.split("\0"))
      .filter(
        ([, author, at]) =>
          author === email &&
          Number(at) * 1000 >= from &&
          Number(at) * 1000 < to,
      )
      .map(([sha, , at, title]) => ({ sha, time: Number(at) * 1000, title })),
  };
}
