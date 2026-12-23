import {
  Problem,
  type WorkMove,
  type DemandBoard,
  type ReviewRole,
  type Team,
  type DemandNode,
  type WorkAttempt,
} from "../../../packages/protocol/src";
import { fingerprint } from "./agent-access";

/** 角色使用精确修订。未选择的权限、工具、历史和知识挂载一律不进入子任务。 */
export function exactRole(roles: ReviewRole[], ref: Team["roles"][number]) {
  const role = roles.find((x) => x.id === ref.id && x.version === ref.version);
  if (!role) throw new Problem("委派角色版本不可用");
  return role;
}
/** 范围限制强制继承；正式消费范围外的索引即使来自同一需求也不放行。 */
function subset(a: WorkAttempt, indices: number[], allowed?: number[]) {
  if (new Set(indices).size !== indices.length)
    throw new Problem("委派输入重复");
  for (const i of indices)
    if (!a.inputs?.[i] || (allowed && !allowed.includes(i)))
      throw new Problem("委派越过父级输入范围");
}
/** 预览和采纳都按正式尝试重建授权，清单只在当前代次有效。 */
export function prepareTeam(
  b: DemandBoard,
  n: DemandNode,
  a: WorkAttempt,
  roles: ReviewRole[],
  move: Extract<WorkMove, { op: "授权委派" | "委派清单" }>,
  summary: string[],
) {
  const w = b.work!;
  const teams = (w.teams ??= []);
  const policy = teams.find((x) => x.attempt === a.id);
  if (
    w.phase !== "推进中" ||
    !w.confirmed ||
    a.invalid ||
    a.state !== "运行" ||
    !a.inputs
  )
    throw new Problem("请先明确开始有效任务");
  if (policy?.children.length)
    throw new Problem("本代已有委派清单，不允许重复生成");
  if (move.op === "授权委派") {
    if (policy) throw new Problem("本代已授权，不得重复扩额");
    if (move.depth !== 1 || move.parallel > 3 || move.parallel > move.calls)
      throw new Problem("仅允许一层委派，并发不得超过三路和调用额度");
    subset(a, move.inputs);
    const { op, ...rules } = move;
    const chosen = rules.roles.map((x) => exactRole(roles, x));
    if (new Set(chosen.map((x) => x.id)).size !== chosen.length)
      throw new Problem("每个委派角色只能选择一个修订");
    teams.push({
      ...rules,
      node: n.id,
      attempt: a.id,
      revision: b.revision,
      children: [],
    });
    summary.push(
      "只授权本代只读协作，外发须逐次确认",
      "深度 1 · 并发 " + rules.parallel + " · 总调用 " + rules.calls,
      ...chosen.map((x) => x.name + " v" + x.version),
      ...rules.inputs.map((i) => a.inputs![i].field),
    );
    return fingerprint(chosen);
  }
  if (!policy) throw new Problem("请先确认委派角色、输入和共享额度");
  const ids = new Set(move.children.map((x) => x.id));
  if (
    ids.size !== move.children.length ||
    move.children.some(
      (c) =>
        b.nodes.some((x) => x.id === c.id) ||
        w.attempts.some((x) => x.id === c.id) ||
        teams.some((t) => t.children.some((x) => x.id === c.id)),
    )
  )
    throw new Problem("循环或重复委派身份");
  const required = [
    n.id,
    ...(n.requirements ?? []).filter((id) =>
      b.requirements?.some((x) => x.id === id && x.required),
    ),
  ];
  const chosen = move.children.map((c) => {
    if (ids.has(c.parent)) throw new Problem("循环委派或超出深度");
    if (c.parent !== a.id) throw new Problem("委派越过当前父级");
    if (
      !policy.roles.some(
        (r) => r.id === c.role.id && r.version === c.role.version,
      )
    )
      throw new Problem("未允许该角色修订");
    const role = exactRole(roles, c.role);
    subset(a, c.inputs, policy.inputs);
    if (
      new Set(c.acceptance).size !== c.acceptance.length ||
      c.acceptance.some((k) => k !== n.id && !n.requirements?.includes(k))
    )
      throw new Problem("委派验收超出范围");
    summary.push(
      role.name +
        " v" +
        role.version +
        " · " +
        c.goal +
        " · " +
        (c.required ? "必需" : "参考"),
      "交付 " + c.delivery,
      ...c.inputs.map((i) => a.inputs![i].field),
      ...c.acceptance.map((id) =>
        id === n.id
          ? n.check
          : (b.requirements?.find((x) => x.id === id)?.title ?? ""),
      ),
    );
    return role;
  });
  if (
    required.some(
      (k) => !move.children.some((c) => c.required && c.acceptance.includes(k)),
    )
  )
    throw new Problem("委派丢失必需验收条件");
  policy.children = move.children.map((x) => ({ ...x, since: b.revision }));
  summary.push("仅建立子任务，不自动外发，主任务仍须本人复核");
  return fingerprint(chosen);
}

/** 只认当前子身份、当前父成果版本的最后一次本人判定。相反意见需核实后才可恢复。 */
export function teamGaps(
  t: Team,
  version: number,
  live: (turn: string) => unknown,
  now: number,
) {
  const latest = t.children.map((child) => ({
    child,
    check: t.checks?.findLast(
      (x) => x.child === child.id && x.version === version,
    ),
  }));
  return latest.flatMap(({ child, check }) => {
    const opposite =
      check?.result === "不通过" &&
      latest.some(
        (x) =>
          x.check?.result === "通过" &&
          x.child.acceptance.some((k) => child.acceptance.includes(k)),
      );
    if (opposite || check?.result === "冲突")
      return ["证据冲突 · " + child.goal];
    if (
      child.required &&
      (check?.result !== "通过" ||
        !check.proof ||
        !live(check.proof) ||
        (check.until !== undefined && check.until <= now))
    )
      return ["必需子项待核实 · " + child.goal];
    return [];
  });
}
