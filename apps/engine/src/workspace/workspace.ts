import { randomUUID } from "node:crypto";
import {
  dailyActions,
  eventStamp,
  type Follow,
  type LocalTodo,
  Problem,
  jenkins,
  mappingKey,
  type WorkspaceRequest,
  type Workspace,
  type WorkIndex,
  type SpaceRecord,
  type StoryInfo,
  type Repository,
  type BuildTarget,
  type JobView,
  type Request,
  type Authentication,
} from "@orbit/protocol";
import {RemoteFiles,forgetRemoteFiles} from "./remote-file";
import { deliveryView } from "./delivery";
import {deliveryCheck} from "./delivery-check";
import {captureEdition, deliveryEdition, deliveryNodes, deliveryBuilds, forgetEditions} from "./delivery-edition";
import { Reader, original } from "../connections/reader";
import type { Host } from "../engine";
import type { Store } from "../store";
import { readStory, readReview, readCi, errorsFor } from "../connections/details";
import {
  inspectRepository,
  selectRepositories,
  validDirectory,
  repository,
} from "./repositories";
/** 从跟踪中的本机构建和禅道成功结果生成可独立跟进的事项。 */
export function extraTodos(db: Store, identity?: string) {
  const result: LocalTodo[] = [];
  // 打开跟进抽屉后窗口仍可能滚动，保存时也要独立确认原对象。
  const single = identity?.startsWith("ci:"),
    exact = single ? db.build(identity!.slice(3)) : undefined,
    recent = single ? [] : db.builds(),
    builds = single
      ? exact
        ? [exact]
        : []
      : [...recent, ...db.followedBuilds(recent)];
  for (const x of builds)
    if (["失败", "不稳定", "提交未确认"].includes(x.status))
      result.push({
        s: 3,
        identity: "ci:" + x.id,
        key: x.id,
        account: x.user,
        who: x.user,
        code: x.number ? "#" + x.number : "待核对",
        repo: x.job.join("/"),
        title: "构建" + x.status,
        status: x.status,
        time: x.time,
      });
  const accounts = single ? [] : db.auths().filter((a) => a.s === 1);
  if (!single)
    for (const x of db.records<SpaceRecord>("workspace")) {
      const story = db.record<StoryInfo>("story", x.id);
      if (!story || !x.authId) continue;
      const account = accounts.find((a) => a.id === x.authId)?.user;
      if (!account) continue;
      for (const task of story.tasks)
        if (
          !["done", "closed", "cancel", "已关闭", "已完成", "已取消"].includes(
            task.status,
          )
        )
          result.push({
            s: 1,
            identity: "task:" + x.authId + ":" + task.id,
            space: x.id,
            key: task.id,
            account,
            who: task.account || task.owner,
            code: "#" + task.id,
            repo: x.name,
            title: task.name,
            status: task.status,
            due: task.due,
            time: story.time,
          });
    }
  for (const x of result) {
    const f = db.record<Follow>("follow", x.identity);
    if (f)
      x.follow =
        f.stamp === eventStamp(x) ? f : { note: f.note, pinned: f.pinned };
  }
  return result;
}
/** 用已核验的认证做短时读取。失效的账号、替换的密钥及关闭后的响应都不能落库。 */
export class WorkspaceService {
  private controllers = new Set<AbortController>();
  private seq = new Map<string, string>();
  readonly remoteFiles:RemoteFiles;
  /** 只共享存储、时钟和主进程能力，读操作不进入后台检查的基准。 */
  constructor(
    private db: Store,
    private host: Host,
    private now = Date.now,
    // 需求换绑和删除时，在同一事务里作废原范围的编排结论。
    private changedScope?: (id: string) => void,
  ) {this.remoteFiles=new RemoteFiles(db,now);}
  /** 结束正在读取的外部资料。 */
  close() {
    this.remoteFiles.close();
    for (const c of this.controllers) c.abort();
    this.seq.clear();
  }
  /** 登录身份随服务重新验证，不允许通过调用方提供的 URL 或请求头读取。 */
  async read<T>(
    id: string,
    kind: 0 | 1 | 3,
    fn: (reader: Reader, a: Authentication) => Promise<T>,
    signal?: AbortSignal,
  ) {
    const a = this.db.auth(id),
      controller = new AbortController();
    if (a.s !== kind) throw new Problem("服务类型不符");
    this.controllers.add(controller);
    const combined = signal
      ? AbortSignal.any([controller.signal, signal])
      : controller.signal;
    try {
      const reader = new Reader(a, await this.host.unlock(a), {
        signal: combined,
        run: randomUUID(),
        way: "手动",
        deadline: () => false,
        progress: () => {},
      });
      const who = await reader.account(false);
      if (
        who.user !== a.user ||
        who.uid !== a.uid ||
        this.db.auth(id).cipher !== a.cipher
      )
        throw new Problem("账号已变化，请重新测试连接");
      const data = await fn(reader, a);
      combined.throwIfAborted();
      if (this.db.auth(id).cipher !== a.cipher)
        throw new Problem("认证已更新，请重新读取");
      return data;
    } finally {
      this.controllers.delete(controller);
    }
  }
  /** 缓存用户实际浏览过的目录，不追加扫描、不保存参数与响应。 */
  cacheJobs(m: Extract<Request, { op: "ciCatalog" }>, views: JobView[]) {
    const key = JSON.stringify([m.authId, m.user, m.folder]),
      jobs = new Map<string, BuildTarget>();
    for (const job of views.flatMap((view) => view.jobs))
      if (!job.folder)
        jobs.set(job.name, {
          authId: m.authId,
          user: m.user,
          job: [...m.folder, job.name],
        });
    this.db.putRecord("jobs", key, [...jobs.values()]);
    return views;
  }
  /** 不允许静默换绑同一需求编号到另一服务。 */
  checkAuth(id: string) {
    if (this.db.records<SpaceRecord>("workspace").some((x) => x.authId === id))
      throw new Problem("请先解除需求工作区的禅道账号关联");
  }
  /** 工作区列表保留最后成功的结果。 */
  index(): WorkIndex {
    const spaces = this.db.records<SpaceRecord>("workspace"),
      stories: Record<string, StoryInfo> = {};
    for (const x of spaces) {
      const story = this.db.record<StoryInfo>("story", x.id);
      if (story) stories[x.id] = story;
    }
    const jobs = this.db
      .records<BuildTarget[]>("jobs")
      .flat()
      .filter((x) => {
        try {
          const a = this.db.auth(x.authId);
          return a.s === jenkins && a.user === x.user;
        } catch {
          return false;
        }
      });
    const todos = extraTodos(this.db);
    return {
      todos,
      actions: dailyActions(
        [...this.db.checklist(), ...todos],
        this.db.summaries.actions(),
        this.now(),
      ),
      spaces,
      repos: this.db.records<Repository>("repo"),
      stories,
      jobs: [...new Map(jobs.map((x) => [mappingKey(x), x])).values()],
    };
  }
  /** 精确查找需求，避免因列表变化取错对象。 */
  space(id: string) {
    const x = this.db.record<SpaceRecord>("workspace", id);
    if (!x) throw new Problem("需求已移除");
    return x;
  }
  /** 保存本地关联，归属或任务查询变更后原同步结果不可复用。 */
  private save(data: Workspace) {
    if (
      data.authId &&
      (this.db.auth(data.authId).s !== 1 || !/^[1-9]\d*$/.test(data.product))
    )
      throw new Problem("关联禅道需填写有效产品 ID");
    const all = this.db.records<SpaceRecord>("workspace");
    if (
      all.some(
        (x) =>
          x.id !== data.id &&
          x.product === data.product &&
          x.number === data.number &&
          x.authId === data.authId,
      )
    )
      throw new Problem("该服务和产品下已有此需求");
    const prior = all.find((x) => x.id === data.id);
    if (new Set(data.links.map((x) => x.id)).size !== data.links.length)
      throw new Problem("重复的资料编号");
    const rebind =
      prior &&
      (prior.authId !== data.authId ||
        prior.product !== data.product ||
        prior.number !== data.number);
    this.db.tx(() => {
      if (
        rebind ||
        (prior &&
          JSON.stringify(prior.taskIds) !== JSON.stringify(data.taskIds))
      )
        this.db.dropRecord("story", data.id);
      if (rebind) {
        this.changedScope?.(data.id);
        forgetRemoteFiles(this.db,data.id);
      }
      this.db.putRecord("workspace", data.id, { ...data, updated: this.now() });
    });
    this.host.refresh();
    return data;
  }
  /** 同一仓库或需求的晚到读取不覆盖更新结果。 */
  private async latest<T>(key: string, load: () => Promise<T>) {
    const token = randomUUID();
    this.seq.set(key, token);
    try {
      const data = await load();
      if (this.seq.get(key) !== token) throw new Problem("已有更新的查询");
      return data;
    } finally {
      if (this.seq.get(key) === token) this.seq.delete(key);
    }
  }
  /** 只通过类型化命令提供关联、原单、详情及本地仓库能力。 */
  async handle(m: WorkspaceRequest) {
    switch (m.op) {
      case "workMatch": {
        // 已有原单在读取时去掉查询和锚点，粘贴匹配采用同一口径，不访问外部链接。
        const u = new URL(m.url);
        return this.db
          .checklist(u.origin + u.pathname.replace(/\/$/, ""))
          .map((x) => x.identity);
      }
      case "deliveryBuilds":
        return deliveryBuilds(this.db,this.space(m.id));
      case "deliveryCheck":
        return deliveryCheck(this.db,this.space(m.id),m.version,this.now);
      case "deliveryRead":
        return deliveryEdition(this.db,this.space(m.id).id,m.version);
      case "deliveryNodes":
        return deliveryNodes(this.db,m.canvas,m.revision);
      case "deliveryPreview":
      case "deliveryFreeze": {
        const view=await captureEdition(this.db,this.space(m.id),m,this.now);
        if(m.op==="deliveryFreeze")this.host.refresh();
        return view;
      }
      case "workDelivery":
        return deliveryView(this.db, this.space(m.id), m.run);
      case "workIndex":
        return this.index();
      case "workSave":
        return this.save(m.data);
      case "workRemove":
        this.seq.delete(m.id);
        this.db.tx(() => {
          this.changedScope?.(m.id);
          forgetEditions(this.db,m.id);
          forgetRemoteFiles(this.db,m.id);
          this.db.dropRecord("workspace", m.id);
          this.db.dropRecord("story", m.id);
        });
        this.host.refresh();
        return;
      case "workOpen": {
        const x = this.space(m.id);
        if (m.link) {
          const doc = x.links.find((d) => d.id === m.link);
          if (!doc) throw new Problem("资料已解绑");
          this.host.open(doc.url);
          return;
        }
        if (!x.authId) throw new Problem("请关联禅道账号");
        const a = this.db.auth(x.authId);
        if (
          a.s !== 1 ||
          (m.task &&
            !this.db
              .record<StoryInfo>("story", m.id)
              ?.tasks.some((t) => t.id === m.task))
        )
          throw new Problem("原单不存在");
        this.host.open(
          original(
            a.host,
            a.host +
              (m.task ? "/task-view-" + m.task : "/story-view-" + x.number) +
              ".html",
          ),
        );
        return;
      }
      case "workSync": {
        const x = this.space(m.id);
        if (!x.authId) throw new Problem("请先关联禅道");
        const result = await this.latest(m.id, () =>
          this.read(x.authId!, 1, (reader, a) => readStory(reader, x, a.host)),
        );
        if (JSON.stringify(x) !== JSON.stringify(this.space(m.id)))
          throw new Problem("本地范围已变更，请重新同步");
        this.db.putRecord("story", m.id, result);
        this.host.refresh();
        return result;
      }
      case "mrInspect": {
        const item = this.db
          .checklist()
          .find((x) => x.identity === m.identity && !x.s);
        if (!item) throw new Problem("合并请求不在当前清单中");
        const conn = this.db.conn(this.db.task(item.task).conn);
        const result = await this.latest(item.identity, () =>
          this.read(conn.authId, 0, (r) =>
            readReview(
              r,
              item.key,
              this.db.record<string>("seenSha", item.identity),
            ),
          ),
        );
        if (!this.db.checklist().some((x) => x.identity === item.identity))
          throw new Problem("清单已更新");
        this.db.putRecord("seenSha", item.identity, result.sha);
        return result;
      }
      case "ciInspect": {
        const run = this.db.build(m.id);
        if (!run || run.user !== this.db.auth(run.authId).user)
          throw new Problem("构建不存在或账号已变更");
        return this.read(run.authId, jenkins, async (r) => {
          const result = await readCi(r, run);
          if (m.logs) await errorsFor(r, run, result);
          return result;
        });
      }
      case "repoGrant": {
        const list = await selectRepositories(this.db, m.path);
        this.host.refresh();
        return list;
      }
      case "repoSelect":
        throw new Problem("请通过桌面端选择目录");
      case "repoOpen":
        return validDirectory(repository(this.db, m.id).path);
      case "repoRefresh": {
        const list: Repository[] = [];
        for (const id of new Set(m.ids)) {
          const repo = repository(this.db, id);
          const current = await this.latest(id, () =>
            inspectRepository(repo.path, id),
          );
          if (repository(this.db, id).path !== current.path || repo.directory && current.directory && repo.directory!==current.directory)
            throw new Problem("仓库已重新关联");
          current.directory ??= repo.directory;
          this.db.putRecord("repo", id, current);
          list.push(current);
        }
        this.host.refresh();
        return list;
      }
      case "repoRemove":
        this.seq.delete(m.id);
        this.db.tx(() => {
          for (const space of this.db.records<SpaceRecord>("workspace"))
            if (space.roots.includes(m.id))
              this.db.putRecord("workspace", space.id, {
                ...space,
                updated: this.now(),
                roots: space.roots.filter((id) => id !== m.id),
              });
          this.db.dropRecord("template:git", "repo:" + m.id);
          this.db.dropRecord("repo", m.id);
        });
        this.host.refresh();
        return;
    }
  }
}
