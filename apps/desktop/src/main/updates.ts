import { randomUUID, createHash } from "node:crypto";
import { open, lstat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  Problem,
  updateRepo,
  releasePage,
  type ReleaseInfo,
  type PlatformAsset,
  type CheckResult,
} from "../../../../packages/protocol/src";
const run = promisify(execFile);
const endpoint =
  "https://api.github.com/repos/" + updateRepo + "/releases/latest";
// 正式版本只取三段非负整数。避免词典序把 1.10 排在 1.9 前。
const version = /^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const source = z.object({
  tag_name: z.string().regex(version),
  draft: z.literal(false),
  prerelease: z.literal(false),
  html_url: z.string(),
  body: z.string().nullable().optional(),
  assets: z.array(
    z.object({
      name: z.string(),
      state: z.string(),
      browser_download_url: z.string(),
      size: z.number().int().nonnegative(),
      digest: z.string().nullish(),
    }),
  ),
});
type Checked = { info: ReleaseInfo; url?: string; expires: number };
/** 只接受发布页同一标签、相同系统与架构、精确匹配的文件名。 */
function acceptedNames(v: string, platform: string, arch: string) {
  if (platform === "darwin" && arch === "arm64")
    return ["Orbit-" + v + "-arm64.dmg"];
  if (platform === "darwin" && arch === "x64")
    return ["Orbit-" + v + ".dmg", "Orbit-" + v + "-x64.dmg"];
  if (platform === "win32" && arch === "x64")
    return [
      "Orbit Setup " + v + ".exe",
      "Orbit.Setup." + v + ".exe",
      "Orbit-Setup-" + v + ".exe",
    ];
  return [];
}
/** 限长读取公开元数据，禁止跟随地址跳转或使用本机账户。 */
async function latest(fetcher: typeof fetch) {
  const response = await fetcher(endpoint, {
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "Orbit-Desktop",
    },
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(12000),
  });
  if (response.status === 404)
    throw new Problem("未找到可公开读取的正式发布，可能暂无发布或仓库不可见");
  if (!response.ok || !response.body)
    throw new Problem("发布信息暂不可用，请稍后重试或查看发布页");
  let length = 0;
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 2097152) throw new Problem("发布信息过大，请在发布页查看");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return source.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
/** 单次检查结果留在主进程，页面只回传票据。更新检查失败后旧地址立即失效。 */
export class Releases {
  private last?: Checked;
  private revision = 0;
  /** 注入读取入口仅用于本机响应样例，生产环境固定 GitHub 仓库。 */
  constructor(
    private current: string,
    private platform: string,
    private arch: string,
    private fetcher: typeof fetch,
    private now = Date.now,
  ) {}
  /** 发行说明一律当作纯文本，不执行下载内容或外部脚本。 */
  async check() {
    const revision = ++this.revision;
    this.last = undefined;
    try {
      const raw = await latest(this.fetcher);
      const tag = raw.tag_name,
        v = tag.replace(/^v/, "");
      if (
        !version.test(this.current) ||
        raw.html_url !== releasePage + "/tag/" + tag
      )
        throw new Problem("发布来源或版本不匹配，已停止检查");
      const names = acceptedNames(v, this.platform, this.arch);
      const files = raw.assets.filter(
        (a) => a.state === "uploaded" && names.includes(a.name) && a.size > 0,
      );
      if (files.length > 1)
        throw new Problem("存在重复的安装包，请在发布页核对");
      const next = v.split(".").map(Number),
        current = this.current.split(".").map(Number);
      const index = current.findIndex((n, i) => n !== next[i]);
      const info: ReleaseInfo = {
        ticket: randomUUID(),
        version: v,
        newer: index !== -1 && next[index] > current[index],
        notes: (raw.body ?? "").slice(0, 12000),
      };
      let url: string | undefined;
      const file = files[0];
      if (file) {
        url =
          releasePage +
          "/download/" +
          tag +
          "/" +
          encodeURIComponent(file.name);
        if (file.browser_download_url !== url)
          throw new Problem("安装包来源与发布版本不一致");
        const digest = file.digest
          ?.match(/^sha256:([a-f0-9]{64})$/i)?.[1]
          .toLowerCase();
        info.asset = { name: file.name, size: file.size, digest };
      }
      if (revision !== this.revision) throw new Problem("已有更新的检查");
      this.last = { info, url, expires: this.now() + 1800000 };
      return info;
    } catch (e) {
      if (e instanceof Problem) throw e;
      throw new Problem("未能读取或验证发布信息，请检查网络或前往发布页");
    }
  }
  /** 过期或缺少摘要的包不能从应用直接发起下载或声称已验证。 */
  get(ticket: string) {
    const x = this.last;
    if (
      x?.info.ticket !== ticket ||
      !x.url ||
      !x.info.asset?.digest ||
      x.expires <= this.now()
    )
      throw new Problem("发布信息已过期或缺少校验摘要，请重新检查");
    return { url: x.url, asset: x.info.asset, newer: x.info.newer };
  }
}

/** 检查所选文件的系统签名状态，不执行安装包，也不把平台信任当成固定发布者身份。 */
export async function platformCheck(
  path: string,
): Promise<CheckResult["signature"]> {
  try {
    if (process.platform === "darwin") {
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
      return "通过";
    }
    if (process.platform === "win32") {
      const system = process.env.SystemRoot;
      if (!system) return "无法确认";
      // 命令为固定文本。文件名只经过环境变量和 LiteralPath，避免插入 PowerShell 源码。
      const out = await run(
        join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-AuthenticodeSignature -LiteralPath $env:ORBIT_VERIFY_FILE).Status.ToString()",
        ],
        {
          env: { ...process.env, ORBIT_VERIFY_FILE: path },
          windowsHide: true,
          timeout: 30000,
        },
      );
      return out.stdout.trim() === "Valid" ? "通过" : "未通过";
    }
    return "无法确认";
  } catch (e) {
    return typeof (e as NodeJS.ErrnoException).code === "number"
      ? "未通过"
      : "无法确认";
  }
}
/** 从同一文件描述符流式校验字节数和 SHA-256，签名核对后再次确认路径与文件没有被替换。 */
export async function verifyRelease(
  path: string,
  asset: PlatformAsset,
  check = platformCheck,
): Promise<CheckResult> {
  const mismatch: CheckResult = { complete: false, signature: "未检查" };
  if (!asset.digest || extname(path).toLowerCase() !== extname(asset.name))
    return mismatch;
  try {
    const original = await lstat(path);
    if (!original.isFile() || original.size !== asset.size) return mismatch;
    const file = await open(path, "r");
    try {
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const block of file.createReadStream({
        autoClose: false,
        end: asset.size,
      })) {
        bytes += block.length;
        hash.update(block);
      }
      if (bytes !== asset.size || hash.digest("hex") !== asset.digest)
        return mismatch;
      const signature = await check(path);
      for (const s of [await file.stat(), await lstat(path)])
        if (
          !s.isFile() ||
          original.ino !== s.ino ||
          original.dev !== s.dev ||
          original.size !== s.size ||
          original.mtimeMs !== s.mtimeMs ||
          original.ctimeMs !== s.ctimeMs
        )
          return mismatch;
      return { complete: true, signature };
    } finally {
      await file.close();
    }
  } catch {
    throw new Problem("无法读取所选安装包，请核实文件和权限");
  }
}
