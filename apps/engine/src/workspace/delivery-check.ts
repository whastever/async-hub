import {
  Problem,
  redact,
  type DeliveryBuild,
  type FlowRun,
  type DeliveryCheck,
  type DeliveryEdition,
  type DeliveryTree,
  type DeliveryFinding,
  type PendingItem,
  type SpaceRecord,
  type DemandBoard,
} from "@orbit/protocol";
import type { Store } from "../store";
import { fingerprint } from "../agent/agent-access";
import { deliveryTracking } from "../development/project-worktree";
import { projectRootAvailable } from "../development/project-folders";
import { repository } from "./repositories";
import { coverageGaps, releaseSummary } from "./delivery-summary";
import {
  deliveryBinding,
  deliveryEdition,
  scanDeliveryTree,
  buildEvidence,
  demandIdentity,
  changes,
  moduleLinks,
  editionStory,
} from "./delivery-edition";

type State = DeliveryFinding["state"];
type Row = DeliveryCheck["rows"][number];

/** 不把缺证当成相同。保留低级别差异的全部细项，即使同仓还有更高优先级的冲突。 */
function note(
  row: Row,
  name: string,
  state: State,
  detail: string,
  next?: string,
) {
  const rank: State[] = ["一致", "缺少证据", "已变化", "冲突"];
  if (rank.indexOf(state) > rank.indexOf(row.state)) row.state = state;
  row.checks.push({ name, state, detail, next });
}

/** 只接受完整的服务提交号。短号、分支名和全零占位均不作为相等证明。 */
function commit(value?: string) {
  if (
    value &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) &&
    !/^0+$/.test(value)
  )
    return value.toLowerCase();
}

/** 关联的 MR 只看原服务、项目和编号的已有快照，检查失败时不沿用上次成功来推断当前版本。 */
function compareMR(
  row: Row,
  tree: DeliveryTree,
  space: SpaceRecord,
  items: Map<string, PendingItem>,
  ok: Set<string>,
) {
  const mr = tree.mr;
  const current =
    mr && space.members.includes(mr.identity)
      ? items.get(mr.identity)
      : undefined;
  if (!mr || !current || current.s !== 0 || !ok.has(current.task)) {
    note(
      row,
      "MR",
      "缺少证据",
      mr
        ? mr.repo + " " + mr.code + " · 来源缺失或上次检查失败"
        : "本次未选择 MR",
      "在监控任务中核对来源，成功同步后再检查。",
    );
    return;
  }
  const title = redact(current.repo + " " + current.code);
  const sha = commit(current.sha);
  if (
    redact(current.repo) !== mr.repo ||
    redact(current.code) !== mr.code ||
    (current.to && current.to !== tree.target)
  ) {
    note(
      row,
      "MR",
      "冲突",
      title +
        " · 目标 " +
        (current.to ?? "未知") +
        " 与计划的 " +
        tree.target +
        " 不同或项目已变化",
      "确认项目和目标分支，修正关联后重新固定。",
    );
  } else if (!sha || !current.to) {
    note(
      row,
      "MR",
      "缺少证据",
      title + " · 已同步材料没有完整提交或目标分支",
      "补齐 MR 版本和目标分支。",
    );
  } else if (
    sha !== tree.head ||
    sha !== commit(mr.sha) ||
    mr.target !== current.to ||
    !!current.draft !== mr.draft
  ) {
    note(
      row,
      "MR",
      "已变化",
      title +
        " · 同步提交 " +
        sha +
        " → " +
        current.to +
        (current.draft ? " · 草稿" : ""),
      "核对最新 MR 与工作树提交，按新版本重新固定。",
    );
  } else
    note(
      row,
      "MR",
      "一致",
      title +
        " · 已同步 " +
        sha +
        " → " +
        current.to +
        (current.draft ? " · 草稿" : ""),
    );
}

