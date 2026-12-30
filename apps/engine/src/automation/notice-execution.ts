import {
  Problem,
  redact,
  type AutomationRequest,
  type NoticeExecution,
  type NoticeTrace,
  type Rule,
  type RuleOrigin,
  type RuleLog,
  type RuleEvent,
  type Run,
  type BriefDraft,
  type DemandBoard,
  type DemandSuggestion,
  type WorkAttempt,
  type ReviewSession,
  type RunSummary,
} from "@orbit/protocol";
import type { Store } from "../store";
import { stamp } from "../flow/flow-read";
import { suggestionState } from "../demand/demand-trigger";

/** 只固化影响本次判断的枚举、时间和编号。业务标签可能含服务地址，只保存其摘要。 */
export function originForRule(
  r: Rule,
  e: RuleEvent | undefined,
  now: number,
  failed?: Run,
): RuleOrigin {
  const basis: Record<Rule["kind"], string> = {
    新增审核: "本人新收到审核请求",
    审核超时: "审核等待达到 " + r.hours + " 小时，派发前复核未审状态",
    "P1 指派": "P1 缺陷指派给本人",
    验收提醒: "核对关联需求的完整缺陷范围",
    构建失败: "已确认的构建编号转为失败",
    日报草稿: "本地日历触发 · " + r.at,
  };
  return {
    revision: r.revision,
    kind: r.kind,
    at: e?.time ?? failed?.end ?? now,
    run: e?.run ?? failed?.id,
    range: e?.range ?? failed?.range,
    dedup: e ? stamp([r.id, e.tag]) : undefined,
    basis: failed ? "来源检查失败，未使用旧记录" : basis[r.kind],
    local: !!r.notify && !r.draft,
    remote: !!r.relay,
    draft: !!r.draft,
    merged: !!e?.merged,
  };
}

/** 运行动作只读取摘要。发现等待、失败或未知结果时，不让本机产物的成功覆盖外发风险。 */
function mark(
  v: NoticeExecution,
  stage: NoticeExecution["stage"],
  note?: string,
) {
  const rank: NoticeExecution["stage"][] = [
    "未采集",
    "完成",
    "已跳过",
    "排队中",
    "执行中",
    "等待处理",
    "失败",
    "待核对",
  ];
  if (rank.indexOf(stage) > rank.indexOf(v.stage)) v.stage = stage;
  if (note && !v.notes.includes(note)) v.notes.push(note);
}

/** 只读原监控执行的计数，故障正文、账号及查询参数留在原页面。 */
function monitor(db: Store, v: NoticeExecution, id: string) {
  let row: Run;
  try {
    row = db.run(id);
  } catch {
    v.notes.push("原监控检查已不可用，没有按当前任务补算。");
    return;
  }
  if (v.origin?.range !== undefined && v.origin.range !== row.range) {
    mark(v, "待核对", "原监控范围与当时记录不一致。");
    return;
  }
  v.source = {
    id: row.id,
    way: row.way,
    result: row.result,
    attempts: row.tries,
    range: row.range,
    time: row.time,
  };
  if (!v.rule) {
    v.stage = (
      {
        已中断: "待核对",
        失败: "失败",
        已跳过: "已跳过",
        排队中: "排队中",
        执行中: "执行中",
        成功: "完成",
      } as const
    )[row.result];
    v.result = row.result;
  }
}

/** 外发回执按实际通道分别结算，重启后缺失私聊回执只能由本人核实。 */
function receipts(v: NoticeExecution, rows: NoticeTrace[], active: boolean) {
  const latest = new Map<string, string>();
  for (const row of rows) {
    if (
      row.channel === "私聊" ||
      row.channel === "基础通知" ||
      row.channel === "规则通知"
    )
      latest.set(row.channel, row.phase);
    v.actions.push({
      phase: row.phase,
      channel: row.channel,
      time: row.time,
      reason:
        row.phase === "未确认"
          ? row.reason.startsWith("已领取")
            ? "已领取，等待动作结果"
            : "结果未确认，须回原页面核实"
          : redact(row.reason).slice(0, 240),
    });
  }
  for (const [channel, phase] of latest) {
    if (
      phase === "结果未知" ||
      (phase === "已请求" && channel === "私聊" && !active)
    )
      mark(v, "待核对", channel + "未取得回执，请在原通道核实，不自动补发。");
    else if (phase === "投递失败") mark(v, "失败", channel + "投递失败。");
    else if (phase === "已请求")
      mark(v, "执行中", channel + "已请求，仍在等待回执。");
    else if (phase === "待投递" || phase === "待汇总") mark(v, "排队中");
  }
}

