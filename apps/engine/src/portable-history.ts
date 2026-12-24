import {captureDemand} from "./demand-archive";
import {
  Problem,
  redact,
  proof,
  type Category,
} from "../../../packages/protocol/src";
import {
  configuration,
  validatePortable,
  type ArchiveItem,
  type Portable,
} from "./portable-data";
import { maxPortableBytes } from "./portable-file";
import type { Store } from "./store";

/** 在同一轮同步读取中完成本机配置和只读历史的快照，不复用前端最近记录或执行对象。 */
export function capturePortable(
  db: Store,
  selected: Category[],
  app: string,
  now: number,
): Portable {
  const data = configuration(db, selected);
  let size = Buffer.byteLength(JSON.stringify(data));
  /** 逐行计算，防止聊天附件或深历史累加到超出单包容量。 */
  function add(
    rows: ArchiveItem[],
    key: string,
    title: string,
    time: number,
    body: string,
    file?: ArchiveItem["file"],
  ) {
    const item = {
      key,
      title: redact(title).slice(0, 4000),
      time,
      body: redact(body),
      file,
    };
    size += Buffer.byteLength(JSON.stringify(item));
    if (size > maxPortableBytes)
      throw new Problem("单包上限 64 MiB，请减少所选类别或分批备份");
    rows.push(item);
  }
  if (selected.includes("history")) {
    const rows: ArchiveItem[] = (data.history = []);
    for (const x of db.archiveRows("runs"))
      add(
        rows,
        "run/" + x.id,
        "监控 · " + x.name,
        x.time,
        [
          x.way,
          x.result,
          x.scope,
          "结果数 " + x.n,
          "页数 " + x.pages,
          "尝试 " + x.tries,
        ].join("\n"),
      );
    for (const x of db.archiveRows("changes"))
      add(
        rows,
        "change/" + x.id,
        "变化 · " + x.repo + " " + x.code,
        x.time,
        [x.title, x.type, x.status, x.sha].filter(Boolean).join("\n"),
      );
    for (const x of db.archiveRows("ci_runs"))
      add(
        rows,
        "ci/" + x.id,
        "构建 · " + x.job.join("/"),
        x.time,
        [x.number ? "#" + x.number : "未取得构建号", x.environment, x.status]
          .filter(Boolean)
          .join("\n"),
      );
  }
  if (selected.includes("evidence")) data.evidence = [];
  if (data.history || data.evidence) {
    for (const r of db.archiveRows("flow")) {
      const name = r.plan.name + " v" + r.plan.version,
        prefix = "flow/" + r.id;
      if (data.history) {
        add(
          data.history,
          prefix,
          "编排 · " + name,
          r.updated,
          [
            r.phase,
            r.trial ? "试跑" : "正式运行",
            ...r.steps.map((x) => x.id + " · " + x.state),
            r.signed
              ? "原签收人 " + r.signed.by + " · " + r.signed.reason
              : "未签收",
          ].join("\n"),
        );
        for (const [i, report] of [
          ...r.history,
          ...(r.report ? [r.report] : []),
        ].entries()) {
          add(
            data.history,
            prefix + "/report/" + i,
            "报告 · " + name + " · " + report.grade,
            report.time,
            [
              report.body,
              ...(report.accepted ?? []).map(
                (a) => a.node + " · " + a.description + " · " + a.reason,
              ),
            ].join("\n"),
          );
        }
      }
      if (data.evidence) {
        for (const s of r.steps) {
          for (const [i, f] of [
            ...s.attempts,
            ...(s.current ? [s.current] : []),
          ].entries()) {
            add(
              data.evidence,
              prefix + "/" + s.id + "/" + i,
              "证据 · " + name + " · " + s.id,
              f.time,
              [
                f.grade,
                f.expected,
                f.actual,
                f.source,
                "执行 " + f.actor + " · 复核 " + f.reviewer,
                ...f.why,
                ...f.warnings,
                f.proof ? JSON.stringify(proof.parse(f.proof), null, 2) : "",
              ].join("\n"),
            );
          }
        }
      }
    }
  }
  if (selected.includes("chat")) data.chat = [];
  if (selected.includes("files")) data.files = [];
  captureDemand(db,data,add);
  if (data.chat || data.files) {
    const projects = new Map(db.chatProjects().map((x) => [x.id, x.name]));
    const threads = new Map(db.chatThreads().map((x) => [x.id, x]));
    if (data.chat) {
      for (const [id, name] of projects)
        add(data.chat, "project/" + id, "对话项目 · " + name, 0, "项目资料");
      for (const thread of threads.values())
        add(
          data.chat,
          "thread/" + thread.id,
          "对话 · " + thread.title,
          thread.updated,
          [
            projects.get(thread.projectId ?? ""),
            thread.archived ? "曾归档" : "",
            thread.pinned ? "曾置顶" : "",
          ]
            .filter(Boolean)
            .join("\n"),
        );
    }
    for (const turn of db.archiveRows("turns")) {
      const title = threads.get(turn.thread)?.title ?? "未命名会话",
        key = "turn/" + turn.thread + "/" + turn.id;
      if (data.chat)
        add(
          data.chat,
          key,
          "消息 · " + title,
          turn.time,
          [
            "提问",
            turn.input.text,
            "回答 · " + turn.status,
            turn.reply,
            "附件 " + turn.input.files.length + " 份",
          ].join("\n"),
        );
      if (data.files)
        for (const [index, file] of turn.input.files.entries())
          add(
            data.files,
            key + "/" + index,
            "附件 · " + file.name,
            turn.time,
            "所属轮次 " + turn.id.slice(0, 8),
            // 换机只保留主动选入的附件副本，不携带原机目录的绑定编号。
            file.folderId ? { ...file, folderId: undefined } : file,
          );
    }
  }
  for (const { category, item } of db.priorArchives(selected)) {
    const rows = category === "drafts" ? data.drafts?.follows : data[category];
    if (rows) add(rows, item.key, item.title, item.time, item.body, item.file);
  }
  // 用户文稿中常见的显式令牌也遮盖。位图和用户明确选择的原附件内容保持字节不变。
  const safe = JSON.parse(
    JSON.stringify(data, function (key, value) {
      return typeof value === "string" &&
        !(key === "data" && typeof this.type === "string")
        ? redact(value)
        : value;
    }),
  );
  return validatePortable({
    format: 1,
    database: 3,
    app,
    time: now,
    selected,
    data: safe,
  });
}
