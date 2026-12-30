import { dirname, join } from "node:path";
import { realpathSync, lstatSync } from "node:fs";
import {
  Problem,
  candidates,
  redact,
  type DeliveryChoice,
  type DeliveryBuild,
  type BuildRun,
  type BuildRequest,
  type Workspace,
  type DeliveryEdition,
  type DeliveryTree,
  type DemandBoard,
  type SpaceRecord,
  type WorkspaceRequest,
} from "@orbit/protocol";
import type { Store, ProjectRoot } from "../store";
import { fingerprint } from "../agent/agent-access";
import { identity, projectRootAvailable } from "../development/project-folders";
import { deliveryGit } from "../development/project-worktree";
import { allowed } from "../development/project-write-files";
import { repository } from "./repositories";
import { buildBinding } from "../builds/build-version";

const changed = "范围或本机版本已变化，请重新预览";
type Capture = Extract<
  WorkspaceRequest,
  { op: "deliveryPreview" | "deliveryFreeze" }
>;

/** 只沿工作区编号与不可变版本读取。移除再新建时没有历史关联可继承。 */
export function deliveryEdition(db: Store, space: string, version?: number) {
  const latest = db.record<number>("deliveryVersion", space) ?? 0;
  if (!version && !latest) return null;
  const item = db.record<DeliveryEdition>(
    "deliveryEdition",
    space + ":" + (version ?? latest),
  );
  if (
    !item ||
    item.space !== space ||
    item.version !== (version ?? latest) ||
    item.version > latest
  )
    throw new Problem("清单版本不可用，不能改用最近的记录");
  return item;
}

/** 只保留当前需求身份和修订摘要，显示名、路径和正文不作为相等依据。 */
export function editionStory(space: SpaceRecord) {
  return {
    number: space.number,
    product: space.product,
    updated: space.updated,
    revision: fingerprint(space),
    identity: fingerprint([space.authId, space.product, space.number]),
  };
}

/** 来源被撤权时不从旧版本恢复其节点名。 */
function demandBoard(db: Store, canvas: string, revision: number) {
  const b = db.record<DemandBoard>("demand", canvas);
  if (!b || b.revision !== revision || db.discussions.blocked(b.id))
    throw new Problem("需求画布已变化或来源失效，请重新选择");
  db.demandSources.mask(b);
  return b;
}

/** 只有主动选定画布后才读取节点列表。 */
export function deliveryNodes(db: Store, canvas: string, revision: number) {
  return demandBoard(db, canvas, revision).nodes.map((n) => ({
    id: n.id,
    name: redact(n.name),
  }));
}

/** 绑定当时画布修订和节点自身的输入版本。其他节点更新不会被当作本节点的新成果。 */
export function demandIdentity(
  db: Store,
  link: NonNullable<DeliveryChoice["demand"]>,
) {
  const board = demandBoard(db, link.canvas, link.revision);
  const node = board.nodes.find((n) => n.id === link.node);
  if (!node) throw new Problem("需求节点已移除");
  const adopted = board.work?.outputs
    .filter((x) => x.node === node.id && x.adopted)
    .map((x) => [x.version, x.attempt]);
  return {
    canvas: link.canvas,
    revision: link.revision,
    node: link.node,
    nodeRevision: node.revision,
    stamp: fingerprint([node, adopted]),
  };
}

/** 比对引擎记录的真实执行树和最近一次完成的轮次。明确选用时才能引用会话，绝不从仓库名推断。 */
function fromThread(
  db: Store,
  space: SpaceRecord,
  id: string,
  common: string,
  admin: string,
  root: ProjectRoot,
) {
  const t = db.chatThread(id);
  if (
    !space.threads.includes(id) ||
    t.archived ||
    !t.projectId ||
    !t.snapshot?.direct
  )
    throw new Problem("请选择已关联并实际使用当前工作树的开发对话");
  const item = db.changes.delivery(
    id,
    t.projectId,
    t.snapshot.folderId,
    fingerprint([common, admin]),
    fingerprint({
      id: t.snapshot.folderId,
      path: root.path,
      identity: root.identity,
    }),
    t.snapshot.worktree,
  );
  if (!item)
    throw new Problem(
      "所选对话缺少该工作树的已完成开发轮次，请核对工作树或取消对话关联",
    );
  return item;
}

