import {
  nodeGuides,
  skillKey,
  type FlowRun,
  type FlowNode,
  type Preview,
  type SavedPlan,
  type ReadGroup,
} from "../../../packages/protocol/src";
import { stamp, type permission } from "./flow-read";
type Access = ReturnType<typeof permission>;

/** 按实际认证、资源层级、工具用途和原读取字段分组。分组键只留在引擎，无效授权及外发不参与。 */
export function readGroups(
  plan: SavedPlan,
  nodes: FlowNode[],
  access: Access[],
) {
  const groups = new Map<string, ReadGroup>();
  access.forEach(({ row, auth }, i) => {
    if (!auth || row.error) return;
    const n = nodes[i],
      sub = plan.subjects.find((x) => x.id === n.subject);
    let resource: string, purpose: string;
    if (n.tool === "GitLab" && sub) {
      resource = sub.name;
      purpose =
        "GitLab · 核对提交、目标分支与审批" +
        (plan.requireDiscussion ? "、讨论数量" : "");
    } else if (n.tool === "Jenkins" && sub) {
      resource = sub.job + " · " + sub.environment;
      purpose = "Jenkins · 读取指定构建状态与版本";
    } else if (n.tool === "禅道") {
      resource = "产品 " + plan.product + " · 需求 " + plan.story;
      purpose = "禅道 · 核对缺陷";
    } else return;
    const key = JSON.stringify([auth, resource, purpose]);
    const group = groups.get(key) ?? {
      identity: row.identity,
      resource,
      purpose,
      nodes: [] as string[],
    };
    group.nodes.push(n.id);
    groups.set(key, group);
  });
  return [...groups.values()];
}
/** 只用公开字段解释授权差异。密文或内部身份改变只提示重新核实，不泄露其内容。 */
export function consentChanges(
  plan: SavedPlan,
  nodes: FlowNode[],
  access: Access[],
  prior?: FlowRun,
): NonNullable<Preview["changes"]> {
  const differences = (a: string[], b: string[]) =>
    a.filter((x) => !b.includes(x)).join("、");
  return nodes.flatMap((n, i) => {
    const { row, binding } = access[i],
      old = prior?.plan.nodes.find((x) => x.id === n.id),
      grant = prior?.steps.find((x) => x.id === n.id)?.grant;
    const details: string[] = [];
    if (!prior || !grant || !old) {
      if (n.tool !== "本机规则")
        details.push((prior ? "新增授权" : "首次确认") + " · " + n.tool);
    } else {
      if (prior.plan.id !== plan.id) details.push("不同计划，原授权不可沿用");
      if (grant.identity !== row.identity)
        details.push("原身份 · " + grant.identity);
      if (grant.tool !== row.tool)
        details.push("工具 · " + grant.tool + " → " + row.tool);
      if (grant.scope !== row.scope) details.push("原对象 · " + grant.scope);
      if (grant.recipient !== row.recipient)
        details.push("原接收方 · " + grant.recipient);
      const add = differences(row.fields, grant.fields),
        remove = differences(grant.fields, row.fields);
      if (add) details.push("新增字段 · " + add);
      if (remove) details.push("移除字段 · " + remove);
      const before = prior.plan.agents.find((x) => x.id === old.agent),
        after = plan.agents.find((x) => x.id === n.agent);
      if (stamp([before]) !== stamp([after]))
        details.push(
          "执行者 · " +
            (before?.name ?? old.agent) +
            " v" +
            (before?.revision ?? 1) +
            " → " +
            (after?.name ?? n.agent) +
            " v" +
            (after?.revision ?? 1),
        );
      const a = nodeGuides(prior.plan, old).map(skillKey),
        b = nodeGuides(plan, n).map(skillKey);
      if (stamp(a) !== stamp(b))
        details.push(
          "技能及前置 · " +
            (a.join("、") || "无") +
            " → " +
            (b.join("、") || "无"),
        );
      if (
        stamp([old.deps, old.when, old.transfers]) !==
        stamp([n.deps, n.when, n.transfers])
      )
        details.push(
          "依赖或交接已变 · " +
            (old.deps.join("、") || "无") +
            " → " +
            (n.deps.join("、") || "无"),
        );
      if (binding !== grant.binding && !details.length)
        details.push("账号认证、节点配置或资源绑定变化，需重新确认");
    }
    if (row.logs && !grant?.logs) details.push("可选新增失败日志，须逐项同意");
    if (grant?.logs) details.push("原授权含日志，本次默认不选");
    return details.length ? [{ node: n.id, details }] : [];
  });
}
