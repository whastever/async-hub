import { randomUUID, createHash } from "node:crypto";
import { open, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { extname } from "node:path";
import { releaseIdentity, type SignatureEvidence } from "./release-signature";
import { z } from "zod";
import {
  Problem,
  updateRepo,
  releasePage,
  type ReleaseInfo,
  type PlatformAsset,
  type CheckResult,
} from "@orbit/protocol";
// 只信任这里组装的地址，不允许清单替换发布仓库。
const endpoint =
  "https://api.github.com/repos/" + updateRepo + "/releases/latest";
// 正式版本只取三段非负整数。避免词典序把 1.10 排在 1.9 前。
const version = /^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
// 测试通道必须为 GitHub 公开标记的预发布且格式明确，正式版仍沿用原有严格检查。
const previewVersion =
  /^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})-(alpha|beta|rc)\.(0|[1-9]\d{0,8})$/;
/** 同一版本中 alpha 低于 beta、rc 和稳定版，避免换通道时降级。 */
function compareVersions(left: string, right: string) {
  /** 转为可逐位比较的版本号与阶段。 */
  const parts = (tag: string) => {
    const matched = version.exec(tag) ?? previewVersion.exec(tag);
    if (!matched) throw new Problem("版本格式不受支持");
    return [
      ...matched.slice(1, 4).map(Number),
      matched[4] ? ["alpha", "beta", "rc"].indexOf(matched[4]) : 3,
      Number(matched[5] ?? 0),
    ];
  };
  const a = parts(left),
    b = parts(right);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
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
const previewSource = source.extend({
  tag_name: z.string().regex(previewVersion),
  prerelease: z.literal(true),
});
type Checked = {
  beta: boolean;
  info: ReleaseInfo;
  url?: string;
  expires: number;
};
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
async function latest(
  fetcher: typeof fetch,
  beta: boolean,
  signal?: AbortSignal,
) {
  const response = await fetcher(
    beta ? endpoint.replace("/latest", "?per_page=30") : endpoint,
    {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Orbit-Desktop",
      },
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
        : AbortSignal.timeout(12000),
    },
  );
  if (response.status === 404)
    throw new Problem("未找到可公开读取的正式发布，可能暂无发布或仓库不可见");
  if (response.redirected || (response.status >= 300 && response.status < 400))
    throw new Problem("更新来源发生重定向，已停止读取。请核对发布页");
  if (response.status === 403 || response.status === 429)
    throw new Problem("公开发布接口被限制，请稍后重试或手动查看发布页");
  if (response.status !== 200 || !response.body)
    throw new Problem(
      "发布接口未正常返回清单（HTTP " + response.status + "），请稍后重试",
    );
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
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!beta) return source.parse(parsed);
  const releases = z
    .array(z.unknown())
    .max(30)
    .parse(parsed)
    .flatMap((row) => {
      const item = previewSource.safeParse(row);
      return item.success ? [item.data] : [];
    });
  const next = releases.sort((a, b) =>
    compareVersions(b.tag_name, a.tag_name),
  )[0];
  if (!next)
    throw new Problem("当前没有可验证的公开测试版，请稍后重试或切回稳定版");
  return next;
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
  async check(beta = false, signal?: AbortSignal) {
    const revision = ++this.revision;
    this.last = undefined;
    try {
      const raw = await latest(this.fetcher, beta, signal);
      if (signal?.aborted) throw new Problem("已取消本次版本检查");
      const tag = raw.tag_name,
        v = tag.replace(/^v/, "");
      if (
        (!version.test(this.current) && !previewVersion.test(this.current)) ||
        raw.html_url !== releasePage + "/tag/" + tag
      )
        throw new Problem("发布来源或版本不匹配，已停止检查");
      const names = acceptedNames(v, this.platform, this.arch);
      const files = raw.assets.filter(
        (a) => a.state === "uploaded" && names.includes(a.name) && a.size > 0,
      );
      if (files.length > 1)
        throw new Problem("存在重复的安装包，请在发布页核对");
      const info: ReleaseInfo = {
        ticket: randomUUID(),
        version: v,
        newer: compareVersions(v, this.current) > 0,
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
        if (!digest)
          info.blocked = file.digest
            ? "发布摘要格式不受支持，请等待带有 SHA-256 的发布。"
            : "未提供校验摘要，无法核实完整性。请等待可验证的发布。";
      } else {
        const system =
          this.platform === "darwin"
            ? "macOS"
            : this.platform === "win32"
              ? "Windows"
              : this.platform;
        info.blocked =
          names.length === 0
            ? "当前平台 " +
              system +
              " " +
              this.arch +
              " 暂无受支持的安装包类型，请保留当前版本。"
            : "该版本没有匹配 " +
              system +
              " " +
              this.arch +
              " 的可用安装包。请在发布页核对架构，勿改用其他平台文件。";
      }
      if (revision !== this.revision) throw new Problem("已有更新的检查");
      this.last = { beta, info, url, expires: this.now() + 1800000 };
      return info;
    } catch (e) {
      if (e instanceof Problem) throw e;
      if (signal?.aborted) throw new Problem("已取消本次版本检查");
      if (e instanceof SyntaxError || e instanceof z.ZodError)
        throw new Problem("发布清单格式或版本验证失败，请核对所选通道和发布页");
      if (e instanceof Error && e.name === "TimeoutError")
        throw new Problem("读取发布清单超时，请检查网络后重试");
      throw new Problem("无法连接公开发布源，请检查网络、证书或代理后重试");
    }
  }
  /** 切换通道或退出后，即使再切回原通道也不能复用旧票据。 */
  clear() {
    this.revision++;
    this.last = undefined;
  }
  /** 过期或缺少摘要的包不能从应用直接发起下载或声称已验证。 */
  get(ticket: string, beta = false) {
    const x = this.last;
    if (x?.info.ticket === ticket && x.beta === beta && x.info.blocked)
      throw new Problem(x.info.blocked);
    if (
      x?.info.ticket !== ticket ||
      x.beta !== beta ||
      !x.url ||
      !x.info.asset?.digest ||
      x.expires <= this.now()
    )
      throw new Problem("发布信息已过期或缺少校验摘要，请重新检查");
    return { url: x.url, asset: x.info.asset, newer: x.info.newer };
  }
}