/** 无法得到 Jenkins 返回的唯一提交时，只报告任务和编号。分支名不参与提交比较。 */
export function compareBuild(
  db: Store,
  row: Row,
  tree: DeliveryTree,
  bound?: DeliveryBuild,
) {
  const b = bound && db.build(bound.id),
    current = b && buildEvidence(db, b);
  row.build = current;
  if (b && current?.target && current.target === bound?.target)
    row.query = { authId: b.authId, user: b.user, job: b.job };
  const name = current
    ? current.job + " #" + (current.number ?? "未知") + " · " + current.status
    : "未指定可用构建";
  if (!bound || !b || !current?.target) {
    note(
      row,
      "构建",
      "缺少证据",
      name,
      "选择本次构建，或在构建历史核对原服务和账号。",
    );
    return;
  }
  if (
    current.target !== bound.target ||
    (bound.queue !== undefined && current.queue !== bound.queue) ||
    (bound.number !== undefined && current.number !== bound.number) ||
    current.environment !== bound.environment ||
    b.revision?.reason === "结果不符"
  ) {
    note(
      row,
      "构建",
      "冲突",
      name + " · 账号、任务、编号、环境或回执不符",
      "回原构建详情核实身份和结果，不能沿用该证明。",
    );
    return;
  }
  if (b.revision?.reason === "多个版本") {
    note(
      row,
      "构建",
      "冲突",
      name + " · 有多个版本，不能确定属于哪个仓库",
      "为每个工作树补充能明确归属的构建。",
    );
    return;
  }
  if (["提交中", "排队中", "构建中"].includes(current.status)) {
    note(
      row,
      "构建",
      "缺少证据",
      name,
      "等待原任务跟踪完成，再点「重新预检」核对回执。请勿重复提交。",
    );
    return;
  }
  if (["提交未确认", "停止跟踪"].includes(current.status)) {
    note(
      row,
      "构建",
      "缺少证据",
      name,
      "到原任务核实队列、触发人和参数，回执未核实时不能认定成功。",
    );
    return;
  }
  if (["已拒绝", "已取消", "未构建"].includes(current.status)) {
    note(
      row,
      "构建",
      "冲突",
      name,
      "核对原任务的权限和执行状态，本次没有可用的成功构建。",
    );
    return;
  }
  const sha = commit(current.sha);
  if (
    !current.number ||
    !sha ||
    !["成功", "失败", "不稳定", "已终止"].includes(current.status)
  ) {
    note(
      row,
      "构建",
      "缺少证据",
      name +
        " · 实际版本未知" +
        (b.revision?.reason ? "（" + b.revision.reason + "）" : ""),
      "先查原构建回执，只有分支名不能证明提交。",
    );
    return;
  }
  if (sha !== tree.head || (bound.sha && bound.sha !== sha))
    note(
      row,
      "构建",
      "已变化",
      name + " · 实际提交 " + sha,
      "选择与计划提交相同的构建，不取同分支最近一次。",
    );
  else if (current.status !== "成功")
    note(
      row,
      "构建",
      "冲突",
      name + " · 提交相同但构建未成功",
      "处理构建结果后再核对。",
    );
  else note(row, "构建", "一致", name + " · 实际提交 " + sha);
}

/** 只核对选中节点的修订和采纳版本，其他讨论、旁支变化不要求该仓重新验证。 */
function compareDemand(db: Store, row: Row, tree: DeliveryTree) {
  const link = tree.demand;
  if (!link) return;
  try {
    const board = db.record<DemandBoard>("demand", link.canvas);
    if (!board) throw new Problem("画布已移除");
    const now = demandIdentity(db, {
      canvas: link.canvas,
      node: link.node,
      revision: board.revision,
    });
    const label = "节点 " + link.node.slice(0, 8) + " · r" + link.nodeRevision;
    if (now.stamp !== link.stamp)
      note(
        row,
        "需求",
        "已变化",
        label + " → r" + now.nodeRevision + " · 节点或采纳版本已变化",
        "重新核对这个节点的交付条件。",
      );
    else note(row, "需求", "一致", label + " · 已选版本仍有效");
  } catch {
    note(
      row,
      "需求",
      "缺少证据",
      "原画布或节点已不可用",
      "在需求画布核对原来源。",
    );
  }
}

