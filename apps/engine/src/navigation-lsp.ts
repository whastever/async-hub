import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { z } from "zod";
import {
  Problem,
  redact,
  type CodeLanguage,
  type NavigationAction,
  type NavigationHit,
} from "../../../packages/protocol/src";
import { stamp, contains } from "./project-snapshot";
import { fingerprint } from "./agent-access";

export type Lookup = Extract<NavigationAction, { kind: "resolveSymbol" }>;
export type LocalProgram = {
  executable: string;
  node?: string;
  packageRoot?: string;
  fingerprint: string;
  stdio: boolean;
};
export type Documents = Map<string, string>;
type Child = ChildProcessWithoutNullStreams;
const sandbox = "/usr/bin/sandbox-exec";
const rejected = "语言服务器响应无效、不可用或未满足隔离条件";
const invalid = "程序、运行时或目录已变更，请重新选择本机语言服务器";
const frameLimit = 2 * 1024 * 1024;
const position = z.object({
  line: z.int().nonnegative(),
  character: z.int().nonnegative(),
});
const range = z.object({ start: position });
const location = z.union([
  z.object({ uri: z.string(), range }),
  z
    .object({ targetUri: z.string(), targetSelectionRange: range })
    .transform((v) => ({ uri: v.targetUri, range: v.targetSelectionRange })),
]);
const capabilities = z
  .union([z.boolean(), z.object({})])
  .optional()
  .transform(Boolean);