/** 任何一项文件身份变化都使本次校验作废，不沿用已完成的签名结果。 */
export async function verifyRelease(
  path: string,
  asset: PlatformAsset,
  check: (path: string) => Promise<SignatureEvidence> = releaseIdentity,
): Promise<CheckResult> {
  /** 分别说明失败的阶段，避免把读取错误、摘要不符和换包显示为同一个结果。 */
  function failed(reason: string): CheckResult {
    return {
      complete: false,
      signature: "未检查",
      publisher: "未检查",
      reason,
    };
  }
  if (!asset.digest || !/^[0-9a-f]{64}$/.test(asset.digest))
    return failed("缺少有效的 SHA-256 摘要，请重新检查发布信息");
  // 系统签名工具会在输出中包含所选文件的路径，控制字符不能成为额外的输出字段。
  if (/[\x00-\x1f\x7f]/.test(path))
    return failed("文件路径含控制字符，请重新选择原始安装包");
  if (extname(path).toLowerCase() !== extname(asset.name))
    return failed("文件类型与当前平台不符，请选择 " + asset.name);
  const replaced = "校验期间文件被替换或修改，请保留当前版本并重新下载";
  try {
    const original = await lstat(path, { bigint: true });
    if (!original.isFile() || original.nlink !== 1n)
      return failed("请选择直接下载的普通文件，不接受目录或链接");
    if (original.size !== BigInt(asset.size))
      return failed("安装包大小不符，请核对版本并等待下载完成");
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      /** 路径和已打开的文件描述符都必须始终指向同一份内容。 */
      async function stable() {
        const [opened, named] = await Promise.all([
          file.stat({ bigint: true }),
          lstat(path, { bigint: true }),
        ]);
        return [opened, named].every(
          (s) =>
            s.isFile() &&
            s.nlink === 1n &&
            s.ino === original.ino &&
            s.dev === original.dev &&
            s.size === original.size &&
            s.mtimeNs === original.mtimeNs &&
            s.ctimeNs === original.ctimeNs,
        );
      }
      if (!(await stable())) return failed(replaced);
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const block of file.createReadStream({
        autoClose: false,
        end: asset.size,
      })) {
        bytes += block.length;
        hash.update(block);
      }
      if (!(await stable())) return failed(replaced);
      if (bytes !== asset.size || hash.digest("hex") !== asset.digest)
        return failed(
          "SHA-256 与发布清单不符，请勿安装，核对发布来源并重新下载",
        );
      const evidence = await check(path);
      if (!(await stable())) return failed(replaced);
      const { signature, candidate, installed } = evidence;
      const publisher: CheckResult["publisher"] =
        signature !== "通过"
          ? "未检查"
          : !candidate || !installed
            ? "无法确认"
            : candidate === installed
              ? "与本机一致"
              : "与本机不符";
      const reason =
        signature === "未通过"
          ? "系统未接受这份签名，请向发布方核实"
          : signature !== "通过"
            ? "系统无法核验签名，请在受支持的系统上核对"
            : publisher === "与本机不符"
              ? "发布者与当前安装版本不符，请独立核实签名变更"
              : publisher !== "与本机一致"
                ? "缺少可比较的可信发布者身份，请通过独立渠道核实"
                : undefined;
      return {
        complete: true,
        signature,
        publisher,
        ...(reason && { reason }),
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return failed("所选文件已移动或消失，请重新选择");
    throw new Problem("无法读取所选安装包，请核实文件和权限");
  }
}