/** 提测预检只复用当前绑定且仍可验证的来源，不读取远端、不补写本机检查历史。 */
export async function deliveryCheck(
  db: Store,
  space: SpaceRecord,
  version: number,
  now: () => number,
  signing?: FlowRun,
): Promise<DeliveryCheck> {
  const edition = deliveryEdition(db, space.id, version);
  if (!edition) throw new Problem("找不到指定版本");
  const rows: Row[] = edition.trees.map((t) => ({
    id: t.id,
    name: t.name,
    state: "一致",
    checks: [],
  }));
  const scans = new Map<string, Awaited<ReturnType<typeof scanDeliveryTree>>>();
  const paths = new Map<string, string>();
  for (const [i, tree] of edition.trees.entries()) {
    const row = rows[i];
    try {
      if (!space.roots.includes(tree.id)) throw new Problem("仓库已解除关联");
      const x = await scanDeliveryTree(db, tree.id, tree.target);
      const { repo } = x.git;
      if (
        tree.tree !== fingerprint([repo.common, repo.admin, x.root.identity]) ||
        tree.common !== fingerprint(repo.common)
      ) {
        note(
          row,
          "工作树",
          "冲突",
          "原仓库或检出已替换",
          "重新登记并核对来源。",
        );
        continue;
      }
      const upstream = await deliveryTracking(x.root);
      row.tracking = upstream
        ? redact(upstream.name) +
          " · 本地缓存 " +
          (upstream.cached ?? "未知") +
          "，可能已过期。远端现状未知。"
        : "没有可核实的跟踪引用，远端现状未知。";
      paths.set(x.root.path, tree.id);
      scans.set(tree.id, x);
    } catch (e) {
      note(
        row,
        "工作树",
        "缺少证据",
        e instanceof Problem ? e.message : "无法读取现场",
        "检查仓库登记和目录权限后重试。",
      );
    }
  }
  const fresh = db.record<SpaceRecord>("workspace", space.id);
  if (
    !fresh ||
    fingerprint(fresh) !== fingerprint(space) ||
    deliveryEdition(db, space.id, version)?.key !== edition.key
  )
    throw new Problem("预检期间范围已变化，请重新检查");
  const items = new Map(db.checklist().map((x) => [x.identity, x]));
  const ok = new Set(
    db
      .tasks()
      .filter((t) => !!t.last && !t.error && !t.arch)
      .map((t) => t.id),
  );
  for (const [id, { root, git }] of scans) {
    try {
      git.repo.assertCurrent();
      if (!projectRootAvailable(root) || repository(db, id).path !== root.path)
        throw new Problem("目录已变化");
    } catch {
      scans.delete(id);
      paths.delete(root.path);
      note(
        rows.find((r) => r.id === id)!,
        "工作树",
        "缺少证据",
        "检查期间目录或索引发生变化",
        "稍后重新预检。",
      );
    }
  }
  for (const [i, tree] of edition.trees.entries()) {
    const row = rows[i],
      x = scans.get(tree.id);
    if (
      edition.story.identity &&
      editionStory(space).identity !== edition.story.identity
    )
      note(
        row,
        "需求工作区",
        "冲突",
        "产品、编号或账号已变化",
        "重新选择正确的需求。",
      );
    if (x) compareTree(row, tree, x, paths, scans, edition);
    compareMR(row, tree, space, items, ok);
    compareDemand(db, row, tree);
    const bound = deliveryBinding(db, space, edition, tree);
    compareBuild(db, row, tree, bound);
    row.canBuild =
      !tree.build &&
      !bound &&
      !!x &&
      edition.story.identity === editionStory(space).identity;
  }
  const latest = db.record<number>("deliveryVersion", space.id) === version;
  if (signing) {
    if (!latest) throw new Problem("清单已换版，请重新规划");
    const gap = rows.find((r) => r.state !== "一致");
    if (gap)
      throw new Problem(
        gap.name +
          " · " +
          gap.checks
            .filter((c) => c.state !== "一致")
            .map((c) => c.name + " " + c.state)
            .join("、") +
          "，请重新预检交付版本",
      );
    const issue = coverageGaps(db, space, edition, signing)[0];
    if (issue) throw new Problem(issue + "，请核对本版提测摘要");
    return { version, time: now(), rows };
  }
  return {
    version,
    time: now(),
    rows,
    presets: latest ? space.presets : undefined,
    summary: releaseSummary(db, space, edition, rows),
  };
}

