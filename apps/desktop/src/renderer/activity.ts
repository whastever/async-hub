import type {
  RecentAction,
  Run,
  Snapshot,
  BuildRun,
} from "../../../../packages/protocol/src";

export type ActivityRow = Pick<
  RecentAction,
  "key" | "target" | "time" | "id" | "title"
> & {
  detail: string;
  outcome:
    | RecentAction["outcome"]
    | Run["result"]
    | BuildRun["status"]
    | "投递失败"
    | "已读"
    | "未读";
};

/** 仅从当前快照解析名称。服务移除后不再展示旧账号或连接信息。 */
export function serviceFor(state: Snapshot, id?: string) {
  const bot = state.telegramBots.find((b) => b.id === id);
  if (bot)
    return {
      id: bot.id,
      name: bot.name || (bot.username ? "@" + bot.username : "Telegram Bot"),
    };
  const connection = state.conns.find((c) => c.id === id);
  const key = connection?.authId || id;
  return (
    state.dwsAuths.find((a) => a.id === key) ??
    state.auths.find((a) => a.id === key) ??
    connection
  );
}

const fallback = {
  flow: "编排运行",
  plan: "编排计划",
  agent: "智能体管理",
  recipe: "子流程库",
  skill: "技能管理",
  build: "构建管理",
  service: "服务管理",
  task: "任务管理",
  tasks: "任务管理",
  settings: "设置",
  log: "执行记录",
  messages: "钉钉消息",
  pending: "待处理",
  change: "最新动态",
};

/** 汇总近期操作、任务执行与本次会话的消息。未读状态直接跟随收件箱，不复制正文。 */
export function activities(state: Snapshot, compact: boolean) {
  const rows: ActivityRow[] = [];
  const verified = new Set<string>();
  const tasks = new Map(state.tasks.map((t) => [t.id, t.name]));
  for (const action of state.recent ?? []) {
    const { id, target, title, outcome } = action;
    const name =
      target === "service"
        ? serviceFor(state, id)?.name
        : id && (target === "task" || target === "pending")
          ? tasks.get(id)
          : undefined;
    if (
      target === "service" &&
      id &&
      (action.op === "testDws" ||
        (outcome === "完成" &&
          [
            "test",
            "testAuth",
            "authenticate",
            "addService",
            "bindDws",
          ].includes(action.op)))
    ) {
      const service = serviceFor(state, id);
      if (service) verified.add(service.id);
    }
    rows.push({
      ...action,
      title: name || title,
      detail: name ? title : fallback[target],
      outcome,
    });
  }
  // 复用已有的最近一次认证检查时间，不把数据库中的旧检查与本次操作重复计数。
  for (const a of [...state.auths, ...state.dwsAuths]) {
    if (!a.tested || verified.has(a.id)) continue;
    rows.push({
      key: "tested:" + a.id,
      target: "service",
      id: a.id,
      title: a.name,
      time: a.tested,
      detail: "profile" in a ? "钉钉登录检查" : "验证服务认证",
      outcome: "profile" in a && a.renewalFailed ? "失败" : "完成",
    });
  }
  // 只在工作台合并同日同任务的例行无变化检查，失败、变化和主动执行逐条保留。
  const routine = new Map<string, { row: ActivityRow; count: number }>();
  for (const r of state.logs) {
    const simple =
      compact &&
      r.way === "定时" &&
      r.result === "成功" &&
      !r.n &&
      r.delivery !== "投递失败";
    const key = simple ? r.task + ":" + new Date(r.time).toDateString() : "";
    const group = simple && routine.get(key);
    if (group) {
      group.row.detail = "定时检查 · " + ++group.count + " 次无变化";
      continue;
    }
    const row: ActivityRow = {
      key: "run:" + r.id,
      target: "log",
      id: r.id,
      time: r.end ?? r.time,
      title: r.name,
      detail:
        (r.way === "补查" ? "补查" : r.way + "检查") +
        (r.result === "成功"
          ? r.n
            ? " · " + r.n + " 条变化"
            : " · 无变化"
          : ""),
      outcome: r.delivery === "投递失败" ? "投递失败" : r.result,
    };
    if (simple) routine.set(key, { row, count: 1 });
    rows.push(row);
  }
  for (const b of state.builds)
    rows.push({
      key: "ci:" + b.id,
      target: "build",
      id: b.id,
      title: b.job.join(" / "),
      time: b.time,
      detail: b.number ? "Jenkins #" + b.number : "Jenkins 构建",
      outcome: b.status,
    });
  for (const m of state.dwsMessages) {
    rows.push({
      key: "message:" + m.id,
      target: "messages",
      id: m.id,
      time: m.time,
      title: "收到钉钉" + (m.kind === "direct" ? "私聊" : " @我消息"),
      detail: "钉钉消息",
      outcome: m.read ? "已读" : "未读",
    });
  }
  rows.sort((a, b) => b.time - a.time);
  return rows;
}
