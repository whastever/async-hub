import {
  label,
  redact,
  type AgentConfig,
  type FlowRequest,
  type FlowHit,
  type FlowSkill,
  type Recipe,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
/** 只读取角色、技能及子流程的标识与版本。查询不读取运行正文，也不推导任何授权。 */
export function findFlows(
  db: Store,
  m: Extract<FlowRequest, { op: "flowSearch" }>,
  agents: () => AgentConfig[],
  skills: () => FlowSkill[],
  recipes: () => Recipe[],
) {
  const hits: FlowHit[] = [];
  let limited = false;
  const terms = m.query.trim().toLowerCase().split(/\s+/);
  const token = terms.find((x) => /^v\d+$/.test(x));
  const version = token ? Number(token.slice(1)) : undefined;
  const words = terms.filter((x) => x !== token);
  if (version !== undefined && !Number.isSafeInteger(version))
    return { hits, limited };
  /** 全局搜索共享剩余名额，未指定上限的调用仍按类别判断截断。 */
  function collect(
    kind: FlowHit["kind"],
    rows: Omit<FlowHit, "kind">[],
    indexed = false,
  ) {
    let count = 0;
    for (const row of rows) {
      if (
        !indexed &&
        ((version !== undefined && row.version !== version) ||
          !words.every((x) =>
            (row.name + " " + row.id + " v" + row.version)
              .toLowerCase()
              .includes(x),
          ))
      )
        continue;
      if (m.limit ? hits.length >= m.limit : ++count > 100) {
        limited = true;
        break;
      }
      hits.push({
        ...row,
        kind,
        name: redact(row.name),
        hint:
          "v" +
          row.version +
          " · " +
          redact(row.hint) +
          " · " +
          row.id.slice(0, 8),
      });
    }
  }
  for (const kind of ["编排计划", "编排运行"] as const) {
    if (m.kind && m.kind !== kind) continue;
    if (hits.length === m.limit) break;
    collect(
      kind,
      db.summaries
        .search(
          kind === "编排计划",
          words,
          version,
          m.limit ? m.limit - hits.length : undefined,
        )
        .map((x) => ({
          id: x.id,
          version: x.version,
          name: x.name,
          hint: [x.story && "需求 " + x.story, x.phase, label(x.updated)]
            .filter(Boolean)
            .join(" · "),
        })),
      true,
    );
  }
  if (hits.length !== m.limit && (!m.kind || m.kind === "智能体")) {
    const current = agents();
    const prior = db.records<AgentConfig>("agentHistory");
    collect(
      "智能体",
      [...current, ...prior].map((a) => ({
        id: a.id,
        version: a.revision ?? 1,
        name: a.name,
        hint: current.includes(a) ? "当前配置" : "历史配置",
      })),
    );
  }
  if (hits.length !== m.limit && (!m.kind || m.kind === "技能"))
    collect(
      "技能",
      skills().map((x) => ({
        id: x.id,
        name: x.name,
        version: x.version,
        hint: x.disabled ? "已停用" : "技能版本",
      })),
    );
  if (hits.length !== m.limit && (!m.kind || m.kind === "子流程"))
    collect(
      "子流程",
      recipes().map((x) => ({
        id: x.id,
        name: x.title,
        version: x.version,
        hint: x.domain + "模板",
      })),
    );
  return { hits, limited };
}