/** 审批与签收只展示原任务的当前结果。运行、计划和版本须同时匹配。 */
function linkedRun(db: Store, v: NoticeExecution, a: WorkAttempt) {
  const id = a.run;
  if (!id || !a.sent || !a.target || a.mode === "人工") return;
  if (a.mode === "固定工作流") {
    const run = db.record<RunSummary>("flowSummary", id);
    if (
      !run ||
      run.id !== id ||
      run.plan !== a.target.id ||
      run.version !== a.target.version ||
      run.parent ||
      run.trial
    ) {
      v.notes.push("原工作流运行已不可用，不能改用其他版本。");
      return;
    }
    // 有的工作流已产出阶段报告，但仍有未授权的步骤。只带出公共状态，不显示行动原因中的业务原文。
    const pending = ["待授权", "待复核", "待举证", "待发送"].includes(
      run.action?.title ?? "",
    )
      ? run.action!.title
      : "";
    v.artifacts.push({
      title: a.mode,
      detail: [run.phase, pending, run.calls + " 次调用"]
        .filter(Boolean)
        .join(" · "),
      target: a.mode,
      id,
    });
    if (!a.settled && (pending || ["已暂停", "待确认"].includes(run.phase)))
      mark(v, "等待处理", "请回原工作流核对等待事项。");
  } else {
    const r = db.record<ReviewSession>("reviewTask", id);
    if (
      !r ||
      r.id !== a.target.id ||
      r.id !== id ||
      r.revision < a.target.version
    ) {
      v.notes.push("原智能体评审已不可用。");
      return;
    }
    v.artifacts.push({
      title: "智能体评审",
      detail: [r.status, r.decision].filter(Boolean).join(" · "),
      target: "智能体",
      id,
    });
    if (!a.settled) {
      if (r.status === "结果待核实")
        mark(v, "待核对", "智能体执行结果待核实。");
      else if (
        [
          "待确认计划",
          "待授权",
          "待输入",
          "待复核",
          "已暂停",
          "已阻塞",
        ].includes(r.status)
      )
        mark(v, "等待处理", "请回原评审核对审批或输入。");
    }
  }
}

