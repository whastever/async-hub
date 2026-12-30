import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import type { CheckResult } from "@orbit/protocol";

const run = promisify(execFile);
// 只在主进程内比较系统认可的签名身份。界面和远端清单都不能指定预期签发者。
export type SignatureEvidence = {
  signature: CheckResult["signature"];
  installed?: string;
  candidate?: string;
};

/** 对已安装的 Orbit 还要核对包标识，开发用 Electron 和临时签名都不能作为信任起点。 */
async function appleTeam(path: string, installed = false) {
  if (installed)
    await run(
      "/usr/bin/codesign",
      [
        "--verify",
        "--strict",
        "-R",
        '=anchor apple generic and identifier "com.asynchub.desktop"',
        path,
      ],
      { timeout: 20000 },
    );
  const { stderr } = await run(
    "/usr/bin/codesign",
    ["--display", "--verbose=4", path],
    { timeout: 10000 },
  );
  return /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1];
}

/** 仅经环境变量传入路径，拒绝执行包内代码。证书更新也要另行核实，不按同名主体放行。 */
async function windowsCertificate(path: string) {
  const root = process.env.SystemRoot;
  if (!root) throw Error("无法找到系统签名验证器");
  const { stdout } = await run(
    join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:ORBIT_VERIFY_FILE; " +
        "if ($s.Status.ToString() -ne 'Valid' -or $null -eq $s.SignerCertificate) { Write-Output 'Invalid'; exit 0 }; " +
        "$h=[System.Security.Cryptography.SHA256]::Create(); try { [BitConverter]::ToString($h.ComputeHash($s.SignerCertificate.RawData)).Replace('-','') } finally { $h.Dispose() }",
    ],
    {
      env: { ...process.env, ORBIT_VERIFY_FILE: path },
      windowsHide: true,
      timeout: 30000,
    },
  );
  const value = stdout.trim();
  if (value === "Invalid") return null;
  if (!/^[A-F0-9]{64}$/.test(value)) throw Error("无法识别证书摘要");
  return value;
}

/** 核实系统信任和本机发布者是两个独立结论。未绑定身份时不将系统信任解释为 Orbit 发布者。 */
export async function releaseIdentity(
  path: string,
  installedExe?: string,
): Promise<SignatureEvidence> {
  if (process.platform === "darwin") {
    try {
      await run("/usr/bin/codesign", ["--verify", "--strict", path], {
        timeout: 20000,
      });
      await run(
        "/usr/sbin/spctl",
        [
          "--assess",
          "--type",
          "open",
          "--context",
          "context:primary-signature",
          path,
        ],
        { timeout: 30000 },
      );
    } catch (error) {
      return {
        signature:
          typeof (error as NodeJS.ErrnoException).code === "number"
            ? "未通过"
            : "无法确认",
      };
    }
    return {
      signature: "通过",
      candidate: await appleTeam(path).catch(() => undefined),
      installed: installedExe
        ? await appleTeam(resolve(installedExe, "../../.."), true).catch(
            () => undefined,
          )
        : undefined,
    };
  }
  if (process.platform === "win32") {
    const candidate = await windowsCertificate(path).catch(() => undefined);
    if (!candidate)
      return { signature: candidate === null ? "未通过" : "无法确认" };
    return {
      signature: "通过",
      candidate,
      installed: installedExe
        ? ((await windowsCertificate(installedExe).catch(() => undefined)) ??
          undefined)
        : undefined,
    };
  }
  return { signature: "无法确认" };
}
