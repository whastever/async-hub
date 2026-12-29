import { activityFacts } from "./activity";
import { stamp } from "../flow/flow-read";
import { randomUUID } from "node:crypto";
import {
  dailyActions,
  actionReason,
  Problem,
  redact,
  belongs,
  briefDraft,
  reviseSeed,
  taskSeed,
  type Material,
  type BriefQuery,
  type BriefDraft,
  type BriefRequest,
  type BriefData,
  type PendingItem,
  type SpaceRecord,
  type Repository,
  type StoryInfo,
  type TaskSeed,
  type BuildRun,
  type Change,
} from "@orbit/protocol";
import { extraTodos } from "../workspace/workspace";
import type { Store } from "../store";
import { authored } from "../workspace/repositories";
/** 已结束且有明确成败结果才参与分母，未确认和运行中单列。 */
export function buildRate(rows: BuildRun[]) {
  const closed = rows.filter((x) =>
      ["成功", "不稳定", "失败"].includes(x.status),
    ),
    success = closed.filter((x) => x.status === "成功").length;
  const durations = closed.flatMap((x) =>
    x.duration != null ? [x.duration] : [],
  );
  return {
    rate: closed.length
      ? Math.round((success * 1000) / closed.length) / 10 + "%"
      : "未知",
    success,
    count: closed.length,
    other: rows.length - closed.length,
    duration: durations.length
      ? Math.round(
          durations.reduce((a, b) => a + b, 0) / durations.length / 1000,
        ) + " 秒"
      : "未知",
    samples: durations.length,
  };
}
/** 同账号多任务命中的同次变化按远端版本和责任合并，保留独立的重新激活。 */
export function distinctChanges(rows: Change[]) {
  const seen = new Set<string>();
  return rows.filter((x) => {
    const key = JSON.stringify([
      x.identity ?? [x.task, x.key],
      x.type,
      x.sha,
      x.updated,
      x.status,
      x.activations,
      x.priority,
      x.who,
      x.updated || x.sha ? null : x.time,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
/** 按服务清单中的当前状态组织可追溯事实，不将关注关系冒充本人贡献。 */
function ticket(x: PendingItem, now: number): Material {
  const waiting =
    x.reviewSince === undefined
      ? "等待时长未知"
      : "已等待 " +
        Math.max(0, Math.floor((now - x.reviewSince) / 3600000)) +
        " 小时";
  return {
    label: x.repo + " " + x.code + " · " + x.title,
    text: [
      x.status,
      x.priority,
      x.assigned ? "指派给我" : undefined,
      x.draft ? "草稿" : x.reviewRequested ? "待我审核，" + waiting : undefined,
      x.from ? x.from + " → " + x.to : undefined,
      x.sha ? "SHA " + x.sha : undefined,
      x.s ? "指派 " + x.who : "作者 " + x.who,
      x.follow?.status,
    ]
      .filter(Boolean)
      .join(" · "),
    time: x.reviewSince ?? x.discovered,
    source: { kind: "原单", id: x.identity, version: x.sha },
  };
}
/** 在本地时间范围内整理来源，原始变更链接、凭据及未选仓库的内容均不加入摘要。 */
export async function facts(
  db: Store,
  q: BriefQuery,
  now = Date.now(),
): Promise<BriefData> {
  const items: Material[] = [],
    gaps: string[] = [],
    period = db.period(q.from, q.to),
    spaces = db.records<SpaceRecord>("workspace");
  const focus = spaces.find((x) => x.id === q.space);
  if (q.space && !focus) throw new Problem("需求已移除，请重新选择");
  const scoped = focus ? [focus] : spaces;
  const raw = db
    .checklist()
    .filter((x) => !focus || focus.members.includes(x.identity));
  const builds = period.builds.filter(
    (x) =>
      (!focus || belongs(focus, x)) &&
      (!q.build || q.build === x.id) &&
      (!q.runs || q.runs.includes(x.id)),
  );
  const changes = distinctChanges(
    period.changes.filter(
      (x) => !focus || (!!x.identity && focus.members.includes(x.identity)),
    ),
  );
  const report = q.kind === "日报" || q.kind === "周报",
    stats = q.kind === "研发统计",
    progress = q.kind === "需求进度",
    today = q.kind === "今日重点",
    release = q.kind === "发布说明";
  if (period.changes.length > 10000 || period.builds.length > 10000)
    gaps.push("记录超出本机单次统计范围，请缩短日期后复核");
  if (focus && period.changes.some((x) => !x.identity))
    gaps.push("旧动态缺少身份快照，不纳入按需求过滤的统计");
  const tasks = db
    .tasks()
    .filter(
      (t) => !t.arch && (!focus || raw.some((x) => x.sources.includes(t.id))),
    );
  for (const t of tasks)
    if (t.error || !t.last)
      gaps.push(
        t.name + (t.error ? " 上次查询失败，仅保留历史结果" : " 未同步"),
      );
  /** 只在归属明确时标注需求，多个归属共用一条证据。 */
  function group(match: (s: SpaceRecord) => boolean) {
    return (
      scoped
        .filter(match)
        .map((s) => s.number + " " + s.name)
        .join(" / ") || "未关联需求"
    );
  }
  if (q.identity) {
    const item = raw.find((x) => x.identity === q.identity);
    if (item) items.push(ticket(item, now));
    else gaps.push("单据不在当前清单，无法核对最新状态");
  }
  if (q.change) {
    const x = db.change(q.change);
    items.push({
      label: x.repo + " " + x.code + " " + x.type,
      text:
        x.title + " · " + x.status + " · " + (x.sha || x.updated || "版本未知"),
      time: x.time,
      source: { kind: "变化", id: x.id, key: x.key, version: x.sha },
    });
  }
  if (today) {
    const local = extraTodos(db).filter((t) => {
      if (!focus) return true;
      if (t.s === 1) return t.space === focus.id;
      const b = db.build(t.key);
      return !!b && belongs(focus, b);
    });
    const runs = db.summaries
      .actions()
      .filter((x) => !focus || x.space === focus.id);
    for (const row of dailyActions([...raw, ...local], runs, now)) {
      items.push({
        label: row.title,
        text: row.next + " · " + actionReason(row),
        time: row.time,
        source: row.source,
        group: row.queue,
      });
    }
    if (focus && raw.length !== focus.members.length)
      gaps.push("部分已关联记录已不可见，需核对原单");
    for (const s of scoped)
      if (db.record<StoryInfo>("story", s.id)?.errors?.length)
        gaps.push(s.name + " · 任务同步不完整");
  }
  if (progress || stats) {
    const list = raw.slice();
    list.sort(
      (a, b) =>
        Number(b.priority === "P1") - Number(a.priority === "P1") ||
        (a.reviewSince ?? now) - (b.reviewSince ?? now),
    );
    for (const x of list)
      items.push({
        ...ticket(x, now),
        group: group((s) => s.members.includes(x.identity)),
      });
    if (focus && raw.length !== focus.members.length)
      gaps.push("部分已关联记录已不可见，需核对原单");
  }
  if (progress || stats || report) {
    const repos = db.records<Repository>("repo");
    for (const s of scoped) {
      const title = s.number + " " + s.name;
      const story = db.record<StoryInfo>("story", s.id);
      if (!report || (s.updated >= q.from && s.updated < q.to))
        items.push({
          label: title,
          text:
            "本机状态 " +
            s.status +
            " · 负责人 " +
            (s.owner || "未知") +
            " · 截止 " +
            (s.due || "待定") +
            (story
              ? " · 禅道 " + story.status + " / " + story.stage
              : " · 禅道未同步"),
          time: s.updated,
          source: { kind: "需求", id: s.id },
          group: title,
        });
      for (const t of story?.tasks ?? []) {
        if (report && (story!.time < q.from || story!.time >= q.to)) continue;
        items.push({
          label: "任务 #" + t.id + " " + t.name,
          text:
            t.owner +
            " · " +
            t.status +
            " · 截止 " +
            (t.due || "未知") +
            " · 累计登记 " +
            (t.hours === undefined ? "未知" : t.hours + " 小时") +
            "，尚未核实本期工时",
          group: title,
          source: { kind: "任务", id: s.id, key: t.id },
          time: story!.time,
        });
      }
      if (story?.errors.length) gaps.push(title + " · 任务同步不完整");
      if (progress && !s.roots.length)
        gaps.push(title + " · 未关联仓库，提测范围未核实");
      for (const repo of repos.filter((x) => s.roots.includes(x.id))) {
        if (progress) {
          const related = raw.filter(
            (x) =>
              !x.s &&
              s.members.includes(x.identity) &&
              x.repo.split("/").at(-1) === repo.name,
          );
          const mapped = db
            .builds()
            .filter(
              (b) =>
                belongs(s, b) &&
                b.job.some(
                  (part) => part.toLowerCase() === repo.name.toLowerCase(),
                ),
            );
          items.push({
            label: repo.name + " · " + repo.branch,
            text: [
              repo.error || "本机版本 " + repo.sha,
              related.length
                ? "同名 MR 候选 " + related.map((x) => x.code).join(",")
                : "没有同名 MR",
              mapped.length
                ? "同名 Job 最近结果 " + mapped[0].status
                : "没有同名构建证据，需核实映射",
            ].join(" · "),
            group: title,
            time: repo.time,
            source: { kind: "仓库", id: repo.id, version: repo.sha },
          });
        }
        if (report && q.commits && focus) {
          try {
            const result = await authored(repo, q.from, q.to);
            if (result.truncated)
              gaps.push(repo.name + " · 仅检查当前分支前 1000 条提交");
            for (const c of result.items)
              items.push({
                label: "Git · " + repo.name,
                text:
                  "作者邮箱匹配本机配置，待核实本人操作 · " +
                  c.sha +
                  " " +
                  c.title,
                time: c.time,
                group: title,
                source: { kind: "仓库", id: repo.id, version: c.sha },
              });
          } catch {
            gaps.push(repo.name + " 无法核对本机作者或提交");
          }
        }
      }
    }
  }
  if (report || stats) {
    for (const c of changes)
      items.push({
        label: c.repo + " " + c.code + " · " + c.type,
        text:
          c.title +
          " · " +
          c.status +
          " · " +
          (c.sha || c.priority || "") +
          " · 项目动态，非本人操作证明",
        time: c.time,
        source: { kind: "变化", id: c.id, key: c.key, version: c.sha },
        group: group((s) => !!c.identity && s.members.includes(c.identity)),
      });
    if (report)
      for (const draft of db.records<BriefDraft>("brief")) {
        if (
          !["构建排障", "MR 评审", "Bug 分析"].includes(draft.query.kind) ||
          draft.updated < q.from ||
          draft.updated >= q.to ||
          (focus &&
            draft.query.space !== focus.id &&
            !draft.sources.some(
              (x) =>
                (x.kind === "原单" && focus.members.includes(x.id)) ||
                (x.kind === "构建" && builds.some((b) => b.id === x.id)),
            ))
        )
          continue;
        items.push({
          label: "可选处理记录 · " + draft.title,
          text: [draft.text, ...draft.sections].join("\n").slice(0, 3000),
          time: draft.updated,
          source: { kind: "草稿", id: draft.id },
          private: true,
        });
      }
  }
  const selected = q.build
    ? [db.build(q.build)].filter((x): x is BuildRun => !!x)
    : progress
      ? db.builds().filter((b) => !focus || belongs(focus, b))
      : builds;
  if (q.build && !selected.length) gaps.push("未找到指定构建");
  if (release) {
    if (!q.runs?.length) gaps.push("必须勾选本次版本包含的构建");
    if (q.runs?.some((id) => !selected.some((b) => b.id === id)))
      gaps.push("部分已选构建不在日期或项目范围内");
    gaps.push("按用户指定构建范围整理，未核实实际生产发布与变更清单");
  }
  if (!today && (progress || q.build || report || stats || release))
    for (const b of selected) {
      if (release && !q.runs?.includes(b.id)) continue;
      items.push({
        label: b.job.join("/") + " #" + (b.number ?? "未知"),
        text:
          "本机提交 · " +
          b.status +
          " · " +
          (b.environment || "环境未知") +
          " · " +
          (b.duration == null
            ? "耗时未知"
            : Math.round(b.duration / 1000) + " 秒") +
          (b.warning ? " · 状态待核对" : ""),
        time: b.time,
        source: { kind: "构建", id: b.id },
        group: group((s) => belongs(s, b)),
      });
    }
  const summary: BriefData["stats"] = [];
  if (report || stats) {
    const activity = activityFacts(db, q, scoped);
    if (report) {
      items.unshift(...activity.items.filter((x) => x.owner === "本人"));
      items.push(...activity.items.filter((x) => x.owner === "系统"));
    } else summary.push(...activity.stats);
    if (activity.truncated)
      gaps.push("超过一万条处理动作，仅统计最近一万条。请缩小时间范围");
    if (report && activity.limited)
      gaps.push("本人及系统操作明细超过 500 条，请缩小日期范围");
  }
  if (stats) {
    const review = raw.filter((x) => x.reviewRequested && !x.draft),
      hours = review.flatMap((x) =>
        x.reviewSince ? [Math.floor((now - x.reviewSince) / 3600000)] : [],
      );
    const rate = buildRate(builds);
    summary.push(
      {
        name: "当前待审",
        value: String(review.length),
        hint:
          "最长等待 " +
          (hours.length ? Math.max(...hours) + " 小时" : "未知") +
          " · 有时间 " +
          hours.length +
          " 条",
      },
      {
        name: "构建成功率",
        value: rate.rate,
        hint:
          rate.success +
          "/" +
          rate.count +
          "，仅成功、失败及不稳定。其他 " +
          rate.other +
          "，含提交未确认 " +
          builds.filter((x) => x.status === "提交未确认").length,
      },
      {
        name: "平均构建耗时",
        value: rate.duration,
        hint: "已结束且有耗时 " + rate.samples + " 条",
      },
      {
        name: "重新激活",
        value: String(
          changes.filter((x) => x.type.includes("重新激活")).length,
        ),
        hint: "本期独立动态，未同步期间可能漏计",
      },
    );
    const middle = (q.from + q.to) / 2;
    for (const [name, start, end] of [
      ["前半段", q.from, middle],
      ["后半段", middle, q.to],
    ] as const) {
      const rate = buildRate(
        builds.filter((x) => x.time >= start && x.time < end),
      );
      const dynamic = changes.filter((x) => x.time >= start && x.time < end);
      summary.push({
        name,
        value: rate.rate,
        hint:
          "成功 " +
          rate.success +
          "/" +
          rate.count +
          " · 新增审核 " +
          dynamic.filter((x) => x.type.includes("新增审核")).length +
          " · 重新激活 " +
          dynamic.filter((x) => x.type.includes("重新激活")).length,
      });
    }
    summary.push({
      name: "需求现况",
      value: String(scoped.length),
      hint:
        [...new Set(scoped.map((x) => x.status))]
          .map(
            (status) =>
              status + " " + scoped.filter((x) => x.status === status).length,
          )
          .join("，") || "暂无关联需求",
    });
    if (!tasks.length) gaps.push("无可确认的检查范围");
    items.unshift({
      label: "本机统计",
      text: summary
        .map((x) => x.name + " " + x.value + " · " + x.hint)
        .join("\n"),
    });
  }
  if (!items.length) gaps.push("当前范围没有可用记录");
  if (items.length > 500)
    gaps.push("只展示前 500 条明细，请按时间或需求缩小范围");
  return {
    items: items.slice(0, 500).map((x) => ({
      ...x,
      recordId: report
        ? (x.recordId ?? stamp([x.source, x.time, x.label, x.text]))
        : undefined,
      label: redact(x.label),
      text: redact(x.text),
      group: x.group && redact(x.group),
    })),
    stats: summary,
    gaps: gaps.map(redact),
  };
}

/** 定时日报仅追加新证据，不覆盖用户正文、会议、工时和已编辑的数据。 */
export async function dailyDraft(
  db: Store,
  time: number,
  rule: string,
  space?: string,
) {
  const from = new Date(time).setHours(0, 0, 0, 0),
    through = new Date(from);
  through.setDate(through.getDate() + 1);
  const q: BriefQuery = { kind: "日报", from, to: through.getTime(), space };
  const result = await facts(db, q, time);
  const prior = db
    .records<BriefDraft>("brief")
    .find(
      (x) =>
        x.origin === rule && x.query.from === from && x.query.space === space,
    );
  const draft: BriefDraft = prior ?? {
    id: randomUUID(),
    title: "日报 · " + new Date(time).toLocaleDateString("zh-CN"),
    text: "会议（待确认）\n实际工时（待确认）\n风险与下一步\n\n本机记录，个人贡献待核实",
    sections: [],
    sources: [],
    query: q,
    origin: rule,
    updated: time,
    generated: [],
  };
  const seen = new Set(draft.generated ?? []);
  const included = new Set(draft.included ?? []);
  for (const x of result.items.filter(
    (x) => !x.private && !x.owner && x.source,
  )) {
    const key = JSON.stringify([x.source, x.time, x.text]).slice(0, 2048);
    if (seen.has(key) || (x.recordId && included.has(x.recordId))) continue;
    if (x.recordId) included.add(x.recordId);
    draft.text +=
      "\n- " + (x.group || "未关联需求") + " · " + x.label + " " + x.text;
    draft.sources.push(x.source!);
    seen.add(key);
  }
  if (!prior && result.gaps.length)
    draft.text += "\n待核实\n" + result.gaps.join("\n");
  draft.generated = [...seen];
  draft.included = [...included];
  draft.updated = time;
  db.putRecord("brief", draft.id, briefDraft.parse(draft));
  return draft;
}
/** 本地保存与导出无远程动作；计划草稿只存可编辑文本，不能附带运行权限。 */
export async function handleBrief(
  db: Store,
  m: BriefRequest,
  now: number,
  refresh: () => void,
) {
  switch (m.op) {
    case "briefFacts":
      return facts(db, m.query, now);
    case "briefList":
      return db
        .records<BriefDraft>("brief")
        .sort((a, b) => b.updated - a.updated);
    case "briefSave": {
      const prior = db.record<BriefDraft>("brief", m.data.id);
      if (prior && prior.updated !== m.data.updated)
        throw new Problem("草稿已有更新，请重新打开后合并");
      const draft = {
        ...m.data,
        origin: prior?.origin,
        generated: prior?.generated,
        updated: now,
        text: redact(m.data.text),
        title: redact(m.data.title),
        sections: m.data.sections.map(redact),
      };
      db.putRecord("brief", draft.id, draft);
      refresh();
      return draft;
    }
    case "briefRemove":
      db.dropRecord("brief", m.id);
      refresh();
      return;
    case "briefExport":
      throw new Problem("请通过桌面端选择位置");
    case "taskSeed": {
      const seed = m.data;
      const previous = db.record<TaskSeed>("seed", seed.id);
      if ((previous?.revision ?? 0) !== (seed.revision ?? 0))
        throw new Problem("草稿已更新或移除，请重新打开");
      const next = reviseSeed(
        {
          ...seed,
          thread: previous ? previous.thread : seed.thread,
          turn: previous ? previous.turn : seed.turn,
          original: previous
            ? previous.original
            : seed.original === undefined
              ? undefined
              : redact(seed.original),
          constraints: redact(seed.constraints ?? ""),
          review: redact(seed.review ?? ""),
          time: now,
          goal: redact(seed.goal),
          scope: redact(seed.scope),
          inputs: redact(seed.inputs),
          output: redact(seed.output),
          criteria: redact(seed.criteria),
        },
        previous,
      );
      if (!taskSeed.safeParse(next).success)
        throw new Problem("草稿过长，请拆分后保存");
      db.putRecord("seed", seed.id, next);
      refresh();
      return;
    }
    case "taskSeeds": {
      // 草稿编辑和转计划时读取落库后的那一份，避免等待整页列表刷新或传输无关的原文。
      if (m.id === undefined) return db.records<TaskSeed>("seed");
      const saved = db.record<TaskSeed>("seed", m.id);
      return saved ? [saved] : [];
    }
    case "seedRemove":
      db.dropRecord("seed", m.id);
      refresh();
      return;
  }
}