/** 只取这次采纳新建的节点，不把既有画布中其他工作、会话、评价或成果归给当前规则。 */
function adoption(
  db: Store,
  v: NoticeExecution,
  board: DemandBoard,
  revision: number,
) {
  const before = db.record<DemandBoard>(
    "demandVersion",
    board.id + ":" + (revision - 1),
  );
  const saved = db.record<DemandBoard>(
    "demandVersion",
    board.id + ":" + revision,
  );
  const event = db.record<{ kind: string }>(
    "demandEvent",
    board.id + ":" + revision,
  );
  if (!saved || !before || event?.kind !== "套用路径") {
    v.notes.push("缺少采纳当时的版本，不推断执行归属。");
    return;
  }
  const old = new Set(before.nodes.map((n) => n.id)),
    work = board.work;
  for (const [i, node] of saved.nodes.filter((n) => !old.has(n.id)).entries()) {
    const current = board.nodes.some((n) => n.id === node.id);
    const room = board.rooms.find(
      (r) => r.node === node.id && !r.fork && r.id === node.id,
    );
    const attempts =
      work?.attempts.filter(
        (a) => a.node === node.id && a.revision >= revision,
      ) ?? [];
    v.artifacts.push({
      title: "采纳步骤 " + (i + 1),
      detail: !current
        ? "节点已移除"
        : "讨论 " +
          (room?.turns.length ?? 0) +
          " 轮 · " +
          attempts.length +
          " 次尝试",
      ...(current && room
        ? { target: "需求" as const, id: board.id, node: node.id }
        : {}),
    });
    if (
      current &&
      !attempts.length &&
      ["草稿", "推进中"].includes(work?.phase ?? "草稿")
    )
      mark(v, "等待处理", "有采纳的节点尚未开始。");
    for (const a of attempts) {
      const last = a === attempts.at(-1) && current;
      v.artifacts.push({
        title: a.mode + " · 第 " + a.generation + " 代",
        detail:
          a.state + " · " + a.id.slice(0, 8) + (a.invalid ? " · 需重验" : ""),
      });
      if (last) {
        if (a.state === "待核实") mark(v, "待核对", "存在未核实的执行回执。");
        else if (a.state === "等待输入" || a.state === "暂停")
          mark(v, "等待处理", "节点等待本人处理。");
        else if (a.state === "失败") mark(v, "失败");
        else if (a.state === "运行") mark(v, "执行中");
        else if (a.state === "排队") mark(v, "排队中");
        else if (a.invalid) mark(v, "等待处理", "原结论需要重新核验。");
      }
      linkedRun(db, v, a);
      for (const team of work?.teams?.filter((t) => t.attempt === a.id) ?? []) {
        for (const child of team.children) {
          const checked = team.checks?.findLast((x) => x.child === child.id);
          let state = child.manual ? "人工接续" : "未派发";
          if (child.action) {
            const result = db.record<{ state: string }>(
              "demandChild",
              child.action,
            );
            state = db.demandSources.denied(child.action)
              ? "来源已撤权"
              : (result?.state ?? "未取得回执");
          }
          v.artifacts.push({
            title: "委派 · " + child.id.slice(0, 8),
            detail: state + " · " + (checked?.result ?? "未复核"),
          });
        }
      }
      for (const o of work?.outputs.filter(
        (o) => o.attempt === a.id && o.node === a.node,
      ) ?? []) {
        const check = work?.checks.findLast(
          (x) => x.node === a.node && x.version === o.version,
        );
        v.artifacts.push({
          title: "成果 v" + o.version,
          detail:
            (o.adopted ? "已采纳" : "未采纳") +
            " · " +
            (check
              ? "验收" + check.result + (check.signed ? " · 已签收" : "")
              : "未验收"),
        });
        if (
          last &&
          o.adopted &&
          (!check || check.result !== "通过" || (node.sign && !check.signed))
        )
          mark(v, "等待处理", "有成果尚待核验或签收。");
      }
    }
  }
}

/** 产物由持久身份连接。停用不抹去已发生的本机动作，失效来源只提示缺口。 */
function artifacts(db: Store, v: NoticeExecution, log: RuleLog, now: number) {
  const ref = log.where;
  if (ref?.kind === "草稿" && !log.origin?.draft) {
    const draft = db.record<BriefDraft>("brief", ref.id);
    if (draft?.origin === log.rule)
      v.artifacts.push({
        title: "日报草稿",
        detail: "已保存在本机",
        id: draft.id,
        target: "草稿",
      });
  }
  if (ref?.kind === "构建" && db.build(ref.id))
    v.artifacts.push({
      title: "来源构建",
      detail: "查看原编号",
      id: ref.id,
      target: "构建",
    });
  if (ref?.kind === "需求" && db.record("workspace", ref.id))
    v.artifacts.push({
      title: "来源工作区",
      detail: "查看原需求",
      id: ref.id,
      target: "工作区",
    });
  if (log.origin && !log.origin.draft) return;
  const item = db
    .records<DemandSuggestion>("demandSuggestion")
    .find(
      (x) =>
        x.id === log.id &&
        x.rule === log.rule &&
        (!log.origin || x.revision === log.origin.revision),
    );
  if (!item) return;
  const suggestion = suggestionState(db, item, now);
  const board = db.record<DemandBoard>("demand", item.canvas);
  if (!board || db.discussions.blocked(board.id)) {
    v.notes.push("已产生建议，原需求已移除或来源失效。");
    return;
  }
  v.artifacts.push({
    title: item.canvas === item.id ? "新建需求草稿" : "已有需求的建议",
    detail:
      "模板 v" +
      item.version +
      " · " +
      suggestion.state +
      (suggestion.applied ? " · 采纳于 r" + suggestion.applied : ""),
    target: "需求",
    id: board.id,
  });
  if (suggestion.state === "待处理" || suggestion.state === "暂缓")
    mark(v, "等待处理", "建议仍待本人确认，不会自动启动。");
  if (suggestion.state === "已采纳" && suggestion.applied)
    adoption(db, v, board, suggestion.applied);
}

