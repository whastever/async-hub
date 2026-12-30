import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  Problem,
  redact,
  serviceSpec,
  type ServiceSpec,
  type ServiceStatus,
} from "@orbit/protocol";
type Child = { process: ChildProcess; port: number; status: ServiceStatus };
type Confirmation = (summary: string) => Promise<boolean>;
/** 仅读取已选仓库根目录中的普通清单。允许的脚本名称不能作为参数或命令行片段。 */
export async function scripts(path: string) {
  const file = join(path, "package.json");
  try {
    const info = await stat(file);
    if (
      !info.isFile() ||
      info.size > 1024 * 1024 ||
      (await realpath(file)) !== file
    )
      throw Error();
    const manifest = JSON.parse(await readFile(file, "utf8"));
    return Object.entries(manifest.scripts ?? {}).flatMap(([name, value]) =>
      serviceSpec.shape.script.safeParse(name).success &&
      typeof value === "string"
        ? [{ name, command: redact(value) }]
        : [],
    );
  } catch {
    throw new Problem("仓库根目录缺少可读取的 package.json");
  }
}
/** 仅探测监听冲突，不会尝试终止占用者。 */
export async function inspectPort(port: number) {
  // macOS 通配地址可能与指定接口共存，先检查两种回环地址，再核对通配监听。
  for (const host of ["127.0.0.1", "::1", "0.0.0.0", "::"]) {
    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.once("error", (err: NodeJS.ErrnoException) => {
        if (
          host.includes(":") &&
          ["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(err.code ?? "")
        )
          return resolve();
        reject(new Problem("端口已占用或不允许监听，请更换端口"));
      });
      server.listen({ port, host, exclusive: true }, () =>
        server.close(() => resolve()),
      );
    });
  }
}
/** 仅停止本次会话创建且仍在跟踪的子进程组。 */
function signal(child: ChildProcess, force = false) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  if (process.platform === "win32") {
    spawn(
      "taskkill.exe",
      ["/pid", String(child.pid), "/t", ...(force ? ["/f"] : [])],
      { stdio: "ignore", windowsHide: true },
    ).once("error", () => {});
  } else {
    try {
      process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
    } catch {
      /* 已自行结束。 */
    }
  }
}
/** 主进程管理本次启动实例，进程标识与输出只在内存中保留。 */
export class LocalServices {
  private running = new Map<string, Child>();
  private state = new Map<string, ServiceStatus>();
  private pending = new Set<string>();
  private closing = false;
  /** 状态变动不携带日志内容。 */
  constructor(private refresh: () => void) {}
  /** 退出、重启与编辑时检查执行归属。 */
  inUse(id: string) {
    return this.pending.has(id) || this.running.has(id);
  }
  /** 明确查看时才传递近期脱敏行。 */
  list() {
    return [...this.state.values()];
  }
  /** 编辑或删除结束的配置后，不将旧目录的输出关联到新配置。 */
  async change<T>(id: string, save: () => Promise<T>) {
    if (this.inUse(id)) throw new Problem("请先停止此实例");
    this.pending.add(id);
    try {
      const result = await save();
      this.state.delete(id);
      return result;
    } finally {
      this.pending.delete(id);
    }
  }
  /** 启动前核对目录、具体脚本和占用状态。确认期间变化时重新选择。 */
  async start(path: string, spec: ServiceSpec, confirm: Confirmation) {
    const { id, port, manager, script } = serviceSpec.parse(spec);
    if (this.inUse(id)) throw new Problem("服务已在运行或等待确认");
    this.pending.add(id);
    try {
      const entries = await scripts(path);
      const selected = entries.filter((x) =>
        [script, "pre" + script, "post" + script].includes(x.name),
      );
      if (!selected.some((x) => x.name === script))
        throw new Problem("脚本已不存在");
      await inspectPort(port);
      const summary = [
        path,
        manager + " run " + script,
        "期望端口 " + port,
        ...selected.map((s) => s.name + " · " + s.command),
        "包管理器将以当前用户权限执行项目脚本和关联钩子。仅启动自己信任的项目。",
      ].join("\n");
      if (!(await confirm(summary)) || this.closing) return;
      if (
        (await realpath(path)) !== path ||
        JSON.stringify(await scripts(path)) !== JSON.stringify(entries)
      )
        throw new Problem("确认期间脚本或目录变化");
      await inspectPort(port);
      if (
        this.closing ||
        [...this.running.values()].some((x) => x.port === port)
      )
        throw new Problem("端口已登记给其他实例");
      const windows = process.platform === "win32";
      const child = spawn(
        windows ? "cmd.exe" : manager,
        windows
          ? ["/d", "/s", "/c", manager + ".cmd", "run", script]
          : ["run", script],
        {
          cwd: path,
          windowsHide: true,
          detached: !windows,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, PORT: String(port) },
        },
      );
      const status: ServiceStatus = {
        id,
        instance: randomUUID(),
        launch: { id, repo: spec.repo, manager, script, port },
        directory: path,
        total: 0,
        time: Date.now(),
        state: "启动中",
        lines: [],
      };
      this.state.set(id, status);
      this.running.set(id, { port, process: child, status });
      /** stdout 与 stderr 共用同一实例的可见行序号。 */
      const append = (line: string) => {
        if (!line) return;
        status.total++;
        status.lines = [...status.lines.slice(-99), redact(line).slice(0, 500)];
      };
      for (const stream of [child.stdout, child.stderr]) {
        const decoder = new StringDecoder("utf8");
        let buffer = "",
          secret = false;
        // 按完整行过滤，避免敏感字段跨数据块时后半段未经处理流出。
        const flush = (value: string) => {
          if (/-----BEGIN .*PRIVATE KEY-----/i.test(value)) secret = true;
          if (!secret) append(value);
          if (/-----END .*PRIVATE KEY-----/i.test(value)) secret = false;
        };
        stream.on("data", (chunk) => {
          const lines = (buffer + decoder.write(chunk)).split(/\r?\n/);
          buffer = lines.pop() ?? "";
          if (buffer.length > 65536) buffer = "secret=[超长行已隐藏]";
          for (const row of lines) flush(row);
        });
        stream.once("end", () => flush(buffer + decoder.end()));
      }
      const done = (error: boolean, detail: string) => {
        if (this.running.get(id)?.process !== child) return;
        this.running.delete(id);
        status.state = error ? "启动失败" : "已停止";
        status.detail = detail;
        this.refresh();
      };
      child.once("spawn", () => {
        status.state = "运行中";
        this.refresh();
      });
      child.once("error", () =>
        done(true, "无法启动，请检查包管理器和可执行路径"),
      );
      child.once("exit", (code) =>
        done(
          status.state !== "停止中" && code !== 0,
          "进程已退出 · " + (code ?? "已收到停止信号"),
        ),
      );
    } finally {
      this.pending.delete(id);
    }
  }
  /** 仅使用本机登记的子进程，不接受页面提供的 PID。 */
  stop(id: string) {
    const current = this.running.get(id);
    if (!current) throw new Problem("本次会话没有可停止的实例");
    current.status.state = "停止中";
    signal(current.process);
    setTimeout(() => {
      if (this.running.get(id) === current) signal(current.process, true);
    }, 3000).unref();
    this.refresh();
  }
  /** 显式退出时回收本次拉起的进程，保留用户另行启动的服务。 */
  close() {
    this.closing = true;
    for (const x of this.running.values()) signal(x.process, true);
  }
}
