import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import {
  endpoint,
  gitQueries,
  jenkins,
  scopes,
  supportsServiceOrigin,
  Problem,
  type Authentication,
  type Draft,
  type Entry,
  type Connection,
  type Origin,
} from "../../../packages/protocol/src";

export type Progress = { pages: number; tries: number; scope: string };
export type Context = {
  signal: AbortSignal;
  way: Origin;
  run: string;
  deadline: (ts: number) => boolean;
  progress: (p: Progress) => void;
};
export type Executor = (
  task: Draft,
  c: Connection,
  key: string,
  ctx: Context,
) => Promise<Entry[]>;
export type Transport = (
  url: string,
  options: RequestInit,
) => Promise<Response>;
const scalar = z.union([z.string(), z.number()]).transform(String);
const numeric = scalar.pipe(z.string().regex(/^\d+$/));
const identity = z.object({ id: numeric, username: z.string().min(1) });
const jenkinsIdentity = z.object({
  name: z.string().min(1),
  authenticated: z.boolean(),
  anonymous: z.boolean(),
});
const profile = z.object({
  profile: z.object({ id: numeric, account: z.string().min(1) }),
});
const person = z.object({
  account: z.string(),
  realname: z.string().optional(),
});
const mr = z.object({
  project_id: numeric,
  iid: numeric,
  title: z.string(),
  web_url: z.string(),
  updated_at: z.string(),
  source_branch: z.string(),
  target_branch: z.string(),
  author: z.object({ name: z.string() }),
  draft: z.boolean().optional(),
  work_in_progress: z.boolean().optional(),
  sha: z.string().nullish(),
  state: z.literal("opened"),
});
const bug = z.object({
  id: numeric,
  title: z.string(),
  deleted: scalar.optional(),
  status: z.union([z.string(), z.object({ code: z.string() })]),
  story: z.union([numeric, z.object({ id: numeric })]).nullish(),
  pri: scalar,
  assignedTo: z.union([z.string(), person]).nullish(),
  activatedCount: numeric.optional(),
  deadline: z.string().nullish(),
  lastEditedDate: z.string().nullish(),
  openedDate: z.string().optional(),
});
// 部分禅道版本只返回产品范围内的列表，若明确返回产品字段则逐行复核归属。
const scopedBug = bug.extend({
  product: z.union([numeric, z.object({ id: numeric })]).optional(),
});
const product = z.object({ id: numeric, name: z.string() });
const pageShape = z.object({
  page: z.coerce.number().int().positive(),
  total: z.coerce.number().int().nonnegative(),
  limit: z.coerce.number().int().positive(),
});
/** 避免把内网 HTML 登录页、字段缺失或错误响应识别为成功空列表。 */
function decode<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new Problem("接口响应格式不兼容，请核对版本与权限");
  return r.data;
}
/** 只允许与已验证服务同源、同安装路径的单据，丢弃链接携带的查询与锚点。 */
export function original(base: string, link: string) {
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    throw new Problem("原单地址不受信任");
  }
  const root = endpoint(base);
  if (
    !supportsServiceOrigin(u) ||
    u.username ||
    u.password ||
    !(u.origin + u.pathname).startsWith(root + "/") ||
    !/(\/(?:-\/)?merge_requests\/\d+|\/bug-view-\d+\.html)$/.test(u.pathname)
  )
    throw new Problem("原单地址不受信任");
  return u.origin + u.pathname;
}
/** 对非业务型失败只返回受控分类，杜绝响应体、地址与请求头进入日志。 */
function classify(e: unknown) {
  if (e instanceof Problem) return e;
  const code = String((e as { cause?: { code?: string } })?.cause?.code ?? "");
  if (/CERT|TLS|SSL|SELF_SIGNED|ISSUER|UNABLE_TO_VERIFY/.test(code))
    return new Problem("证书或 TLS 校验失败");
  return new Problem("网络不可达，请检查内网或 VPN 连接，并核对服务地址");
}
/** Retry-After 同时支持秒数与 HTTP 日期。 */
function retryAfter(res: Response) {
  const raw = res.headers.get("retry-after");
  if (!raw) return 0;
  return Math.max(
    0,
    /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now() || 0,
  );
}
/** 仅在向已核验的 Jenkins 发送请求时组装 Basic 认证头。 */
export function jenkinsHeaders(user: string, token: string) {
  return {
    Accept: "application/json",
    Authorization:
      "Basic " + Buffer.from(user + ":" + token).toString("base64"),
  };
}
/** 标记已移出队列或不可见的 Jenkins 项，允许按队列号查找对应历史。 */
export class JenkinsMissing extends Problem {}
/** 单轮只读会话，强制禁用跳转，分页和重试沿用同一执行上下文。 */
export class Reader {
  private counts: Progress = { pages: 0, tries: 0, scope: "验证账号" };
  private base: string;
  /** 默认使用原生 fetch，测试可注入传输层。 */
  constructor(
    private c:
      | Pick<Connection, "s" | "host">
      | Pick<Authentication, "s" | "host" | "user">,
    private token: string,
    private ctx: Context,
    private transport: Transport = fetch,
    private wait: typeof sleep = sleep,
    private timeout = 15000,
  ) {
    this.base =
      endpoint(c.host) +
      (c.s === jenkins ? "" : c.s ? "/api.php/v1" : "/api/v4");
  }
  /** Jenkins 首次请求即发送 Basic 身份，仅在发请求时组装认证头。 */
  private headers(): Record<string, string> {
    const headers = { Accept: "application/json" };
    if (this.c.s === jenkins) return jenkinsHeaders(this.c.user, this.token);
    return this.c.s
      ? { ...headers, Token: this.token }
      : { ...headers, "PRIVATE-TOKEN": this.token };
  }
  /** 统一处理状态、超时、重试和读取完整响应的时限。 */
  private async read(
    path: string,
    params: Record<string, string> = {},
    count = true,
  ) {
    const url = this.base + path + "?" + new URLSearchParams(params);
    const { signal, deadline, progress } = this.ctx;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const timeout = AbortSignal.timeout(this.timeout);
      let retry = 0,
        error: Problem,
        recoverable = false;
      try {
        const r = await this.transport(url, {
          headers: this.headers(),
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.any([timeout, signal]),
        });
        if (r.status === 200) {
          const data: unknown = await r.json();
          if (count) {
            this.counts.pages++;
            progress({ ...this.counts });
          }
          return { data, h: r.headers };
        }
        await r.body?.cancel();
        if (this.c.s === jenkins && r.status === 404)
          throw new JenkinsMissing("Jenkins 项目不存在或无权访问");
        if (this.c.s === jenkins && (r.status === 401 || r.status === 403))
          throw new Problem(
            "Jenkins 认证失败，请检查用户名、API Token 和访问权限",
          );
        if (r.status === 401) throw new Problem("认证失败，请更新令牌");
        if (r.status === 403) throw new Problem("查询权限不足");
        if (r.status >= 300 && r.status < 400)
          throw new Problem("服务重定向已阻止，请使用最终服务根地址");
        recoverable = r.status === 429 || r.status === 408 || r.status >= 500;
        retry = retryAfter(r);
        error = new Problem(
          r.status === 429
            ? "服务限流"
            : r.status === 404
              ? "查询范围或接口不存在，或当前账号无权访问"
              : "服务返回 HTTP " + r.status,
        );
      } catch (e) {
        if (signal.aborted) throw new Problem("已中断");
        if (e instanceof SyntaxError) throw new Problem("接口未返回有效 JSON");
        error = timeout.aborted ? new Problem("连接超时") : classify(e);
        recoverable = timeout.aborted || error.message.startsWith("网络");
      }
      const delay = Math.max(retry, attempt === 0 ? 5000 : 15000);
      if (
        !recoverable ||
        attempt >= 2 ||
        delay > 2147483647 ||
        !deadline(Date.now() + delay)
      )
        throw error;
      await this.wait(delay, undefined, { signal });
      // 实际等待可能因休眠超过预估。发请求前复查，取消的重试不计入次数。
      signal.throwIfAborted();
      if (!deadline(Date.now())) throw error;
      this.counts.tries++;
      progress({ ...this.counts });
    }
  }
  /** 按需查询单据，只接受由引擎按类型组装的相对路径。 */
  async detail(path: string, params: Record<string, string> = {}) {
    if (!path.startsWith("/") || path.includes("..") || path.startsWith("//"))
      throw new Problem("详情路径无效");
    return this.read(path, params, false);
  }
  /** 仅按用户请求读取有限日志，限制传输、解码和内存占用。 */
  async consoleText(path: string) {
    if (this.c.s !== jenkins) throw new Problem("请选择 Jenkins 服务");
    const r = await this.transport(this.base + path + "/consoleText", {
      method: "GET",
      headers: { ...this.headers(), Accept: "text/plain" },
      redirect: "manual",
      signal: AbortSignal.any([
        AbortSignal.timeout(this.timeout),
        this.ctx.signal,
      ]),
    });
    if (
      !r.ok ||
      !r.body ||
      !/^text\/plain\b/i.test(r.headers.get("Content-Type") || "")
    ) {
      await r.body?.cancel();
      throw new Problem("无法读取纯文本日志，请核对登录和权限");
    }
    const stream = r.body.getReader(),
      decoder = new TextDecoder();
    let left = 512 * 1024,
      result = "";
    try {
      while (left > 0) {
        const { done, value } = await stream.read();
        if (done) break;
        result += decoder.decode(value.slice(0, left), { stream: true });
        left -= value.length;
      }
      return { text: result + decoder.decode(), truncated: left <= 0 };
    } finally {
      await stream.cancel().catch(() => {});
    }
  }
  /** 只读元数据使用引擎构造的 API 路径，沿用超时和重定向限制。 */
  async jenkinsGet(path: string, tree: string) {
    if (this.c.s !== jenkins) throw new Problem("请选择 Jenkins 服务");
    return (await this.read(path + "/api/json", { tree }, false)).data;
  }
  /** Jenkins 的参数页可能以 405 返回表单。仅此只读入口接受该状态，表单结构由调用方严格核对。 */
  async jenkinsBuildForm(path: string) {
    if (this.c.s !== jenkins) throw new Problem("请选择 Jenkins 服务");
    const { signal } = this.ctx;
    const timeout = AbortSignal.timeout(this.timeout);
    try {
      const response = await this.transport(
        this.base + path + "/build?delay=0sec",
        {
          method: "GET",
          headers: { ...this.headers(), Accept: "text/html" },
          redirect: "manual",
          signal: AbortSignal.any([signal, timeout]),
        },
      );
      if (
        ![200, 405].includes(response.status) ||
        !/^text\/html\b/i.test(response.headers.get("content-type") ?? "")
      ) {
        await response.body?.cancel();
        throw new Problem(
          "无法读取 Jenkins 参数页，请核对构建权限（HTTP " +
            response.status +
            "）",
        );
      }
      return await response.text();
    } catch (e) {
      if (signal.aborted) throw new Problem("已中断");
      if (timeout.aborted) throw new Problem("读取 Jenkins 参数页超时");
      throw classify(e);
    }
  }
  /** 核实真实身份，连接测试另查一页列表验证读取权限。 */
  async account(probe: boolean) {
    // 只取身份字段，避免接收包含请求头、认证详情或权限列表的完整响应。
    if (this.c.s === jenkins) {
      const result = await this.read(
        "/whoAmI/api/json",
        {
          tree: "name,authenticated,anonymous",
        },
        false,
      );
      const who = decode(jenkinsIdentity, result.data);
      if (!who.authenticated || who.anonymous)
        throw new Problem("Jenkins 未识别登录身份，请检查用户名和 API Token");
      if (who.name !== this.c.user)
        throw new Problem("Jenkins 返回的账号与用户名不一致，请核对登录账号");
      return { user: who.name, uid: who.name };
    }
    const { data } = await this.read("/user", {}, false);
    if (this.c.s === 0) {
      const who = decode(identity, data);
      if (probe)
        decode(
          z.array(mr),
          (
            await this.read("/merge_requests", {
              scope: "all",
              state: "opened",
              reviewer_id: who.id,
              per_page: "1",
            })
          ).data,
        );
      return { user: who.username, uid: who.id };
    }
    const who = decode(profile, data).profile;
    if (probe) {
      const page = decode(
        pageShape.extend({ products: z.array(product) }),
        (await this.read("/products", { page: "1", limit: "1" })).data,
      );
      if (page.products.length)
        decode(
          pageShape.extend({ bugs: z.array(bug) }),
          (
            await this.read("/products/" + page.products[0].id + "/bugs", {
              page: "1",
              limit: "1",
              browseType: "all",
            })
          ).data,
        );
    }
    return { user: who.account, uid: who.id };
  }
  /** 按项目 ID 和项目内编号合并重叠范围，读取完全部分页才返回。 */
  private async git(t: Draft, who: string) {
    const origin = new URL(this.c.host).origin;
    const results = new Map<string, Entry>();
    for (const { kind, path: target } of gitQueries(t)) {
      this.counts.scope = scopes[0][kind] + (target ? " · " + target : "");
      this.ctx.progress({ ...this.counts });
      const path =
        (kind < 2
          ? ""
          : (kind === 2 ? "/projects/" : "/groups/") +
            encodeURIComponent(target)) + "/merge_requests";
      // 同一请求跨页重复说明分页不完整，不同范围命中同一 MR 则只合并一次。
      const seen = new Set<string>();
      for (let page = 1; ; page++) {
        const query: Record<string, string> = {
          scope: "all",
          state: "opened",
          page: String(page),
          per_page: "100",
          order_by: "created_at",
          sort: "asc",
        };
        if (kind === 0) query.reviewer_id = who;
        if (kind === 1) query.assignee_id = who;
        const { data, h } = await this.read(path, query);
        const reportedPage = h.get("x-page");
        if (reportedPage && Number(reportedPage) !== page)
          throw new Problem("分页序号异常");
        const rows = decode(z.array(mr), data);
        for (const row of rows) {
          const key = row.project_id + ":" + row.iid;
          if (seen.has(key)) throw new Problem("分页数据重复，请稍后重试");
          seen.add(key);
          // GitLab 可能返回部署时配置的域名，原单沿用当前连接的协议、主机和端口。
          const link = URL.parse(row.web_url);
          if (
            !link ||
            (link.protocol !== "http:" && link.protocol !== "https:") ||
            link.username ||
            link.password
          )
            throw new Problem("原单地址不受信任");
          const url = original(this.c.host, origin + link.pathname);
          if (!url.endsWith("/merge_requests/" + row.iid))
            throw new Problem("原单编号不匹配");
          const repo = url
            .slice(this.c.host.length + 1)
            .replace(/\/(-\/)?merge_requests\/\d+$/, "");
          const isDraft =
            row.draft ??
            row.work_in_progress ??
            /^(draft|wip):/i.test(row.title);
          results.set(key, {
            key,
            s: 0,
            code: "!" + row.iid,
            title: row.title,
            who: row.author.name,
            updated: row.updated_at,
            repo,
            status: isDraft ? "草稿" : "开放",
            from: row.source_branch,
            to: row.target_branch,
            sha: row.sha || undefined,
            draft: isDraft,
            reviewRequested: kind === 0 || !!results.get(key)?.reviewRequested,
            assigned: kind === 1 || !!results.get(key)?.assigned,
            matches: [...(results.get(key)?.matches ?? []), this.counts.scope],
            url,
          });
        }
        const nxt = h.get("x-next-page");
        if (nxt && Number(nxt) !== page + 1) throw new Problem("分页序号异常");
        const more =
          nxt ||
          h.get("link")?.includes('rel="next"') ||
          Number(h.get("x-total-pages")) > page ||
          (nxt === null && rows.length === 100);
        if (!more) {
          if (h.get("x-total") && Number(h.get("x-total")) !== seen.size)
            throw new Problem("查询期间数量变化，请重试");
          break;
        }
        if (!rows.length) throw new Problem("分页读取不完整");
      }
    }
    return [...results.values()];
  }
  /** 禅道 v1 必须与声明总数一致，防止默认页大小和服务限制导致漏读。 */
  private async pages<T extends typeof product | typeof bug | typeof scopedBug>(
    path: string,
    field: "products" | "bugs",
    schema: T,
    params: Record<string, string>,
    consume: (row: z.output<T>) => void,
  ) {
    const ids = new Set<string>();
    let expected: number | undefined;
    for (let i = 1; ; i++) {
      const { data } = await this.read(path, {
        ...params,
        page: String(i),
        limit: "100",
      });
      const { page, total } = decode(pageShape, data);
      if (expected === undefined) expected = total;
      if (page !== i || expected !== total)
        throw new Problem("分页发生变化，请重试");
      const rows = decode(
        z.array(schema),
        (data as Record<string, unknown>)[field],
      );
      for (const row of rows) {
        const key = (row as { id: string }).id;
        if (ids.has(key)) throw new Problem("分页数据重复，请重试");
        ids.add(key);
        consume(row as z.output<T>);
      }
      if (ids.size === expected) break;
      if (!rows.length || ids.size > expected)
        throw new Problem("分页读取不完整");
    }
  }
  /** 编排只访问获准产品的缺陷分页，产品内其余需求不进入产物。 */
  async scopedBugs(productId: string, story: string) {
    if (
      this.c.s !== 1 ||
      ![productId, story].every((x) => /^[1-9]\d*$/.test(x))
    )
      throw new Problem("请核对禅道产品和需求");
    const data: { code: string; priority: string; status: string }[] = [];
    await this.pages(
      "/products/" + productId + "/bugs",
      "bugs",
      scopedBug,
      { browseType: "all" },
      (b) => {
        const product =
          typeof b.product === "string" ? b.product : b.product?.id;
        if (product !== undefined && product !== productId)
          throw new Problem("缺陷所属产品与授权不一致，请核对服务");
        if (b.deleted === "1") return;
        if (b.story === undefined)
          throw new Problem("缺少需求关联字段，无法核对全部缺陷");
        if ((typeof b.story === "string" ? b.story : b.story?.id) !== story)
          return;
        const status = typeof b.status === "string" ? b.status : b.status.code;
        if (!["active", "closed", "resolved"].includes(status))
          throw new Problem("缺陷状态未知");
        data.push({
          code: "#" + b.id,
          priority: b.pri === "0" ? "未设置" : "P" + b.pri,
          status,
        });
      },
    );
    return data;
  }
  /** 在内存筛选指派、需求、状态和优先级，只提取列表字段，不保留复现正文。 */
  private async zen(t: Draft, account: string) {
    const products: z.infer<typeof product>[] = [];
    this.counts.scope = "产品列表";
    this.ctx.progress({ ...this.counts });
    await this.pages("/products", "products", product, { browse: "all" }, (p) =>
      products.push(p),
    );
    const result = new Map<string, Entry>();
    for (const p of products) {
      this.counts.scope = "产品 #" + p.id;
      this.ctx.progress({ ...this.counts });
      await this.pages(
        "/products/" + p.id + "/bugs",
        "bugs",
        bug,
        { browseType: "all" },
        (b) => {
          if (b.deleted === "1") return;
          if (t.scope === 0 && b.assignedTo === undefined)
            throw new Problem("缺少指派字段，无法确认查询结果");
          if (t.scope === 1 && b.story === undefined)
            throw new Problem("缺少关联需求，无法确认查询结果");
          const status =
            typeof b.status === "string" ? b.status : b.status.code;
          if (!["active", "resolved", "closed"].includes(status))
            throw new Problem("未知 Bug 状态");
          const owner =
            typeof b.assignedTo === "string"
              ? b.assignedTo
              : b.assignedTo?.account;
          const story = typeof b.story === "string" ? b.story : b.story?.id;
          if (t.scope === 0 ? owner !== account : story !== t.target) return;
          const priority = b.pri === "0" ? "未设置" : "P" + b.pri;
          if (t.priority !== "全部优先级" && t.priority !== priority) return;
          const state =
            status === "active"
              ? "激活"
              : status === "resolved"
                ? "已解决"
                : "已关闭";
          if (
            t.status === "未关闭"
              ? status === "closed"
              : t.status !== "全部状态" && t.status !== state
          )
            return;
          result.set(b.id, {
            key: b.id,
            s: 1,
            code: "#" + b.id,
            title: b.title,
            repo: p.name,
            assigned: owner === account,
            productId: String(p.id),
            who: owner || "未指派",
            status: state,
            priority,
            deadline:
              b.deadline && b.deadline !== "0000-00-00"
                ? b.deadline
                : undefined,
            story,
            updated: b.lastEditedDate || b.openedDate || "",
            activations:
              b.activatedCount == null ? undefined : Number(b.activatedCount),
            url: this.c.host + "/bug-view-" + b.id + ".html",
          });
        },
      );
    }
    return [...result.values()];
  }
  /** 查询前复核令牌身份，以免不同账号的结果共用比较基准。 */
  async collect(t: Draft, c: Connection) {
    if (this.c.s !== c.s || t.s !== c.s)
      throw new Problem("请选择已验证的同类服务");
    const who = await this.account(false);
    if (who.uid !== c.uid || who.user !== c.user)
      throw new Problem("账号已变化，请重新绑定连接");
    return c.s ? this.zen(t, who.user) : this.git(t, who.uid);
  }
}
/** 内置执行器读完整页，任何一页失败都会拒绝整轮结果。 */
export const collect: Executor = (t, c, key, ctx) =>
  new Reader(c, key, ctx).collect(t, c);