/** 未提交内容只取状态、受限文件名和元数据摘要，隐藏敏感路径，不读取或保存文件正文。 */
export function changes(
  path: string,
  repo: Awaited<ReturnType<typeof deliveryGit>>["repo"],
) {
  const dirty: DeliveryTree["dirty"] = [];
  const values = [];
  for (const [name, flags] of repo.dirty) {
    let safe = allowed(name, []);
    // 只对仍位于本工作树的真实父目录取元数据，防止中途替换为指向外部的链接。
    if (safe)
      try {
        const parent = dirname(join(path, name));
        safe = realpathSync.native(parent) === parent;
      } catch {
        safe = false;
      }
    const meta = safe
      ? lstatSync(join(path, name), { bigint: true, throwIfNoEntry: false })
      : undefined;
    values.push([
      name,
      flags,
      repo.index.get(name),
      meta &&
        [meta.dev, meta.ino, meta.size, meta.mtimeNs, meta.ctimeNs].map(String),
    ]);
    // 展示有上限，确认摘要仍覆盖所有变动。
    if (dirty.length < 200)
      dirty.push({ path: safe ? name : "受限路径", ...flags });
  }
  return {
    dirty,
    count: values.length,
    changes: fingerprint(values),
    conflicts: [...repo.index.values()].includes("conflict"),
  };
}

/** 从父仓提交树和本机索引分别分辨 gitlink，只有用户也选了精确子路径才连接其工作树。 */
export function moduleLinks(
  parent: string,
  git: Awaited<ReturnType<typeof deliveryGit>>,
  paths: Map<string, string>,
) {
  const links: DeliveryTree["links"] = [];
  for (const path of new Set([...git.links.keys(), ...git.repo.modules])) {
    const entry = git.repo.index.get(path);
    links.push({
      path: allowed(path, []) ? path : "受限子模块",
      head: git.links.get(path),
      index: entry?.startsWith("160000 ") ? entry.slice(7) : undefined,
      conflict: entry === "conflict" || undefined,
      child: paths.get(join(parent, path)),
    });
  }
  return links;
}

/** 构建号可能尚未取得。服务和账号失效时绝不从另一个同名 Job 借用回执。 */
export function buildEvidence(db: Store, b: BuildRun): DeliveryBuild {
  let service = "";
  try {
    const a = db.auth(b.authId);
    if (a.s === 3 && a.user === b.user) service = a.host;
  } catch {
    /* 旧记录仍能查阅编号。 */
  }
  return {
    id: b.id,
    job: redact(b.job.join("/")),
    environment: b.environment,
    queue: b.queue,
    number: b.number,
    status: b.status,
    target: service
      ? fingerprint([b.id, b.authId, service, b.user, b.job])
      : "",
    sha:
      service && b.number && b.revision?.binding === buildBinding(b)
        ? b.revision.sha
        : undefined,
  };
}

/** 构建候选只包含明确关联的本机提交，覆盖最近一百条外的历史，不传递参数或用户凭据。 */
export function deliveryBuilds(db: Store, space: SpaceRecord) {
  return [...new Set(space.runs)].flatMap((id) => {
    const b = db.build(id);
    return b ? [buildEvidence(db, b)] : [];
  });
}

/** 重新核对登记的文件系统身份，避免用被替换的同名目录重建提交范围。 */
export async function scanDeliveryTree(
  db: Store,
  id: string,
  target: string,
  base?: string,
) {
  const r = repository(db, id);
  try {
    const root = { id: r.id, path: r.path, identity: identity(r.path) };
    if (r.directory && r.directory !== fingerprint(root.identity))
      throw new Problem("目录已替换，请重新选择目录");
    const git = await deliveryGit(root, target, base);
    return { r, root, git };
  } catch (e) {
    throw new Problem(
      redact(r.name) +
        " · " +
        (e instanceof Problem ? e.message : "工作树不可用，请重新选择目录"),
    );
  }
}

/** 不从界面接收磁盘路径。相同工作树不能重复选择，共用对象库的两个不同检出可分别记录。 */
function registrations(
  db: Store,
  space: SpaceRecord,
  choices: DeliveryChoice[],
) {
  const paths = new Map<string, string>();
  for (const choice of choices) {
    if (!space.roots.includes(choice.repo))
      throw new Problem("请选择当前需求已关联的仓库");
    const r = repository(db, choice.repo);
    if (paths.has(r.path)) throw new Problem("同一工作树只需选择一次");
    paths.set(r.path, choice.repo);
  }
  return paths;
}