/** 父仓先看已提交指针，再看索引和实际子仓。差异只归给这对关联，不传给其他子仓。 */
function compareTree(
  row: Row,
  tree: DeliveryTree,
  x: Awaited<ReturnType<typeof scanDeliveryTree>>,
  paths: Map<string, string>,
  scans: Map<string, Awaited<ReturnType<typeof scanDeliveryTree>>>,
  edition: DeliveryEdition,
) {
  const { repo, targetLocal } = x.git;
  const dirty = changes(x.root.path, repo);
  if (repo.base !== tree.head || redact(repo.branch) !== tree.branch)
    note(
      row,
      "工作树",
      "已变化",
      redact(repo.branch) + " · " + repo.base,
      "核对当前分支和提交，若范围变化请重新固定。",
    );
  else note(row, "工作树", "一致", tree.branch + " · " + repo.base);
  if (!tree.base)
    note(
      row,
      "基线",
      "缺少证据",
      "未能确定比较起点",
      "重新固定时明确指定基线提交。",
    );
  if (tree.targetLocal !== targetLocal)
    note(
      row,
      "目标分支",
      targetLocal ? "已变化" : "缺少证据",
      tree.target + " · " + (targetLocal ?? "本地引用不可用"),
      "核对目标分支变化和评审范围。",
    );
  if (dirty.conflicts)
    note(row, "索引", "冲突", "存在未解决的合并冲突", "先由本人核对冲突。");
  if (dirty.count || tree.changes !== dirty.changes)
    note(
      row,
      "未提交",
      "已变化",
      "未提交 " +
        dirty.count +
        " 项" +
        (tree.changes !== dirty.changes ? " · 与固定时不同" : ""),
      "核对未提交改动，本次提交不包含这些内容。",
    );
  const links = moduleLinks(x.root.path, x.git, paths);
  for (const link of links) {
    const name = "子模块 " + link.path;
    const prior = tree.links.find(
      (y) => y.path === link.path && y.child === link.child,
    );
    const child = link.child && scans.get(link.child);
    const head = child ? child.git.repo.base : undefined;
    const detail =
      "父仓指针 " +
      (link.head ?? "无") +
      " · 索引 " +
      (link.index ?? "无") +
      " · 子仓提交 " +
      (head ?? "未知");
    if (link.conflict)
      note(row, name, "冲突", detail, "先核对父仓索引中的冲突。");
    else if (
      link.head !== link.index ||
      (head && link.head !== head) ||
      (prior && (prior.head !== link.head || prior.index !== link.index)) ||
      (head && head !== edition.trees.find((t) => t.id === link.child)?.head)
    )
      note(
        row,
        name,
        "已变化",
        detail,
        "核对父仓指针与子仓提交。仅修正子仓构建不能更新父仓。",
      );
    else if (!prior || !head)
      note(row, name, "缺少证据", detail, "确认路径，单独登记并选择子模块。");
    else note(row, name, "一致", detail);
  }
  for (const prior of tree.links)
    if (!links.some((l) => l.path === prior.path))
      note(
        row,
        "子模块 " + prior.path,
        "已变化",
        "原 gitlink 已移除",
        "核对父仓移除和相应覆盖范围。",
      );
}