/** 通过明确的检查轨迹或规则日志读取。没有可证明的关联时保留旧记录，不借用最新配置或同名运行。 */
export function noticeExecution(
  db: Store,
  m: Extract<AutomationRequest, { op: "noticeExecution" }>,
  now: number,
  active: Set<string>,
): NoticeExecution {
  if (m.base) {
    const row = db.record<NoticeTrace>("noticeTrail", m.id);
    if (!row?.run || row.channel !== "基础通知")
      throw new Problem("原提醒已不可用");
    const v: NoticeExecution = {
      id: row.run,
      time: row.time,
      event: row.event,
      stage: "未采集",
      result: "基础通知",
      actions: [],
      notes: [],
      artifacts: [],
    };
    monitor(db, v, row.run);
    const rows = db.traces("run", row.run, { event: row.event }).reverse();
    receipts(
      v,
      rows.filter((x) => x.channel === "基础通知"),
      false,
    );
    for (const id of new Set(
      rows.filter((x) => x.execution).map((x) => x.execution!),
    )) {
      const log = db.record<RuleLog>("ruleLog", id);
      if (log?.event === row.event && log?.origin?.run === row.run)
        v.artifacts.push({
          title: "同一事件的规则",
          detail: log.origin.kind + " · " + log.result,
          target: "规则",
          id,
        });
    }
    return v;
  }
  const log = db.record<RuleLog>("ruleLog", m.id);
  if (!log || log.id !== m.id)
    throw new Problem("运行记录已移除，请刷新时间线");
  const rule = db.record<Rule>("rule", log.rule),
    origin = log.origin;
  const v: NoticeExecution = {
    id: log.id,
    rule: log.rule,
    revision: origin?.revision,
    event: log.event,
    time: log.time,
    origin,
    stage: "未采集",
    result: log.result,
    actions: [],
    notes: [],
    artifacts: [],
    policy: !rule
      ? "原规则已移除"
      : !rule.enabled
        ? "当前已停用"
        : !origin
          ? "旧版未记录修订"
          : rule.revision === origin.revision
            ? "原修订仍启用"
            : "当前已换版",
  };
  const running = active.has(log.id);
  if (log.result === "已跳过" || log.result === "已失效") v.stage = "已跳过";
  else if (log.result === "失败") v.stage = "失败";
  else if (log.result === "待提醒")
    v.stage = db
      .records<{ id: string }>("ruleQueue")
      .some((p) => p?.id === log.id)
      ? "排队中"
      : "待核对";
  else if (log.result === "未确认") v.stage = running ? "执行中" : "待核对";
  else if (origin) v.stage = "完成";
  if (origin?.run) monitor(db, v, origin.run);
  if (!origin) v.notes.push("旧记录缺少运行关联，无法核实当时的渠道与回执。");
  const rows = db
    .traces("execution", m.id)
    .filter((x) => x.rule === log.rule && x.revision === origin?.revision)
    .reverse();
  if (
    log.result === "已合并" &&
    origin?.local &&
    origin.merged &&
    origin.run &&
    log.event
  ) {
    const base = db
      .traces("run", origin.run, { event: log.event })
      .filter((x) => x.channel === "基础通知")
      .reverse();
    if (base.length) rows.push(...base);
    else mark(v, "待核对", "沿用了已有提醒，但没有保留该提醒的回执。");
  }
  // 同一通道按记账先后判断，系统校时不能让旧请求覆盖最终回执。
  receipts(v, rows, running);
  if (
    origin?.remote &&
    ["已触发", "已合并"].includes(log.result) &&
    !rows.some((row) => row.channel === "私聊")
  ) {
    mark(v, "待核对", "缺少所选私聊的回执，不自动补发。");
  }
  artifacts(db, v, log, now);
  if (v.stage === "待核对" && !v.notes.length)
    v.notes.push("结果未核实，不自动重试。请检查原执行和通知通道。");
  return v;
}
