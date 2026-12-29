import type { FlowSkill, SkillRef, SkillSpec } from "./skill-types";
import type { AgentConfig, FlowNode, SavedPlan, SkillUsage } from "../flow/flow";

/** 在节点与智能体之间只保存确定的版本号，不复制无关说明。 */
export function refOf(s: SkillRef): SkillRef {
  return { id: s.id, version: s.version };
}
/** 稳定区分同名技能和不同修订。 */
export function skillKey(ref: SkillRef) {
  return ref.id + "@" + ref.version;
}
/** 内置说明和用户编写的说明遵循相同的依赖与授权限制。 */
function guide(
  id: string,
  name: string,
  description: string,
  instructions: string,
  tools: FlowSkill["tools"],
  dep?: string,
): FlowSkill {
  return {
    id,
    name,
    description,
    instructions,
    tools,
    version: 1,
    needs: dep ? [{ id: dep, version: 1 }] : [],
  };
}
export const builtinSkills: FlowSkill[] = [
  guide(
    "evidence",
    "证据核对",
    "核对材料、来源和适用范围。",
    "记录证据出处与对应目标。标出未能验证的事实，不能用推测填补缺口。",
    ["人工举证", "模型", "GitLab", "Jenkins", "禅道"],
  ),
  guide(
    "review",
    "MR 评审",
    "检查代码版本、审核状态和未解决讨论。",
    "对照目标分支和提交，逐项列出审核阻塞、待确认讨论及建议补测项。",
    ["GitLab", "人工举证", "模型"],
    "evidence",
  ),
  guide(
    "build",
    "构建排障",
    "定位构建阶段与版本偏差。",
    "核对 Job、环境和提交。区分首个失败步骤与后续连带错误。缺日志时保留疑点。",
    ["Jenkins", "模型", "人工举证"],
    "evidence",
  ),
  guide(
    "defects",
    "缺陷核查",
    "核查缺陷范围、优先级及是否重新激活。",
    "区分阻塞、待验证和已关闭。核对服务与产品归属，范围不全时注明缺失项。",
    ["禅道", "人工举证", "模型"],
    "evidence",
  ),
  guide(
    "parity",
    "跨端对照",
    "在同一业务场景下比对两端表现。",
    "核对版本、角色和业务条件。按字段记录顺序、显隐、必填、默认值和提交结果。",
    ["人工举证", "模型"],
    "evidence",
  ),
  guide(
    "brief",
    "结论整理",
    "按已验证事实、风险和行动项输出摘要。",
    "仅依据本次获准的材料整理结论，给出证据、遗留风险、责任对象和下一步建议。",
    ["人工举证", "模型"],
    "evidence",
  ),
];
/** 仅为显式选择的技能展开前置项，依赖先于使用者，菱形引用只处理一次。 */
export function resolveSkills(
  book: FlowSkill[],
  refs: SkillRef[] = [],
  tool?: FlowNode["tool"],
) {
  const index = new Map(book.map((s) => [skillKey(s), s]));
  const done = new Map<string, FlowSkill>();
  const errors = new Set<string>();
  /** 按标识检测跨版本循环，阻止同一节点同时采用互斥版本。 */
  function visit(ref: SkillRef, path: FlowSkill[]) {
    const s = index.get(skillKey(ref));
    if (!s) {
      errors.add("缺失技能 " + skillKey(ref));
      return;
    }
    if (path.some((a) => a.id === s.id)) {
      errors.add(
        "技能依赖循环 · " + [...path, s].map((a) => a.name).join(" → "),
      );
      return;
    }
    const existing = done.get(s.id);
    if (existing) {
      if (existing.version !== s.version)
        errors.add(s.name + " 依赖不同版本，请统一");
      return;
    }
    if (path.length >= 64) {
      errors.add("技能依赖层级过深，请拆分");
      return;
    }
    if (s.disabled) errors.add(s.name + " 已停用");
    if (tool && !s.tools.some((x) => x === tool))
      errors.add(s.name + " 不适用" + tool);
    for (const x of s.needs) visit(x, [...path, s]);
    done.set(s.id, s);
  }
  for (const x of refs) visit(x, []);
  if (new Set(refs.map(skillKey)).size !== refs.length)
    errors.add("技能被重复选择");
  return { items: [...done.values()], errors: [...errors] };
}
/** 管理页只展示最新版本，使用旧版本的角色仍能按完整编号定位。 */
export function latestSkills(book: FlowSkill[]) {
  const rows = new Map<string, FlowSkill>();
  for (const s of book)
    if (!rows.has(s.id) || rows.get(s.id)!.version < s.version)
      rows.set(s.id, s);
  return [...rows.values()];
}
/** 只读工具、模型或人工方式须与智能体及全部依赖同时兼容。 */
export function agentSkillIssues(agent: AgentConfig, book: FlowSkill[]) {
  const { items, errors } = resolveSkills(book, agent.skills);
  for (const s of items)
    if (
      !agent.tools.some(
        (t) => !resolveSkills(book, [refOf(s)], t).errors.length,
      )
    )
      errors.push(s.name + " 与当前智能体的工具不匹配");
  return errors;
}
/** 判断具体节点是否能交由该智能体处理。未选的技能既不发给模型，也不影响当前任务。 */
export function skillFit(
  node: FlowNode,
  agent: AgentConfig | undefined,
  book: FlowSkill[],
) {
  const selected = resolveSkills(book, node.skills, node.tool);
  const errors = [...selected.errors];
  if (!agent?.tools.includes(node.tool)) errors.push("未开放" + node.tool);
  if (node.tool === "模型" && !agent?.choice) errors.push("缺少接收模型");
  // 挂载的根技能才可单独选择。前置技能随根项使用，不取得额外的独立调用权。
  const allowed = new Set(agent?.skills?.map(skillKey));
  for (const ref of node.skills ?? []) {
    const s = selected.items.find((x) => skillKey(x) === skillKey(ref));
    if (s && !allowed.has(skillKey(s)))
      errors.push("未挂载" + s.name + " v" + s.version);
  }
  if (selected.items.reduce((n, s) => n + s.instructions.length, 0) > 48000)
    errors.push("所选技能正文超过 48,000 字，请拆分节点");
  return [...new Set(errors)];
}
/** 将节点已选说明按版本从计划快照中取出，回看不会读到后来编辑的内容。 */
export function nodeGuides(plan: SavedPlan, node: FlowNode) {
  return resolveSkills(plan.skillBook ?? [], node.skills, node.tool).items;
}
/** 节点推荐以所需能力为前提，优先与任务相符的职责。历史反馈只作参考。 */
export function matchesFor(
  node: FlowNode,
  agents: AgentConfig[],
  book: FlowSkill[],
  usage: SkillUsage[] = [],
) {
  const primary: Partial<Record<FlowNode["kind"], string>> = {
    审核: "reviewer",
    构建: "builder",
    缺陷: "tester",
    补充验证: "person",
    单端检查: "person",
    分析: "analyst",
    范围: "planner",
    报告: "writer",
    组合验收: "judge",
  };
  // 只把同类工具且使用了全部指定版本的历史结果作为参考，避免不同技能混算。
  const exact = skillSignature(node.skills),
    resolved = skillSignature(
      resolveSkills(book, node.skills, node.tool).items,
    );
  const relevant = usage.filter(
    (x) =>
      x.kind === node.kind &&
      x.tool === node.tool &&
      x.at !== undefined &&
      x.resolved &&
      skillSignature(x.skills) === exact &&
      skillSignature(x.resolved) === resolved,
  );
  return agents
    .map((a) => {
      const errors = skillFit(node, a, book);
      const samples = relevant.filter(
        (x) => x.agent === a.id && x.revision === (a.revision ?? 1),
      );
      const passed = samples.filter((x) => x.grade === "通过").length;
      const aligned = a.id === primary[node.kind];
      const direct = (node.skills ?? []).filter((s) =>
        a.skills?.some((x) => skillKey(x) === skillKey(s)),
      ).length;
      const why = errors.length
        ? errors.join("，")
        : [
            node.tool + "可用",
            node.skills?.length ? "所需技能齐全" : "",
            aligned ? "默认分工" : "",
          ]
            .filter(Boolean)
            .join(" · ");
      return {
        agent: a,
        errors,
        why,
        passed,
        summary: feedbackSummary(samples),
        total: samples.length,
        priority: direct * 2 + Number(aligned),
      };
    })
    .sort(
      (a, b) =>
        Number(!!a.errors.length) - Number(!!b.errors.length) ||
        b.priority - a.priority,
    );
}
/** 仅解析用户选中的说明文件，忽略运行配置、外部引用与脚本，保留正文供确认。 */
export function parseSkillFile(
  markdown: string,
): Pick<SkillSpec, "name" | "description" | "instructions"> {
  const text = markdown
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  const doc = text.match(/^---[ \t]*\n([\s\S]*?)\n---(?:[ \t]*\n|$)/);
  const body = text.slice(doc?.[0].length ?? 0).trim();
  /** 只读取名称和简介所用的简单文本或多行文本。 */
  const value = (field: string) => {
    const lines = (doc?.[1] ?? "").split("\n");
    const i = lines.findIndex((line) => line.startsWith(field + ":"));
    if (i === -1) return "";
    let raw = lines[i].slice(field.length + 1).trim();
    if (/^[|>][-+]?$/.test(raw)) {
      const rows = [];
      for (let k = i + 1; k < lines.length && /^\s+/.test(lines[k]); k++)
        rows.push(lines[k].trim());
      raw = rows.join(" ");
    }
    return raw.replace(/^(['"])(.*)\1$/, "$2");
  };
  if (text.startsWith("---\n") && !doc)
    throw Error("SKILL.md 开头的说明区未闭合");
  if (!body || body.length > 16000 || text.includes("\0"))
    throw Error("请提供含 1 至 16,000 字正文的 UTF-8 技能说明");
  return {
    name: value("name") || body.match(/^#\s+(.+)$/m)?.[1]?.trim() || "",
    description: value("description"),
    instructions: body,
  };
}

/** 人工举证是执行方式，先按角色职责选择默认任务，同时允许有相同能力的角色交叉试用。 */
export function trialTasks(
  agent: AgentConfig,
  tool: FlowNode["tool"],
): FlowNode["kind"][] {
  if (tool === "模型") return ["分析"];
  if (tool === "Jenkins") return ["构建"];
  if (tool === "GitLab") return ["审核"];
  if (tool === "禅道") return ["缺陷"];
  const preferred: Record<string, FlowNode["kind"]> = {
    reviewer: "审核",
    builder: "构建",
    tester: "缺陷",
    person: "补充验证",
    planner: "范围",
    judge: "组合验收",
    writer: "报告",
  };
  const items: FlowNode["kind"][] =
    tool === "本机规则"
      ? ["范围", "组合验收", "报告"]
      : ["补充验证", "审核", "构建", "缺陷", "单端检查"];
  const first = preferred[agent.id];
  return first && items.includes(first)
    ? [first, ...items.filter((x) => x !== first)]
    : items;
}

/** 技能集合按完整编号和版本排序比较，不把子集或新依赖混入旧样本。 */
export function skillSignature(items: SkillRef[] = []) {
  return items.map(skillKey).sort().join(" / ");
}
/** 只对本人明确的证据评价计算采纳，业务结论独立展示。 */
export function feedbackSummary(rows: SkillUsage[]) {
  const votes = rows.filter((x) => x.review);
  const count = (outcome: SkillUsage["outcome"]) =>
    rows.filter((x) => x.outcome === outcome).length;
  return rows.length
    ? [
        votes.length
          ? "复核采纳 " +
            votes.filter((x) => x.review === "采纳").length +
            "/" +
            votes.length
          : "暂无采纳评价",
        "退回 " + count("已退回"),
        "需补证 " + votes.filter((x) => x.review === "需补证").length,
        "缺证 " + count("材料缺失"),
        "工具失败 " + count("工具失败"),
        "业务阻塞 " + count("业务阻塞"),
      ].join(" · ")
    : "暂无同类样本";
}

/** 在同一角色的详情中分组，不跨工具或配置合并采纳分母。 */
export function feedbackGroups(rows: SkillUsage[]) {
  const items = new Map<string, SkillUsage[]>();
  for (const x of rows) {
    const key =
      x.revision === undefined || x.at === undefined || !x.resolved
        ? "旧版，无法比较"
        : [
            "角色 v" + x.revision,
            x.kind,
            x.tool,
            "主选 " + (skillSignature(x.skills) || "无"),
            "实际 " + (skillSignature(x.resolved) || "无"),
          ].join(" · ");
    const list = items.get(key) ?? [];
    list.push(x);
    items.set(key, list);
  }
  return [...items].map(([key, list]) => ({
    key,
    list,
    summary: key.startsWith("旧版")
      ? "保留原运行与结论"
      : feedbackSummary(list),
  }));
}

/** 从选中项沿父子关系逐层展开。共享前置保留每条入边，下层只展开一次，避免菱形图指数复制。 */
export function skillPaths(book: FlowSkill[], roots: SkillRef[]) {
  const records = new Map(book.map((x) => [skillKey(x), x])),
    expanded = new Set<string>(),
    rows: string[] = [];
  /** 使用完整版本定位缺失引用，跨版本循环按技能编号终止。 */
  function walk(ref: SkillRef, path: FlowSkill[]) {
    const key = skillKey(ref),
      s = records.get(key),
      loop = path.some((x) => x.id === ref.id);
    const caption = (x: FlowSkill) =>
      x.name + " v" + x.version + (x.disabled ? "（已停用）" : "");
    const tail = !s
      ? "缺失 " + key
      : loop
        ? "循环"
        : path.length >= 64
          ? "层级过深"
          : expanded.has(key)
            ? "已展开"
            : undefined;
    if (tail || !s?.needs.length)
      rows.push(
        [
          ...path.map(caption),
          ...(s ? [caption(s)] : []),
          ...(tail ? [tail] : []),
        ].join(" → "),
      );
    if (!s || tail) return;
    expanded.add(key);
    for (const x of s.needs) walk(x, [...path, s]);
  }
  for (const x of roots) walk(x, []);
  return rows;
}
/** 按说明正文原词核对清单。显式标明具体命中来源，避免用字面匹配评判模型或人工质量。 */
export function inspectGuide(
  book: FlowSkill[],
  entry: FlowSkill,
  tool: SkillSpec["tools"][number],
  terms: string,
) {
  const actual = [
    ...book.filter((s) => skillKey(s) !== skillKey(entry)),
    entry,
  ];
  const result = resolveSkills(actual, [refOf(entry)], tool);
  const checks = [
    ...new Set(
      terms
        .split(/[\n、，,]/)
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ].map((word) => ({
    word,
    found: result.items
      .filter((s) => s.instructions.includes(word))
      .map((s) => s.name + " v" + s.version),
  }));
  return { checks, errors: result.errors, paths: skillPaths(actual, [entry]) };
}
