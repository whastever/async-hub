import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  mappingKey,
  redact,
  clock,
  belongs,
  localDay,
  type Entry,
  type Change,
  type RuleRelay,
  type RuleEvent,
  type Task,
  type Connection,
  type Run,
  type SpaceRecord,
  type RuleInput,
  type BuildRun,
  type RuleReview,
} from "@orbit/protocol";
import type { Store } from "../store";
import type { Reader } from "../connections/reader";
/** 启用与消费共用检查，避免保存成功的验收规则永远等不到符合条件的查询。 */
export function acceptanceIssue(
  task: Task,
  conn: Connection,
  space: SpaceRecord,
) {
  if (!conn.authId || conn.authId !== space.authId)
    return "请将需求与监控任务绑定到同一禅道账号";
  if (
    task.s !== 1 ||
    task.scope !== 1 ||
    task.target !== space.number ||
    task.status !== "全部状态" ||
    task.priority !== "全部优先级"
  )
    return "需要同账号、同需求、全部状态和全部优先级的完整查询";
  return "";
}
/** 检查全范围与产品归属，并确认上次每个未处理项都仍有对应状态。 */
export function acceptance(
  task: Task,
  conn: Connection,
  space: SpaceRecord,
  previous: Entry[] | undefined,
  current: Entry[],
) {
  const issue = acceptanceIssue(task, conn, space);
  if (issue) return issue;
  if (!previous) return "首次基准";
  const selected = (row: Entry) =>
    row.story === space.number && row.productId === space.product;
  const now = current.filter(selected),
    before = previous.filter(selected);
  if (!before.some((x) => x.status === "激活"))
    return "此前没有已核实的激活缺陷";
  if (!now.length || before.some((old) => !now.some((x) => old.key === x.key)))
    return "结果为空或范围缩小";
  if (now.some((x) => !["已解决", "已关闭"].includes(x.status)))
    return "仍有未解决缺陷";
  return "";
}
/** 使用专用审核人状态，账号 active 和仅被指派均不代表尚未审核。 */
export async function unreviewed(
  reader: Reader,
  key: string,
  uid: string,
  sha?: string,
) {
  if (!/^\d+:\d+$/.test(key) || !sha) return false;
  const base = "/projects/" + key.replace(":", "/merge_requests/");
  const latest = z
    .object({
      sha: z.string(),
      state: z.string(),
      draft: z.boolean().optional(),
    })
    .parse((await reader.detail(base)).data);
  if (latest.state !== "opened" || latest.sha !== sha || latest.draft)
    return false;
  const data = z
    .array(
      z.object({
        user: z.object({ id: z.union([z.string(), z.number()]) }),
        state: z.string(),
      }),
    )
    .parse((await reader.detail(base + "/reviewers")).data);
  return data.some(
    (x) => String(x.user.id) === uid && x.state === "unreviewed",
  );
}
/** 正式运行和模拟共用相同范围判断，仅模拟不解密、不发出任何请求。 */
export function matchesRule(db: Store, r: RuleInput, e: RuleEvent) {
  if (
    r.kind !== e.kind ||
    (r.task && e.task !== r.task) ||
    (r.job && e.job !== r.job)
  )
    return false;
  if (
    r.kind === "审核超时" &&
    (!e.since || e.time - e.since < r.hours * 3600000)
  )
    return false;
  if (!r.space) return true;
  const space = db.record<SpaceRecord>("workspace", r.space);
  if (!space) return false;
  if (e.where.kind === "构建") {
    const run = db.build(e.where.id);
    return !!run && belongs(space, run);
  }
  if (e.where.kind === "原单") return space.members.includes(e.where.id);
  return e.space === space.id;
}
/** 给定可见快照提取审核、指派与验收变化，首次成功仅记录基准。 */
export function observed(
  db: Store,
  t: Task,
  c: Connection,
  run: Run,
  previous: Entry[] | undefined,
  rows: Entry[],
  rules: RuleInput[],
  covered?: Set<string>,
  changes?: Change[],
) {
  // 只有真实的审核、指派事件复用本次变化编号。超时复核独立留痕。
  const origins = new Map(changes?.map((x) => [x.key, x.id]));
  const result: RuleEvent[] = [],
    old = new Map(previous?.map((x) => [x.key, x])),
    time = run.end!;
  const merged =
    run.delivery === "待投递" ||
    run.delivery === "待汇总" ||
    run.delivery === "已合并";
  for (const row of rows) {
    const prev = old.get(row.key),
      identity = JSON.stringify([c.s, c.host, c.uid, row.key]);
    const base = {
      id: origins.get(row.key) ?? randomUUID(),
      run: run.id,
      time,
      project: redact(row.repo),
      code: row.code,
      status: row.status,
      task: t.id,
      range: t.range,
      authId: c.authId,
      version: row.sha,
      who: redact(row.who),
      where: { kind: "原单" as const, id: identity, version: row.sha },
    };
    if (!row.s && row.reviewRequested && !row.draft) {
      if (previous && (!prev || prev.reviewRequested === false || prev.draft))
        result.push({
          ...base,
          kind: "新增审核",
          merged: covered?.has(row.key) ?? merged,
          status: "指定我审核",
          tag: JSON.stringify([identity, "review", row.sha, row.updated]),
        });
      if (
        row.reviewSince &&
        rules.some(
          (x) =>
            x.kind === "审核超时" &&
            time - row.reviewSince! >= x.hours * 3600000,
        )
      )
        result.push({
          ...base,
          id: randomUUID(),
          kind: "审核超时",
          since: row.reviewSince,
          status: "待核实审核状态",
          tag: JSON.stringify([identity, "timeout", row.reviewSince]),
        });
    }
    if (
      previous &&
      row.s &&
      row.status === "激活" &&
      row.priority === "P1" &&
      row.assigned &&
      (!prev ||
        prev.assigned === false ||
        prev.priority !== "P1" ||
        prev.status !== "激活")
    )
      result.push({
        ...base,
        kind: "P1 指派",
        merged: covered?.has(row.key) ?? merged,
        status: "P1 · 截止 " + (row.deadline || "未知"),
        tag: JSON.stringify([identity, "p1", row.activations, row.updated]),
      });
  }
  if (t.s === 1)
    for (const space of db
      .records<SpaceRecord>("workspace")
      .filter((x) => x.authId === c.authId && x.number === t.target)) {
      const skip = acceptance(t, c, space, previous, rows);
      const selected = rows.filter(
        (x) => x.story === space.number && x.productId === space.product,
      );
      const active = selected.some((x) => x.status === "激活");
      if (
        active ||
        !skip ||
        rules.some(
          (r) =>
            r.kind === "验收提醒" && r.space === space.id && r.task === t.id,
        )
      ) {
        const pending = selected
          .filter((x) => x.status === "已解决")
          .map((x) => x.code);
        result.push({
          id: randomUUID(),
          time,
          kind: "验收提醒",
          space: space.id,
          tag: JSON.stringify([space.id, run.id]),
          run:run.id,
          task: t.id,
          range: t.range,
          authId: c.authId,
          project: redact(space.name),
          code: space.number,
          status: active
            ? "重新激活"
            : "缺陷已处理，可核对验收条件 · 待验证 " +
              (pending.join("、") || "无"),
          where: { kind: "需求", id: space.id },
          skip,
        });
      }
    }
  return result;
}
/** 构建失败必须由同一编号的跟踪状态转入，经临时失败或状态不明不生成事件。 */
export function failedBuild(
  before: BuildRun,
  x: BuildRun,
  now: number,
  merged: boolean,
): RuleEvent | undefined {
  if (
    before.id !== x.id ||
    !["排队中", "构建中"].includes(before.status) ||
    x.status !== "失败" ||
    !x.number ||
    !x.job.length
  )
    return;
  return {
    id: randomUUID(),
    kind: "构建失败",
    time: now,
    tag: "fail:" + x.id,
    project: redact(x.job.join("/")),
    job: mappingKey(x),
    code: "#" + x.number,
    status: x.status,
    where: { kind: "构建", id: x.id },
    authId: x.authId,
    merged,
  };
}
/** 研发外发采用固定白名单，不附带作者、原始响应、完整 URL、日志与密钥。 */
export function relayText(target: RuleRelay, e: RuleEvent) {
  const values = {
    事件: e.kind,
    项目: e.project,
    编号: e.code,
    状态: e.status,
    时间: new Date(e.time).toLocaleString("zh-CN"),
  };
  return (
    "Orbit\n" +
    target.fields
      .map((k) => k + " " + redact(values[k]).slice(0, 160))
      .join("\n")
  );
}
/** 工作日以本机自然日为准，跨午夜免打扰区间适用于本机和已授权转发。 */
export function ruleQuiet(r: RuleInput, now: number) {
  const time = clock(now),
    a = r.quietFrom,
    b = r.quietTo;
  return a < b ? time >= a && time < b : a !== b && (time >= a || time < b);
}
/** 生成日历上的一次日报事件，只在当日本机时间首次到达后执行。 */
export function dailyEvent(r: RuleInput, now: number): RuleEvent | undefined {
  if (
    r.kind !== "日报草稿" ||
    !r.days.includes(new Date(now).getDay()) ||
    clock(now) < r.at
  )
    return;
  const time = new Date(localDay(now) + "T" + r.at + ":00").getTime();
  return {
    id: randomUUID(),
    kind: r.kind,
    time,
    tag: localDay(now) + ":" + r.id,
    space: r.space,
    project: "日报",
    code: localDay(now),
    status: "待生成本机草稿",
    where: { kind: "草稿", id: r.id },
  };
}
/** 历史缺失时标成未知，仅按已保留样本演算，不补发、不修改水位与已读。 */
export function simulate(
  db: Store,
  r: RuleInput,
  from: number,
  to: number,
): RuleReview[] {
  if (from >= to || to - from > 32 * 86400000)
    return [{ hit: false, why: "请选择不超过 31 天的日期范围", time: from }];
  const seen = new Set<string>(),
    list: RuleReview[] = [];
  const samples = db.recentRecords<RuleEvent>("sample", 10000);
  if (r.kind === "日报草稿") {
    const d = new Date(from);
    d.setHours(23, 59, 59, 999);
    while (d.getTime() < to + 86400000) {
      const e = dailyEvent(r, d.getTime());
      if (e) samples.push(e);
      d.setDate(d.getDate() + 1);
    }
  }
  for (const e of samples) {
    if (
      e.time < from ||
      e.time >= to ||
      !matchesRule(db, r, e) ||
      seen.has(e.tag)
    )
      continue;
    seen.add(e.tag);
    const reason =
      e.skip ||
      (e.kind === "审核超时" && e.status !== "确认未审核"
        ? "无法还原当时审核状态"
        : "");
    const result =
      reason || (ruleQuiet(r, e.time) ? "免打扰后处理 · " : "") + e.status;
    list.push({
      event: e.kind === "日报草稿" ? undefined : e.id,
      hit: !reason,
      time: e.time,
      why: e.project + " " + e.code + " · " + result,
      where: e.kind === "日报草稿" ? undefined : e.where,
    });
  }
  return list.length
    ? list
    : [
        {
          time: from,
          hit: false,
          why: "没有匹配的已保留事件。启用前未采集的历史状态无法推断。",
        },
      ];
}
