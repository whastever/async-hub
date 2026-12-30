import {
  operationLabels,
  type ChatOperation,
  type ChatQuestion,
  type ChatTurn,
} from "@orbit/protocol";

export type TurnWait = {
  offline?: boolean;
  question?: Pick<ChatQuestion, "blocking" | "sending">;
  approval?: "原生审批" | "工具审批";
  checking?: boolean;
};

/** 连续的文件操作合用一行，分类只影响展示，不影响调用次数。 */
export function operationCategory(kind: ChatOperation["kind"]) {
  return kind === "read" || kind === "fileSearch" ? "command" : kind;
}

/** 分段依据来自首次出现时的沟通和计划位置。旧数据只按原相邻顺序展示。 */
export function activityGroups(turn: ChatTurn) {
  const lines = turn.activity ?? [];
  const groups: number[][] = [];
  for (let i = 0; i < lines.length;) {
    const start = i;
    const op = turn.operations?.[start];
    const indices = [i++];
    if (op && op.kind !== "note") {
      while (i < lines.length) {
        const next = turn.operations?.[i];
        if (
          !next ||
          operationCategory(next.kind) !== operationCategory(op.kind) ||
          turn.activityEntries?.[start]?.section !==
            turn.activityEntries?.[i]?.section
        )
          break;
        indices.push(i++);
      }
    }
    groups.push(indices);
  }
  return groups;
}

/** 只在有快照依据的计划进入行标出步骤号，旧说明保持原文。 */
export function activityText(turn: ChatTurn, index: number) {
  const entry = turn.activityEntries?.[index];
  const text = turn.activity?.[index]?.trim() ?? "";
  return entry?.kind === "plan" && entry.step
    ? (entry.returned ? "已回到" : "") + "第 " + entry.step + " 步 · " + text
    : text;
}

/** 聚合公开的操作回执。整轮包含窗口以外的计数，局部分组只统计自己的成员。 */
export function operationSummary(turn: ChatTurn, group?: ChatOperation[]) {
  const operations = group ?? Object.values(turn.operations ?? {});
  const omitted = group ? undefined : turn.omittedActivity;
  const pending = operations.filter(
    (item) => item.kind !== "note" && item.state === "running",
  );
  const count = pending.length + (omitted?.running ?? 0);
  const running = turn.status === "生成中" ? count : 0;
  const done =
    operations.filter((item) => item.kind !== "note" && item.state === "done")
      .length + (omitted?.done ?? 0);
  const failed =
    operations.filter((item) => item.state === "failed").length +
    (omitted?.failed ?? 0);
  const kind = pending.at(-1)?.kind;
  const same =
    !omitted?.running &&
    kind &&
    kind !== "note" &&
    pending.every((op) => op.kind === kind);
  const verb = !same
    ? "正在执行操作"
    : kind === "command"
      ? "正在运行命令"
      : operationLabels[kind].running;
  // 只复用采集端已公开的动作对象。历史明细与文件路径不拼到当前标题。
  const pendingIndex =
    !group && same && running === 1 && kind !== "draw"
      ? Object.keys(turn.operations ?? {}).find(
          (key) => turn.operations![Number(key)] === pending[0],
        )
      : undefined;
  const line =
    pendingIndex === undefined
      ? ""
      : (turn.activity?.[Number(pendingIndex)] ?? "");
  const target =
    line &&
    line !== verb &&
    line.length <= 64 &&
    !line.includes("[已隐藏]") &&
    line.startsWith("正在")
      ? line
      : verb;
  const action = running
    ? target +
      (kind === "draw" && same && running === 1 ? "" : " · " + running + " 项")
    : "";
  return { running, done, failed, missing: count - running, action, pending };
}

/** 使用同一份轮次和交互快照确定活动及等待原因。历史永远不沿用运行图标。 */
export function turnActivity(turn: ChatTurn, wait?: TurnWait) {
  const counts = operationSummary(turn);
  const active = turn.status === "生成中";
  const writing =
    active &&
    !!turn.reply.trim() &&
    (!turn.progress || turn.progress.stage === "生成回复");
  const final =
    !!turn.reply.trim() &&
    (!active ||
      turn.replyPhase === "final" ||
      (turn.replyPhase === undefined && turn.choice.protocol !== "codex"));
  const question = active && wait?.question;
  const approval = active && wait?.approval;
  const idle = !counts.running && !writing && !turn.imageGeneration;
  const resting = !!(
    wait?.offline ||
    approval ||
    (question && !question.sending && (question.blocking || idle))
  );
  const failed = counts.failed ? counts.failed + " 次失败" : "";
  const unanswered = counts.missing ? counts.missing + " 次未返回" : "";
  const issues = [failed, unanswered].filter(Boolean).join(" · ");
  const questionLabel =
    question &&
    (question.sending
      ? "正在提交回答"
      : question.blocking || idle
        ? "等待你回答"
        : "有问题待答");
  const approvalLabel =
    approval && (wait?.checking ? "正在核对审批" : "等待" + approval);
  const work =
    counts.action ||
    (turn.imageGeneration
      ? "正在生成图片"
      : writing
        ? "正在生成回复"
        : counts.done || counts.failed
          ? "等待模型回复"
          : turn.progress?.stage === "推理中"
            ? "思考中"
            : "处理中");
  const label = !active
    ? turn.truncated
      ? "回复已截断"
      : turn.status
    : wait?.offline
      ? "引擎已失联，等待核对本轮结果"
      : [
          turn.recovering && "连接中断，服务正在重试",
          approvalLabel,
          !resting && !turn.recovering && work,
          resting && counts.running && counts.running + " 项待回执",
          !resting && counts.running && writing && "正在生成回复",
          questionLabel,
        ]
          .filter(Boolean)
          .join(" · ");
  return { ...counts, active, final, writing, label, resting, issues };
}