const initialization = z.object({
  serverInfo: z
    .object({ name: z.string(), version: z.string().optional() })
    .optional(),
  capabilities: z.object({
    positionEncoding: z.literal("utf-16").optional(),
    definitionProvider: capabilities,
    referencesProvider: capabilities,
  }),
});
/** 仅明确支持只读进程隔离的平台才允许选择程序，缺少隔离器时绝不直接运行。 */
export function serverSupported() {
  return process.platform === "darwin" && existsSync(sandbox);
}
/** 逐次核对程序文件身份；不允许项目内或 Orbit 资料目录内的程序。 */
export function inspectProgram(
  selected: string,
  stdio: boolean,
  denied: string[],
): LocalProgram {
  if (!serverSupported() || !isAbsolute(selected))
    throw new Problem("当前平台不支持受限的本机语言服务器");
  const executable = realpathSync.native(selected);
  /** 取真实普通文件及其标识，拒绝可被其他用户写入的程序。 */
  function verify(path: string) {
    const stat = lstatSync(path, { bigint: true });
    if (
      !stat.isFile() ||
      !(stat.mode & 0o111n) ||
      stat.mode & 0o022n ||
      denied.some((root) => contains(root, path)) ||
      /[\p{Cc}\p{Cf}"\\]/u.test(path) ||
      redact(path) !== path
    )
      throw new Problem(invalid);
    return stamp(stat);
  }
  const program = verify(executable);
  const fd = openSync(executable, "r"),
    header = Buffer.alloc(128);
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  let node: string | undefined, packageRoot: string | undefined;
  // 只接受单文件本机程序及显式 Node 入口。不借助 shell、PATH 查找或用户传入的参数启动。
  if (header.toString("utf8", 0, 2) === "#!") {
    if (
      !/^#!\s*\/usr\/bin\/env\s+node\s*$/u.test(
        header.toString().split("\n")[0],
      )
    )
      throw new Problem(
        "仅支持独立本机可执行文件或使用 env node 的已安装服务器",
      );
    node = realpathSync.native(join(dirname(selected), "node"));
    const pkg = /^(.+\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(executable);
    packageRoot = pkg?.[1];
    if (packageRoot && denied.some((root) => contains(packageRoot!, root)))
      throw new Problem(invalid);
  }
  return {
    executable,
    node,
    packageRoot,
    stdio,
    fingerprint: fingerprint([
      program,
      node && verify(node),
      executable,
      node,
      stdio,
    ]),
  };
}
/** 读取仅限已选程序、所需系统库和安装包；不授予项目路径或写入、网络、额外命令执行权限。 */
function launch(p: LocalProgram) {
  const exec = p.node ?? p.executable;
  const paths = [
    p.executable,
    exec,
    "/dev/null",
    "/dev/urandom",
    "/var/empty",
    "/private/var/empty",
    "/",
  ];
  const directories = [
    "/System/Library",
    "/usr/lib",
    "/usr/share",
    "/private/var/db/dyld",
    ...(p.packageRoot ? [p.packageRoot] : []),
  ];
  // Node 解析入口时需要沿父目录 lstat；只读这些目录本身的元数据，不允许枚举或读取兄弟文件。
  const parents = new Set<string>();
  for (const file of paths) {
    for (let path = dirname(file); path !== "/"; path = dirname(path))
      parents.add(path);
  }
  const policy = [
    "(version 1)(deny default)",
    "(allow sysctl-read)",
    "(allow file-read-metadata " +
      Array.from(
        parents,
        (path) => "(literal " + JSON.stringify(path) + ")",
      ).join(" ") +
      ")",
    "(allow process-exec (literal " + JSON.stringify(exec) + "))",
    "(allow file-read* file-map-executable " +
      paths.map((path) => "(literal " + JSON.stringify(path) + ")").join(" ") +
      directories
        .map((path) => "(subpath " + JSON.stringify(path) + ")")
        .join(" ") +
      ")",
    '(allow file-write-data (literal "/dev/null"))',
  ].join("\n");
  return spawn(
    sandbox,
    [
      "-p",
      policy,
      exec,
      ...(p.node ? [p.executable] : []),
      ...(p.stdio ? ["--stdio"] : []),
    ],
    {
      cwd: "/var/empty",
      stdio: "pipe",
      env: {
        HOME: "/var/empty",
        TMPDIR: "/var/empty",
        LANG: "en_US.UTF-8",
        PATH: "/usr/bin:/bin",
      },
    },
  );
}
/** 一次性 LSP 会话。只接收指定请求的响应，拒绝写入工作区和一切未声明的服务端调用。 */
class Session {
  private buffer = Buffer.alloc(0);
  private total = 0;
  private serial = 0;
  private pending?: {
    id: number;
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
  };
  private failed = false;
  /** 子进程 stderr 可能含有项目原文，不收集、不记录。 */
  constructor(
    private child: Child,
    private signal: AbortSignal,
  ) {
    child.stderr.resume();
    child.on("error", () => this.stop());
    child.on("exit", () => this.stop());
    child.stdin.on("error", () => this.stop());
    child.stdout.on("error", () => this.stop());
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.read(chunk);
      } catch {
        this.stop();
      }
    });
    signal.addEventListener("abort", this.stop, { once: true });
    if (signal.aborted) this.stop();
  }
  /** 限时或关闭时立即释放子进程。沙箱仅允许当前程序，不允许派生其他进程。 */
  stop = () => {
    this.signal.removeEventListener("abort", this.stop);
    if (this.failed) return;
    this.failed = true;
    this.pending?.reject(
      new Problem(this.signal.aborted ? "语言服务器超时或已取消" : rejected),
    );
    this.pending = undefined;
    if (this.child.exitCode === null && !this.child.killed)
      this.child.kill("SIGKILL");
  };
  /** 响应头和正文按字节而非 JS 字符计量，支持拆包、并包以及异步通知。 */
  private read(chunk: Buffer) {
    this.total += chunk.length;
    if (this.total > 8 * 1024 * 1024) throw new Error();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end < 0) {
        if (this.buffer.length > 4096) throw new Error();
        return;
      }
      if (end > 4096) throw new Error();
      const sizes = this.buffer
        .toString("ascii", 0, end)
        .split("\r\n")
        .filter((h) => /^Content-Length:/i.test(h));
      const size =
        sizes.length === 1
          ? Number(/^Content-Length:\s*(\d+)$/i.exec(sizes[0])?.[1])
          : NaN;
      if (!Number.isSafeInteger(size) || size < 2 || size > frameLimit)
        throw new Error();
      if (this.buffer.length < end + 4 + size) return;
      const msg = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          this.buffer.subarray(end + 4, end + 4 + size),
        ),
      );
      this.buffer = this.buffer.subarray(end + 4 + size);
      if (msg?.jsonrpc !== "2.0") throw new Error();
      if (typeof msg.method === "string") {
        if (msg.id === undefined) continue;
        if (
          !Number.isSafeInteger(msg.id) &&
          !(typeof msg.id === "string" && msg.id.length <= 200)
        )
          throw new Error();
        const reply =
          msg.method === "workspace/applyEdit"
            ? { result: { applied: false, failureReason: "Read-only" } }
            : msg.method === "workspace/configuration" &&
                Array.isArray(msg.params?.items) &&
                msg.params.items.length <= 100
              ? { result: msg.params.items.map(() => null) }
              : {
                  error: {
                    code: -32601,
                    message: "Unsupported client request",
                  },
                };
        this.send({ id: msg.id, ...reply });
        continue;
      }
      if (
        !this.pending ||
        msg.id !== this.pending.id ||
        msg.error ||
        !("result" in msg)
      )
        throw new Error();
      const pending = this.pending;
      this.pending = undefined;
      pending.resolve(msg.result);
    }
  }
  /** 固定 Content-Length 帧格式，仅发送内部生成的 LSP 消息。 */
  send(payload: object) {
    if (this.failed || this.signal.aborted) throw new Problem(rejected);
    const body = JSON.stringify({ jsonrpc: "2.0", ...payload });
    return this.child.stdin.write(
      "Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body,
    );
  }
  /** 顺序发送请求，不能代收其他请求或区分不清的乱序结果。 */
  request(method: string, params: unknown) {
    if (this.pending) throw new Problem(rejected);
    return new Promise<unknown>((resolve, reject) => {
      const id = ++this.serial;
      this.pending = { id, resolve, reject };
      this.send({ method, params, id });
    });
  }
}
/** 服务端名称与版本仅供展示，不能把控制字符和任意输出带回界面。 */
function label(value?: string) {
  return value &&
    /^[\p{L}\p{N} ._+/@-]{1,100}$/u.test(value) &&
    redact(value) === value
    ? value
    : "未知";
}
/** 每次探测或查询均使用新进程。文件只作为未保存的内存文档发送，不在磁盘创建源码副本。 */
export async function languageRequest(
  program: LocalProgram,
  language: CodeLanguage,
  signal: AbortSignal,
  docs: Documents = new Map(),
  query?: Lookup,
  start = launch,
) {
  const scoped = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  if (scoped.aborted) throw new Problem(rejected);
  const source = query
    ? docs.get(query.path)?.split(/\r\n?|\n/)[query.line - 1]
    : undefined;
  if (query && (!source || !source.startsWith(query.symbol, query.column - 1)))
    throw new Problem("符号位置已变化，请重新查找");
  const child = start(program),
    session = new Session(child, scoped);
  try {
    const root = "/private/var/empty/orbit-" + randomUUID();
    const init = initialization.parse(
      await session.request("initialize", {
        processId: null,
        rootUri: null,
        workspaceFolders: null,
        clientInfo: { name: "Orbit" },
        capabilities: {
          general: { positionEncodings: ["utf-16"] },
          workspace: { applyEdit: false, configuration: true },
          textDocument: { definition: { linkSupport: true } },
        },
      }),
    );
    const info = {
      name: label(init.serverInfo?.name),
      version: label(init.serverInfo?.version),
      definitions: init.capabilities.definitionProvider,
      references: init.capabilities.referencesProvider,
    };
    if (!info.definitions && !info.references)
      throw new Problem("服务未提供定义或引用查询");
    session.send({ method: "initialized", params: {} });
    const hits: NavigationHit[] = [];
    if (query) {
      if (!(query.definition ? info.definitions : info.references))
        throw new Problem("该服务器没有提供这项查询能力");
      const files = new Map<string, string>();
      let target = "";
      for (const [file, text] of docs) {
        const uri = pathToFileURL(join(root, file)).href;
        if (!uri.startsWith("file://" + root + "/")) throw new Problem(invalid);
        files.set(uri, file);
        if (file === query.path) target = uri;
        if (
          !session.send({
            method: "textDocument/didOpen",
            params: {
              textDocument: {
                uri,
                languageId:
                  language.toLowerCase() +
                  (/\.[jt]sx$/i.test(file) ? "react" : ""),
                version: 1,
                text,
              },
            },
          })
        )
          await once(child.stdin, "drain", { signal: scoped });
      }
      if (!target) throw new Problem("符号位置已变化，请重新查找");
      const response = await session.request(
        query.definition
          ? "textDocument/definition"
          : "textDocument/references",
        {
          textDocument: { uri: target },
          position: { line: query.line - 1, character: query.column - 1 },
          ...(!query.definition && { context: { includeDeclaration: false } }),
        },
      );
      const result = z
        .array(location)
        .max(5000)
        .parse(
          response == null
            ? []
            : Array.isArray(response)
              ? response
              : [response],
        );
      // 同一文件可能有多个返回位置，避免反复切分整份正文。
      const lines = new Map<string, string[]>();
      for (const item of result) {
        // 绝不依据服务端 URI 读取任何文件，仅按本次传入的精确 URI 匹配已授权内存内容。
        const path = files.get(item.uri);
        if (!path) continue;
        const { line, character } = item.range.start;
        if (!lines.has(path))
          lines.set(path, docs.get(path)!.split(/\r\n?|\n/));
        const code = lines.get(path)![line];
        if (!code || character >= code.length) continue;
        hits.push({
          path,
          language,
          line: line + 1,
          column: character + 1,
          snippet:
            redact(code) === code
              ? code.slice(Math.max(0, character - 100), character + 120)
              : "该行包含疑似敏感信息，已隐藏",
        });
        if (hits.length >= 200) break;
      }
    }
    return { info, hits };
  } catch (e) {
    throw e instanceof Problem ? e : new Problem(rejected);
  } finally {
    session.stop();
  }
}
