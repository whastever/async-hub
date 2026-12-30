import { createHash, randomUUID } from "node:crypto";
import {
  Problem,
  remoteFileLimit,
  type FileAccess,
  type RemoteFileList,
  type RemoteFileRef,
  type RemoteFileRequest,
  type SpaceRecord,
} from "@orbit/protocol";
import type { Store } from "../store";

type Stored = RemoteFileRef & { principal: string };
type Target = {
  address: string;
  principal: string;
  expires?: number;
  since?: number;
  endpoint: URL;
  authorization?: string;
};
type Index = { key: string; files: Stored[] };
const changed = "文件版本或内容已变化，请按新版本另行引用";
const stale = "需求或引用已变化，请刷新后重新核对";
const allowed = new Set([
  "x-oss-signature-version",
  "x-oss-credential",
  "x-oss-date",
  "x-oss-expires",
  "x-oss-security-token",
  "x-oss-signature",
  "x-oss-additional-headers",
]);

/** 本机相等性比较，令牌、密码和签名 URL 不进入持久化记录。 */
function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** 只消费已签发的当前对象 GET 链接。禁止借查询参数选择旧版、变换内容或列出其他对象。 */
function signed(url: URL) {
  const fields = url.searchParams;
  const invalid = new Problem(
    "需要 OSS V4 当前文件的临时 GET 链接，不支持额外操作、旧版本或自定义请求头",
  );
  for (const [k, v] of fields) {
    if (
      !allowed.has(k) ||
      !v ||
      fields.getAll(k).length !== 1 ||
      /[\p{C}]/u.test(v)
    )
      throw invalid;
  }
  const credential = fields.get("x-oss-credential")?.split("/") ?? [];
  const date = fields.get("x-oss-date") ?? "";
  const ttl = fields.get("x-oss-expires") ?? "";
  const extra = fields.get("x-oss-additional-headers");
  if (
    fields.get("x-oss-signature-version") !== "OSS4-HMAC-SHA256" ||
    !/^[a-f0-9]{64}$/i.test(fields.get("x-oss-signature") ?? "") ||
    !/^\d{8}T\d{6}Z$/.test(date) ||
    !/^[1-9]\d{0,5}$/.test(ttl) ||
    credential.length !== 5 ||
    !credential[0] ||
    credential[1] !== date.slice(0, 8) ||
    !credential[2] ||
    credential[3] !== "oss" ||
    credential[4] !== "aliyun_v4_request" ||
    (extra && extra !== "host")
  )
    throw invalid;
  const since = Date.parse(
    date.replace(
      /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/,
      "$1-$2-$3T$4:$5:$6Z",
    ),
  );
  if (
    !Number.isFinite(since) ||
    new Date(since).toISOString().replace(/[-:]|\.\d{3}/g, "") !== date
  )
    throw invalid;
  return {
    principal: hash(["OSS", credential[0]]),
    since,
    expires: since + Number(ttl) * 1000,
  };
}