/** 本机版本是确认依据。复查时同一分支的新提交绝不能偷偷覆盖预览，原清单始终保留原始编号。 */
export async function captureEdition(
  db: Store,
  space: SpaceRecord,
  m: Capture,
  now: () => number,
) {
  const paths = registrations(db, space, m.choices);
  const version = (db.record<number>("deliveryVersion", space.id) ?? 0) + 1;
  const scans = [];
  for (const choice of m.choices) {
    const result = await scanDeliveryTree(
      db,
      choice.repo,
      choice.target,
      choice.base,
    );
    scans.push({ ...result, choice });
  }
  // 所有异步查询完成后再取工作区、MR、节点及会话版本。入库前在事务中重新比对最新修订。
  const fresh = db.record<SpaceRecord>("workspace", space.id);
  if (!fresh || fingerprint(fresh) !== fingerprint(space))
    throw new Problem(changed);
  const entries = db.checklist();
  const mrs = candidates(space, entries);
  const origin = new Map(db.tasks().map((t) => [t.id, t]));
  const byId = new Map(entries.map((x) => [x.identity, x]));
  const bugs: NonNullable<DeliveryEdition["bugs"]> = [];
  for (const id of [...new Set(space.members)].sort()) {
    const x = byId.get(id);
    if (x?.s === 1) {
      const task = origin.get(x.task);
      const unknown = !!task?.error || !task?.last;
      bugs.push({
        id,
        title: redact(x.repo + " " + x.code),
        status: redact(x.status) + (unknown ? " · 固定时来源不可用" : ""),
        unknown: unknown || undefined,
      });
    } else if (!x) {
      try {
        const identity = JSON.parse(id);
        if (Array.isArray(identity) && identity[0] === 1)
          bugs.push({
            id,
            title: redact("Bug " + String(identity[3] ?? "历史关联")),
            status: "固定时不在清单，状态未知",
            unknown: true,
          });
      } catch {
        /* 无法辨认的旧身份仍由工作区列为未知关联。 */
      }
    }
  }
  const builds = deliveryBuilds(db, space),
    used = new Set<string>();
  const trees: DeliveryTree[] = scans.map(({ r, root, git, choice }) => {
    const { repo } = git;
    repo.assertCurrent();
    if (!projectRootAvailable(root) || repository(db, r.id).path !== root.path)
      throw new Problem(changed);
    const item = choice.mr
      ? mrs.find((x) => x.identity === choice.mr)
      : undefined;
    if (choice.mr && (!item || item.missing))
      throw new Problem("所选 MR 缺失或已解除关联");
    const build = choice.build
      ? builds.find((b) => b.id === choice.build)
      : undefined;
    if (choice.build && (!build?.target || used.has(choice.build)))
      throw new Problem(
        "请选择本工作区可核实的指定构建，每次构建只关联一份工作树",
      );
    if (build) used.add(build.id);
    const chat = choice.thread
      ? fromThread(db, space, choice.thread, repo.common, repo.admin, root)
      : undefined;
    return {
      id: r.id,
      name: redact(r.name),
      common: fingerprint(repo.common),
      tree: fingerprint([repo.common, repo.admin, root.identity]),
      branch: redact(repo.branch),
      head: repo.base,
      target: choice.target,
      targetLocal: git.targetLocal,
      base: choice.base ?? chat?.base ?? git.targetLocal,
      baseSource: choice.base
        ? "指定提交"
        : chat
          ? "本轮起点"
          : git.targetLocal
            ? "本地目标分支"
            : "缺少基线",
      links: moduleLinks(root.path, git, paths),
      ...changes(root.path, repo),
      chat,
      build,
      demand: choice.demand ? demandIdentity(db, choice.demand) : undefined,
      mr: item
        ? {
            identity: item.identity,
            repo: redact(item.repo),
            code: redact(item.code),
            sha: item.sha,
            target: item.branch,
            draft: item.draft,
          }
        : undefined,
    };
  });
  const story = editionStory(space);
  const key = fingerprint([space.id, version, story, trees, bugs]);
  const item: DeliveryEdition = {
    space: space.id,
    version,
    time: now(),
    story,
    bugs,
    trees,
    key,
  };
  if (m.op === "deliveryPreview") return item;
  db.tx(() => {
    if (
      m.key !== key ||
      version !== (db.record<number>("deliveryVersion", space.id) ?? 0) + 1 ||
      fingerprint(db.record("workspace", space.id) ?? null) !==
        fingerprint(space) ||
      db.record("deliveryEdition", space.id + ":" + version)
    )
      throw new Problem(changed);
    db.putRecord("deliveryEdition", space.id + ":" + version, item);
    db.putRecord("deliveryVersion", space.id, version);
  });
  return item;
}

/** 移除本机工作区时一同解除其历史引用，不修改 Git 仓库和正式运行证据。 */
export function forgetEditions(db: Store, id: string) {
  const last = db.record<number>("deliveryVersion", id) ?? 0;
  for (let i = 1; i <= last; i++) {
    const saved = db.record<DeliveryEdition>("deliveryEdition", id + ":" + i);
    if (saved)
      for (const tree of saved.trees)
        db.dropRecord("deliveryReceipt", saved.key + ":" + tree.id);
    db.dropRecord("deliveryEdition", id + ":" + i);
  }
  db.dropRecord("deliveryVersion", id);
}

