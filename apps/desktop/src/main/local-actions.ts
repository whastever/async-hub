import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { extname, join } from "node:path";
import { Problem, redact, type Prefs } from "../../../../packages/protocol/src";
type Settings = Prefs["appliedPreferences"];
/** 资料空间只分流无需自定义协议的 HTTPS 文档，保留原来的可信名单和复制策略。 */
export function spaceAction(raw: string, p: Settings) {
  const u = new URL(raw);
  if (
    !p?.spaceFile ||
    u.protocol !== "https:" ||
    u.port ||
    u.username ||
    u.password
  )
    return;
  const office =
    /^(?:[a-z0-9-]+\.)*(?:sharepoint\.com|onedrive\.live\.com)$/i.test(
      u.hostname,
    );
  if (!office && !/^(?:docs|sheets|slides)\.google\.com$/i.test(u.hostname))
    return;
  if (p.spaceFile === "Orbit")
    return { label: "Orbit 内置浏览器", target: u.href, embedded: true };
  if (p.spaceFile === "默认浏览器")
    return { label: "默认浏览器", target: u.href };
  if (!office || /[%|]/i.test(u.href.replace(/%20/g, "")))
    throw new Problem("仅支持直接指向 Office 文档的受信地址，请改用默认浏览器");
  const type = /\.docx$/i.test(u.pathname)
    ? "word"
    : /\.xlsx$/i.test(u.pathname)
      ? "excel"
      : /\.pptx$/i.test(u.pathname)
        ? "powerpoint"
        : "";
  if (!type) throw new Problem("请选择直接文档链接或改用默认浏览器");
  return {
    label: "Office 桌面应用 · 只读",
    target: "ms-" + type + ":ofv|u|" + u.href,
  };
}
/** 限制系统关联打开的扩展名，避免将脚本、快捷方式或可执行文件传给系统。 */
export async function openDocument(
  path: string,
  destination: string | undefined,
  system: (path: string) => Promise<string>,
) {
  if (destination === "Orbit") {
    const f = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const stat = await f.stat();
      if (!stat.isFile() || stat.size > 512 * 1024)
        throw new Problem("仅可预览 512 KiB 以内的文本");
      const data = Buffer.alloc(stat.size);
      const { bytesRead } = await f.read(data);
      if (bytesRead !== stat.size || data.includes(0))
        throw new Problem("文件已变化或不是纯文本");
      return { text: new TextDecoder("utf8", { fatal: true }).decode(data) };
    } finally {
      await f.close();
    }
  }
  if (!destination || destination === "系统默认应用") {
    if (
      !/^\.(?:md|txt|png|jpe?g|webp|pdf|csv|docx|xlsx|pptx)$/i.test(
        extname(path),
      )
    )
      throw new Problem(
        "此格式不支持通过系统应用打开，请改用 Orbit 或代码编辑器",
      );
    if (await system(path)) throw new Problem("没有可用的默认应用");
    return {};
  }
  const app = destination === "VS Code" ? "Visual Studio Code" : destination;
  if (!["Cursor", "WebStorm", "Visual Studio Code"].includes(app))
    throw new Problem("未知编辑器");
  const mac = process.platform === "darwin";
  const file =
    app === "WebStorm"
      ? "webstorm64.exe"
      : app === "Cursor"
        ? "Cursor.exe"
        : "Code.exe";
  const exe = mac
    ? "/usr/bin/open"
    : join(process.env.LOCALAPPDATA || "", "Programs", app, file);
  if (!mac && (!process.env.LOCALAPPDATA || process.platform !== "win32"))
    throw new Problem("此平台不支持该编辑器");
  return new Promise<{}>((ok, fail) => {
    const child = execFile(exe, mac ? ["-a", app, path] : [path], {
      windowsHide: true,
    });
    child.once("error", () =>
      fail(new Problem("无法启动，请检查所选编辑器的安装位置")),
    );
    if (mac)
      child.once("exit", (code) =>
        code === 0 ? ok({}) : fail(new Problem("无法打开指定编辑器")),
      );
    else
      child.once("spawn", () => {
        child.unref();
        ok({});
      });
  });
}
/** 使用固定程序和非交互参数。WSL 只影响独立终端，不迁移本机 Windows 账号。 */
export function terminalSpec(
  p: Settings,
  command: string,
  platform = process.platform,
) {
  const win = platform === "win32",
    bin = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  if (win && p?.runtime === "WSL")
    return {
      exe: join(bin, "wsl.exe"),
      args: ["--exec", "/bin/bash", "--noprofile", "--norc", "-c", command],
    };
  if (win)
    return p?.shell === "命令提示符"
      ? { exe: join(bin, "cmd.exe"), args: ["/d", "/s", "/c", command] }
      : {
          exe: join(bin, "WindowsPowerShell", "v1.0", "powershell.exe"),
          args: ["-NoProfile", "-NonInteractive", "-Command", command],
        };
  return p?.shell === "zsh" ||
    ((!p?.shell || p.shell === "系统默认") && platform === "darwin")
    ? { exe: "/bin/zsh", args: ["-f", "-c", command] }
    : { exe: "/bin/bash", args: ["--noprofile", "--norc", "-c", command] };
}
/** 仅执行原生窗口逐次确认的单行命令，结果只在该终端展示。 */
export async function runTerminal(
  spec: ReturnType<typeof terminalSpec>,
  cwd: string,
) {
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "en_US.UTF-8",
  };
  if (process.platform === "win32") {
    env.SystemRoot = process.env.SystemRoot;
    env.PATH = join(env.SystemRoot ?? "C:\\Windows", "System32");
  }
  return new Promise<string>((done) => {
    const cp = execFile(
      spec.exe,
      spec.args,
      { env, cwd, windowsHide: true, timeout: 30000, maxBuffer: 128 * 1024 },
      (error, out, err) =>
        done(
          redact(
            [
              out,
              err,
              error ? "运行失败、中止或超出限制 · " + error.code : "执行完成",
            ]
              .filter(Boolean)
              .join("\n"),
          ),
        ),
    );
    cp.stdin?.end();
  });
}