/** 先检查原始路径，再使用 URL。只放行单个明确目标，本机回环可接本地服务。 */
function targetOf(access: FileAccess): Target {
  const raw = access.address;
  const incorrect = new Problem(
    "请提供单个文件的最终 HTTPS 地址，不能内嵌账号、路径跳转、片段或目录",
  );
  const path = raw.match(/^https?:\/\/[^/?#@]+(\/[^?#]+)(?:\?.+)?$/i)?.[1];
  if (!path || /[\s\\#\p{C}]/u.test(raw)) throw incorrect;
  const endpoint = URL.parse(raw);
  if (
    !endpoint ||
    endpoint.username ||
    endpoint.password ||
    (endpoint.protocol !== "https:" &&
      !(
        endpoint.protocol === "http:" &&
        ["127.0.0.1", "[::1]"].includes(endpoint.hostname)
      ))
  )
    throw incorrect;
  for (const segment of path.slice(1).split("/")) {
    let name: string;
    try {
      name = decodeURIComponent(segment);
    } catch {
      throw incorrect;
    }
    if (
      !name ||
      name === "." ||
      name === ".." ||
      /[/\\?#\p{C}]|%[a-f\d]{2}/iu.test(name)
    )
      throw incorrect;
  }
  const address = endpoint.origin + endpoint.pathname;
  if (address.length > 4096) throw incorrect;
  if (access.kind === "OSS") return { address, endpoint, ...signed(endpoint) };
  if (
    raw.includes("?") ||
    access.user.includes(":") ||
    /[\p{Cc}\p{Cf}]/u.test(access.user + access.password)
  )
    throw new Problem("WebDAV 请使用无查询参数的文件地址和独立账号、应用密码");
  return {
    address,
    endpoint,
    principal: hash(["WebDAV", access.user]),
    authorization:
      "Basic " +
      Buffer.from(access.user + ":" + access.password, "utf8").toString(
        "base64",
      ),
  };
}

/** 所有失败原因均由本机产生，不回显响应页、请求参数和认证信息。 */
function checkHeaders(res: Response, kind: FileAccess["kind"], prior?: Stored) {
  const status = res.status;
  if (status === 401 || status === 403)
    throw new Problem("访问授权已失效或权限不足，请重新核实来源");
  if (status >= 300 && status < 400)
    throw new Problem("来源返回重定向，已停止，请使用最终地址");
  if (status === 404 || status === 410)
    throw new Problem("远端文件不存在或已移除");
  if (status === 412) throw new Problem(changed);
  if (status !== 200)
    throw new Problem("需完整的单文件响应，服务返回 HTTP " + status);
  const h = res.headers;
  if (
    h.has("content-range") ||
    (h.has("transfer-encoding") && h.has("content-length")) ||
    (h.has("content-encoding") &&
      h.get("content-encoding")?.toLowerCase() !== "identity")
  )
    throw new Problem("响应编码或分段范围无法核对，已停止");
  const raw = h.get("content-length");
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new Problem("文件长度未知或无效，已停止");
  const size = Number(raw);
  if (size > remoteFileLimit)
    throw new Problem(
      "文件超过 " + remoteFileLimit / 1024 + " KiB 预览上限，已停止",
    );
  const etag = h.get("etag");
  if (!etag || !/^"[\x21\x23-\x7e]{1,512}"$/.test(etag))
    throw new Problem("缺少可比对的强 ETag，无法固定版本");
  const id = kind === "OSS" ? h.get("x-oss-version-id") : null;
  const version = id === null || id === "null" ? undefined : id;
  if (version !== undefined && !/^[a-z0-9_+=./-]{1,512}$/i.test(version))
    throw new Problem("OSS 版本标识无效");
  if (
    prior &&
    (size !== prior.size || etag !== prior.etag || version !== prior.version)
  )
    throw new Problem(changed);
  return { size, etag, version };
}

/** 有效期在发起和返回前各核对一次，服务端提前撤权仍以实际响应为准。 */
function valid(target: Target, now: number) {
  if (target.expires !== undefined && target.expires <= now)
    throw new Problem("OSS 临时授权已过期，请重新获取同一文件的链接");
  if (target.since !== undefined && target.since > now)
    throw new Problem("OSS 临时授权尚未生效，请核对时间");
}

/** 无缓存条件读取。仅在实收长度、强版本标识与正文摘要全部一致后给本次预览解码。 */
async function readExact(
  target: Target,
  access: FileAccess,
  prior: Stored | undefined,
  signal: AbortSignal,
  now: () => number,
) {
  const headers: Record<string, string> = {
    "Accept-Encoding": "identity",
    "Cache-Control": "no-store, no-cache",
  };
  if (target.authorization) headers.Authorization = target.authorization;
  if (prior) headers["If-Match"] = prior.etag;
  valid(target, now());
  const timer = AbortSignal.timeout(15000);
  let response: Response | undefined;
  try {
    response = await fetch(target.endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.any([signal, timer]),
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
    });
    const meta = checkHeaders(response, access.kind, prior);
    // 远端可以控制版本头。不能把回显的认证内容当作版本标识带入本机记录。
    const secrets =
      access.kind === "WebDAV"
        ? [access.password, target.authorization!.slice(6)]
        : [
            target.endpoint.searchParams.get("x-oss-security-token"),
            target.endpoint.searchParams.get("x-oss-signature"),
            target.endpoint.searchParams.get("x-oss-credential")?.split("/")[0],
          ];
    if (
      [meta.etag.slice(1, -1), meta.version].some(
        (field) =>
          field &&
          secrets.some(
            (secret) =>
              secret &&
              (field === secret ||
                (secret.length >= 8 &&
                  (field.includes(secret) ||
                    field.includes(encodeURIComponent(secret))))),
          ),
      )
    )
      throw new Problem("文件版本头含本次授权信息，已拒绝保存");
    const data = Buffer.alloc(meta.size);
    let n = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength > data.length - n)
            throw new Problem("实收超过声明长度，已停止");
          data.set(value, n);
          n += value.byteLength;
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    if (n !== meta.size) throw new Problem("传输不完整，文件长度与声明不符");
    valid(target, now());
    const digest = createHash("sha256").update(data).digest("hex");
    if (prior && digest !== prior.digest) throw new Problem(changed);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new Problem("仅支持 UTF-8 文本交付物");
    }
    if (/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || !text.trim())
      throw new Problem("文件为空或不是可预览的纯文本");
    return { meta: { ...meta, digest }, text };
  } catch (e) {
    if (e instanceof Problem) throw e;
    throw new Problem(
      timer.aborted
        ? "文件读取超时，未采用部分内容"
        : "连接失败或文件传输中断，未采用部分内容",
    );
  } finally {
    if (response?.body && !response.bodyUsed)
      await response.body.cancel().catch(() => {});
  }
}

/** 固定引用与需求同域，重绑或移除时清除本机入口。永远不删除远端文件。 */
export function forgetRemoteFiles(db: Store, id: string) {
  db.dropRecord("remoteFile", id);
}

/** 本次确认只绑定确切请求与本机修订，关闭引擎后不恢复任何许可或未完成请求。 */
export class RemoteFiles {
  private permits = new Map<string, { request: string; until: number }>();
  private closing = new AbortController();
  /** 使用引擎唯一存储和时钟。 */
  constructor(
    private db: Store,
    private now: () => number,
  ) {}
  /** 丢弃授权并中止在途传输。 */
  close() {
    this.permits.clear();
    this.closing.abort();
  }
  /** 缺失的引用和换绑的工作区都不能通过旧卡片继续访问。 */
  private current(id: string) {
    if (this.closing.signal.aborted) throw new Problem("文件读取已结束");
    const space = this.db.record<SpaceRecord>("workspace", id);
    if (!space) throw new Problem("需求已移除");
    const index = this.db.record<Index>("remoteFile", id);
    const revision = hash([
      space.id,
      space.authId,
      space.product,
      space.number,
      space.updated,
      index?.key,
    ]);
    const records = index?.files ?? [];
    const view: RemoteFileList = {
      revision,
      files: records.map(({ principal, ...r }) => r),
    };
    return { space, records, view };
  }
  /** 新版本单独登记。确认时和响应到达后再次比较版本，迟到失败也不得覆盖新状态。 */
  async handle(command: RemoteFileRequest, permit?: string | string[]) {
    const { id, action: a } = command;
    const { records, view, space } = this.current(id);
    if (a.kind === "list") return view;
    if (view.revision !== a.revision) throw new Problem(stale);
    const prior =
      a.kind === "pin" ? undefined : records.find((x) => x.id === a.ref);
    if (a.kind !== "pin" && !prior) throw new Problem(stale);
    const target = a.kind === "remove" ? undefined : targetOf(a.access);
    if (
      prior &&
      target &&
      a.kind === "preview" &&
      (prior.kind !== a.access.kind ||
        prior.address !== target.address ||
        prior.principal !== target.principal)
    )
      throw new Problem(
        "来源地址、账号或文件路径不一致，请为新来源单独建立引用",
      );
    const now = this.now();
    if (permit === "preview") {
      for (const [k, v] of this.permits)
        if (v.until <= now) this.permits.delete(k);
      const token = randomUUID();
      this.permits.set(token, { request: hash(command), until: now + 120000 });
      const detail = [
        "需求 #" + space.number + " · " + space.name,
        (a.kind === "remove" ? prior!.kind : a.access.kind) +
          " · " +
          (target?.address ?? prior!.address),
        ...(prior ? ["本机版本摘要 " + prior.digest] : []),
        a.kind === "remove"
          ? "仅解除本机引用，远端文件保持不变。"
          : "只发一次 GET，最多 " +
            remoteFileLimit / 1024 +
            " KiB。" +
            (a.access.kind === "WebDAV"
              ? "将使用本次输入的 WebDAV 账号和密码。"
              : "将使用本次临时签名。"),
        a.kind === "preview"
          ? "校验后仅显示本次文本，不发给模型。"
          : a.kind === "pin"
            ? "只保存来源和版本信息，不保存正文或授权。"
            : "",
      ]
        .filter(Boolean)
        .join("\n");
      return { confirmation: { token, detail } };
    }
    if (typeof permit !== "string") throw new Problem("需要本次原生确认");
    const lease = this.permits.get(permit);
    this.permits.delete(permit);
    if (!lease || lease.request !== hash(command) || lease.until <= now)
      throw new Problem("本次确认失效，请重新核对");
    /** 单次写入保存新指纹和文件索引，不保存临时预览。 */
    const save = (files: Stored[]) => {
      if (this.current(id).view.revision !== a.revision)
        throw new Problem(stale);
      // 最后一条移除后也推进版本，空列表不能让旧请求重新有效。
      this.db.putRecord("remoteFile", id, { key: randomUUID(), files });
      return this.current(id).view;
    };
    if (a.kind === "remove") return save(records.filter((x) => x.id !== a.ref));
    if (a.kind === "pin" && records.length >= 100)
      throw new Problem("本需求的远端引用已达 100 项，请先解除不需要的引用");
    let result;
    try {
      result = await readExact(
        target!,
        a.access,
        prior,
        this.closing.signal,
        this.now,
      );
    } catch (e) {
      if (prior && e instanceof Problem) {
        prior.checked = this.now();
        prior.problem = e.message;
        save(records);
      }
      throw e;
    }
    if (prior) {
      delete prior.problem;
      prior.checked = this.now();
      return {
        ...save(records),
        preview: { ref: prior.id, text: result.text },
      };
    }
    if (
      records.some(
        (r) =>
          r.kind === a.access.kind &&
          r.address === target!.address &&
          r.principal === target!.principal &&
          r.etag === result.meta.etag &&
          r.digest === result.meta.digest &&
          r.version === result.meta.version,
      )
    )
      throw new Problem("该文件版本已引用，请在原记录中核对预览");
    return save([
      {
        id: randomUUID(),
        address: target!.address,
        principal: target!.principal,
        kind: a.access.kind,
        ...result.meta,
        created: this.now(),
        checked: this.now(),
      },
      ...records,
    ]);
  }
}