/** 正式运行只冻结每份工作树的证据摘要。关联的节点、构建及账号均须在原范围内，不能因同名而继承。 */
export function editionItems(
  db: Store,
  space: import("@orbit/protocol").Workspace,
): import("@orbit/protocol").DeliveryItem[] {
  const edition = deliveryEdition(db, space.id);
  if (!edition) return [];
  return edition.trees.map((tree) => {
    const key = tree.demand;
    let node = key?.stamp;
    if (key)
      try {
        const board = db.record<DemandBoard>("demand", key.canvas);
        node = board
          ? demandIdentity(db, { ...key, revision: board.revision }).stamp
          : undefined;
      } catch {
        node = undefined;
      }
    const bound = deliveryBinding(db, space, edition, tree);
    const build = bound && db.build(bound.id);
    const current = build ? buildEvidence(db, build) : undefined;
    const repo = db.record<import("@orbit/protocol").Repository>(
      "repo",
      tree.id,
    );
    const unknown =
      !repo ||
      repo.error ||
      !space.roots.includes(tree.id) ||
      !tree.base ||
      !!tree.count ||
      tree.conflicts ||
      tree.links.some(
        (l) =>
          l.conflict ||
          !l.head ||
          l.head !== l.index ||
          l.head !== edition.trees.find((t) => t.id === l.child)?.head,
      ) ||
      !tree.mr ||
      !space.members.includes(tree.mr.identity) ||
      tree.mr.sha?.toLowerCase() !== tree.head ||
      tree.mr.target !== tree.target ||
      key?.stamp !== node ||
      !current?.target ||
      current.target !== bound?.target ||
      (bound.queue !== undefined && bound.queue !== current.queue) ||
      (bound.number !== undefined && bound.number !== current.number) ||
      (bound.sha !== undefined && bound.sha !== current.sha) ||
      bound.environment !== current.environment ||
      current.sha !== tree.head ||
      current.status !== "成功";
    const children = tree.links.flatMap((l) => (l.child ? [l.child] : []));
    return {
      kind: "交付版本",
      id: tree.id,
      title: tree.name,
      detail:
        "清单 v" +
        edition.version +
        " · " +
        tree.branch +
        " → " +
        tree.target +
        " · " +
        tree.head,
      edition: {
        version: edition.version,
        key: edition.key,
        mr: tree.mr?.identity,
        build: bound?.id,
        children,
      },
      unknown: !!unknown,
      // 画布整体版本变化不能使未触及的节点失效，同一节点内容或采纳版本变化仍须补证。
      version: fingerprint([
        { ...tree, demand: key ? { ...key, revision: undefined } : undefined },
        node,
        current,
      ]),
    };
  });
}

/** 只认固定时指定的构建或从本版工作树发出的唯一回执，解除关联后不回退到同名预设。 */
export function deliveryBinding(
  db: Store,
  space: Workspace,
  edition: DeliveryEdition,
  tree: DeliveryTree,
) {
  if (tree.build)
    return space.runs.includes(tree.build.id) ? tree.build : undefined;
  return db.record<DeliveryBuild>(
    "deliveryReceipt",
    edition.key + ":" + tree.id,
  );
}

/** 提交入口和实际外发前都校验当前版本、工作树与预设归属。一次提交不改变预设或清单原文。 */
export function receiptId(
  db: Store,
  m: Extract<BuildRequest, { op: "ciSubmit" }>,
) {
  const link = m.delivery;
  if (!link) return;
  const space = db.record<SpaceRecord>("workspace", link.space);
  const edition = deliveryEdition(db, link.space);
  const tree = edition?.trees.find((t) => t.id === link.repo);
  if (
    !space ||
    !edition ||
    edition.version !== link.version ||
    edition.key !== link.key ||
    edition.story.identity !== editionStory(space).identity ||
    !tree ||
    !space.roots.includes(tree.id)
  )
    throw new Problem("交付版本或仓库关联已变化，请重新预检");
  if (tree.build || deliveryBinding(db, space, edition, tree))
    throw new Problem("本版已关联构建，请先查询原回执");
  const p = db.buildPresets().find((x) => x.id === m.presetId);
  if (
    !p ||
    !space.presets.includes(p.id) ||
    p.needsSetup ||
    p.authId !== m.authId ||
    p.user !== m.user ||
    JSON.stringify(p.job) !== JSON.stringify(m.job)
  )
    throw new Problem("请选择本需求关联且可用的原构建预设");
  return edition.key + ":" + tree.id;
}
