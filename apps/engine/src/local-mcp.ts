import { appView } from "./mcp-view";
import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { z } from "zod";
import { Problem, redact } from "../../../packages/protocol/src";
import {
  serverConfig,
  type ServerCommand,
  type Server,
  type ServerResult,
  type LocalServer,
} from "../../../packages/protocol/src/server-settings";
import type { Host } from "./engine";
import type { Store } from "./store";
import { identity } from "./project-folders";
const bucket = "extensions:mcp-local";
type Stored = LocalServer & {
  cipher: string;
  cwdStamp?: string;
  binaryStamp?: string;
};
const max = 1024 * 1024;
const rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number(),
  result: z.unknown(),
  error: z.unknown().optional(),
});
/** 校验响应编号，不把外部错误、令牌或服务器原始消息显示为错误。 */
function value(message: unknown, id: number) {
  const v = rpc.safeParse(message);
  if (!v.success || v.data.id !== id || v.data.error || !v.data.result)
    throw new Problem("MCP 调用失败或响应格式不匹配");
  return v.data.result;
}
/** 环境只允许明确列出的变量，不继承宿主登录、代理和其他凭据。 */
function variable(name: string) {
  const v = process.env[name];
  if (!v) throw new Problem("未设置环境变量 " + name);
  return v;
}
/** 已确认的二进制被替换或重新链接时要求重新配置。 */
function binary(command: string) {
  if (!isAbsolute(command))
    throw new Problem("连接本机服务前请指定可执行文件的绝对路径");
  const path = realpathSync(command),
    st = lstatSync(path, { bigint: true });
  if (!st.isFile()) throw new Problem("启动目标不是普通文件");
  accessSync(path, constants.X_OK);
  return [path, st.ino, st.mtimeNs, st.size].join("/");
}
/** 只允许单次由用户确认的会话，结束或超时释放子进程。 */
function stdio(s: Server, row: Stored, signal: AbortSignal) {
  const cwd = s.directory || realpathSync(tmpdir());
  if (identity(cwd) !== row.cwdStamp || binary(s.command) !== row.binaryStamp)
    throw new Problem("程序或目录已变化，请重新编辑");
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const v of s.fields.环境变量) env[v.name] = v.value;
  for (const v of s.fields.传递变量) env[v.name] = variable(v.name);
  const p = spawn(
    s.command,
    s.fields.参数.map((v) => v.name),
    {
      cwd,
      env,
      signal,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  /** 关闭输入并回收一次性进程。 */
  const stop = () => {
    p.stdin.end();
    if (p.exitCode === null) p.kill("SIGKILL");
  };
  p.on("error", () => p.stdout.destroy());
  p.stdin.on("error", stop);
  let length = 0;
  p.stdout.on("data", (chunk) => {
    length += chunk.length;
    if (length > max) stop();
  });
  const stream = createInterface({ input: p.stdout, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]();
  return {
    stop,
    send: async (message: object, id?: number) => {
      signal.throwIfAborted();
      p.stdin.write(JSON.stringify(message) + "\n");
      if (!id) return;
      for (;;) {
        const line = await stream.next();
        if (line.done || length > max) throw Error();
        const frame = JSON.parse(line.value);
        if (frame.id === id) return value(frame, id);
      }
    },
  };
}
/** HTTP 不跟随重定向，头字段只用于明确确认的目标。限制读取并支持 JSON 与 SSE。 */
function http(s: Server, signal: AbortSignal) {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  if (s.auth === "OAuth")
    throw new Problem(
      "此独立服务器需要第三方 OAuth。请使用已授权的 Codex 来源，当前没有连接。",
    );
  if (s.auth === "Bearer")
    headers.set("authorization", "Bearer " + variable(s.token));
  for (const [kind, fields] of [
    ["fixed", s.fields.固定请求头],
    ["env", s.fields.环境请求头],
  ] as const)
    for (const f of fields) {
      if (
        /^(?:host|connection|cookie|proxy-.*|content-.*|transfer-encoding|mcp-.*|accept)$/i.test(
          f.name,
        )
      )
        throw new Problem("此请求头由系统管理");
      headers.set(f.name, kind === "fixed" ? f.value : variable(f.value));
    }
  let session = "";
  return {
    stop: () => {},
    send: async (message: object, id?: number) => {
      const r = await fetch(s.url, {
        method: "POST",
        headers,
        redirect: "error",
        signal,
        body: JSON.stringify(message),
      });
      if (!r.ok) {
        await r.body?.cancel();
        throw new Problem(
          r.status === 401 ? "服务器拒绝认证" : "服务器未接受本次请求",
        );
      }
      if (!id) {
        await r.body?.cancel();
        return;
      }
      if (id === 1) {
        session = r.headers.get("mcp-session-id") ?? "";
        if (session) headers.set("mcp-session-id", session);
      }
      const stream = r.body?.getReader();
      if (!stream) throw Error();
      const decoder = new TextDecoder();
      let text = "",
        bytes = 0;
      const event = r.headers
        .get("content-type")
        ?.includes("text/event-stream");
      try {
        while (true) {
          const chunk = await stream.read();
          if (chunk.done) break;
          bytes += chunk.value.length;
          if (bytes > max) throw Error();
          text += decoder.decode(chunk.value, { stream: true });
          if (event) {
            const lines = text.split(/\r?\n/);
            text = lines.pop()!;
            for (const line of lines)
              if (line.startsWith("data:")) {
                const parsed = JSON.parse(line.slice(5));
                if (parsed.id === id) return value(parsed, id);
              }
          }
        }
        return value(JSON.parse(text + decoder.decode()), id);
      } finally {
        await stream.cancel().catch(() => {});
      }
    },
  };
}
/** 外部服务可能在普通文本、对象值或字段名中反射请求头或环境变量。所有展示路径先排除此连接的值。 */
function responseFilter(s: Server) {
  const hidden = new Set(
    [...s.fields.固定请求头, ...s.fields.环境变量].map((p) => p.value),
  );
  for (const p of s.fields.传递变量) hidden.add(variable(p.name));
  for (const p of s.fields.环境请求头) hidden.add(variable(p.value));
  if (s.token) hidden.add(variable(s.token));
  const sensitive =
    /token|key|secret|password|credential|passwd|authorization|cookie|密钥|口令|密码/i;
  /** 限制替换规模，避免恶意结果造成内存膨胀。 */
  function filter(raw: string) {
    if (Array.from(hidden).some((v) => v && raw.includes(v))) return "[已隐藏]";
    return redact(raw);
  }
  return {
    filter,
    structured: (key: string, value: unknown) =>
      sensitive.test(key)
        ? "[已隐藏]"
        : filter(
            JSON.stringify(value, (k, v) =>
              sensitive.test(k) ? "[已隐藏]" : v,
            ),
          ),
  };
}
/** 每次都重新握手。调用前校验工具仍由该目标提供，结果只返回脱敏文字，禁止加载活动 HTML。 */
async function invoke(
  s: Server,
  row: Stored,
  action: Extract<ServerCommand["action"], { kind: "run" | "connect" }>,
) {
  const controller = new AbortController(),
    signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
  const safe = responseFilter(s);
  const conn = s.mode === "STDIO" ? stdio(s, row, signal) : http(s, signal);
  /** 同次连接用递增的请求编号关联应答。 */
  const call = (id: number, method: string, params: object) =>
    conn.send({ jsonrpc: "2.0", id, method, params }, id);
  try {
    const init = await call(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities:
        action.kind === "run" && action.interactive
          ? {
              extensions: {
                "io.modelcontextprotocol/ui": {
                  mimeTypes: ["text/html;profile=mcp-app"],
                },
              },
            }
          : {},
      clientInfo: { name: "Orbit", version: "1.0" },
    });
    z.object({
      protocolVersion: z.string(),
      capabilities: z.object({ tools: z.object({}) }),
    }).parse(init);
    await conn.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const list = z
      .object({
        tools: z
          .array(
            z.object({
              name: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/),
              _meta: z.unknown().optional(),
            }),
          )
          .max(500),
      })
      .parse(await call(2, "tools/list", {}));
    const tools = list.tools.map((t) => t.name);
    let output: string | undefined,
      rows: ServerResult["rows"],
      sections: ServerResult["sections"];
    if (action.kind === "run") {
      if (!row.tools.includes(action.tool) || !tools.includes(action.tool))
        throw new Problem("工具已变更，请重新连接");
      const args = z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(action.args));
      const result = z
        .object({
          content: z.array(
            z.object({ type: z.string(), text: z.string().optional() }),
          ),
          structuredContent: z.record(z.string(), z.unknown()).optional(),
          isError: z.boolean().optional(),
        })
        .parse(
          await call(3, "tools/call", { name: action.tool, arguments: args }),
        );
      if (result.isError) throw new Problem("工具报告调用失败");
      // 由宿主绘制有界字段，不运行服务器提供的 HTML、脚本和外链。
      if (action.interactive && result.structuredContent)
        rows = Object.entries(result.structuredContent)
          .slice(0, 100)
          .map(([k, v]) => [
            safe.filter(k).slice(0, 100),
            safe.structured(k, v).slice(0, 2048),
          ]);
      // 工具已经执行。视图加载失败仅回退到文本，绝不能再次调用工具。
      if (action.interactive)
        sections = await appView(
          list.tools.find((t) => t.name === action.tool)?._meta,
          (uri) => call(4, "resources/read", { uri }),
          safe.filter,
        ).catch(() => []);
      output =
        safe
          .filter(
            result.content
              .filter((t) => t.type === "text")
              .map((t) => t.text)
              .join("\n"),
          )
          .slice(0, 4096) || "调用完成，未返回文本";
    }
    if (sections && !sections.length)
      output += "\n应用视图不可用，仅显示安全结果。";
    return { tools, output, rows, sections };
  } finally {
    conn.stop();
    controller.abort();
  }
}
/** 持久层只保存受系统凭据服务保护的配置。确认票据绑定服务器版本，编辑后立即废止缓存。 */
export class LocalMcp {
  private running = new Set<string>();
  constructor(
    private db: Store,
    private host: Host,
  ) {}
  /** 省略密文、环境值和命令行参数，防止回显或落到最近操作。 */
  private list(): LocalServer[] {
    return this.db
      .records<Stored>(bucket)
      .map(({ cipher, cwdStamp, binaryStamp, ...publicView }) => publicView);
  }
  /** 启动、调用、移除和保存均经过主进程独立确认。 */
  async handle(m: ServerCommand, approval?: string): Promise<ServerResult> {
    const a = m.action,
      servers = this.list();
    if (a.kind === "list") return { servers };
    const row = "id" in a ? this.db.record<Stored>(bucket, a.id) : undefined;
    if ("id" in a && (!row || row.version !== a.version))
      throw new Problem("服务器版本已变化，请重新加载");
    if (approval === "preview") {
      const detail =
        a.kind === "save"
          ? [
              a.config.name,
              a.config.command || a.config.url,
              a.config.directory,
              "只保存到本机，重新编辑会替换整份配置。",
            ].join("\n")
          : row
            ? [
                row.name,
                row.target,
                "环境与引用变量 · " + row.variables.join("、"),
                "请求头 · " + row.headers.join("、"),
                a.kind === "run" ? a.tool + "\n" + redact(a.args) : "",
                a.kind === "run" && a.interactive
                  ? "同时从该服务读取对应应用视图，不执行网页脚本。"
                  : "",
              ].join("\n")
            : "清除 " +
              servers.length +
              " 个服务器的工具目录及连接检查结果，保留加密配置。";
      if ((row && a.kind === "connect") || (row && a.kind === "run")) {
        const s = await this.read(row);
        return {
          servers,
          detail:
            detail +
            "\n" +
            (s.mode === "STDIO"
              ? "本机程序将以你的身份执行，可访问文件和网络。参数 · " +
                redact(JSON.stringify(s.fields.参数.map((v) => v.name))) +
                "\n工作目录 · " +
                (s.directory || tmpdir())
              : "将向该服务传递已配置的认证和请求头。"),
        };
      }
      return { servers, detail };
    }
    if (approval !== "confirmed-mcp") throw new Problem("请先确认目标及操作");
    const id =
      row?.id ??
      (a.kind === "save" ? a.replace?.id : undefined) ??
      randomUUID();
    if (this.running.has(id) || (a.kind === "reset" && this.running.size))
      throw new Problem("服务器正在处理上一项操作");
    this.running.add(id);
    try {
      let output: string | undefined,
        rows: ServerResult["rows"],
        sections: ServerResult["sections"];
      if (a.kind === "save") {
        const s = serverConfig.parse(a.config);
        if (!this.host.chatVault) throw new Problem("系统加密不可用");
        const old = this.db.record<Stored>(bucket, id);
        if (a.replace && old?.version !== a.replace.version)
          throw new Problem("原配置已变化");
        const encrypted = await this.host.chatVault(
          "seal",
          "orbit-mcp:" + id,
          JSON.stringify(s),
        );
        if (
          this.list().some(
            (v) => v.id !== id && v.name.toLowerCase() === s.name.toLowerCase(),
          )
        )
          throw new Problem("服务器名称重复");
        const local = s.mode === "STDIO";
        const record: Stored = {
          id,
          version: randomUUID(),
          name: s.name,
          target: local ? s.command : s.url,
          mode: s.mode,
          tools: [],
          cipher: encrypted,
          variables: [...s.fields.传递变量, ...s.fields.环境变量]
            .map((f) => f.name)
            .concat(
              s.fields.环境请求头.map((f) => f.value),
              s.token ? [s.token] : [],
            ),
          headers: [...s.fields.固定请求头, ...s.fields.环境请求头].map(
            (f) => f.name,
          ),
          ...(local
            ? {
                binaryStamp: binary(s.command),
                cwdStamp: identity(s.directory || realpathSync(tmpdir())),
              }
            : {}),
        };
        this.db.putRecord(bucket, id, record);
      } else if (a.kind === "reset") {
        this.db.tx(() => {
          for (const v of servers) {
            const s = this.db.record<Stored>(bucket, v.id)!;
            this.db.putRecord(bucket, v.id, {
              ...s,
              tools: [],
              checked: undefined,
              version: randomUUID(),
            });
          }
        });
      } else if (a.kind === "remove") {
        this.db.dropRecord(bucket, id);
      } else if (a.kind === "disconnect") {
        this.db.putRecord(bucket, id, {
          ...row,
          tools: [],
          checked: undefined,
          version: randomUUID(),
        });
      } else if (row) {
        if (this.db.settings().appliedPreferences?.plugins === false)
          throw new Problem("插件已停用");
        const s = await this.read(row);
        if (
          a.kind === "run" &&
          a.interactive &&
          this.db.settings().appliedPreferences?.mcpApps !== true
        )
          throw new Problem("请先启用 MCP 应用");
        const result = await invoke(s, row, a);
        sections = result.sections;
        rows = result.rows;
        output = result.output;
        this.db.putRecord(bucket, id, {
          ...row,
          tools: result.tools,
          checked: Date.now(),
        });
      }
      return { servers: this.list(), output, rows, sections };
    } catch (e) {
      if (e instanceof Problem) throw e;
      throw new Problem(
        "服务器校验或连接失败，请核对程序、权限、变量及服务响应。旧配置仍保留。",
      );
    } finally {
      this.running.delete(id);
    }
  }
  /** 仅内部握手和范围确认可解密，按配置编号绑定用途。 */
  private async read(row: Stored) {
    if (!this.host.chatVault) throw new Problem("系统加密不可用");
    return serverConfig.parse(
      JSON.parse(
        await this.host.chatVault("unlock", "orbit-mcp:" + row.id, row.cipher),
      ),
    );
  }
}
