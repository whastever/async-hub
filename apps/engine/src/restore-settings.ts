import { randomUUID } from "node:crypto";
import {
  type PendingBuild,
  type Rule,
  type Workspace,
  type TaskSeed,
  type BriefDraft,
} from "../../../packages/protocol/src";
import { RestoreBatch, unique, digest } from "./restore-batch";
import type { Portable } from "./portable-data";
import type { Store } from "./store";

type Data = Portable["data"];

/** 本机已有连接也不能用于恢复的任务。仅映射本批次成功新增的连接和任务。 */
function monitor(db: Store, b: RestoreBatch, data: Data["monitor"]) {
  const tasks = new Map<string, string>();
  if (!data) return tasks;
  const links = new Map<string, { id: string; s: number }>(),
    connections = new Set(db.connections().map((x) => x.name)),
    names = new Set(db.tasks().map((x) => x.name));
  unique(data.connections.map((x) => x.id));
  unique(data.tasks.map((x) => x.id));
  for (const c of data.connections) {
    if (connections.has(c.name)) {
      b.add("monitor", c.name, "跳过", "连接同名，不继承本机认证");
      continue;
    }
    const id = randomUUID();
    links.set(c.id, { id, s: c.s });
    connections.add(c.name);
    b.add(
      "monitor",
      c.name,
      "待绑定",
      "在连接管理核实地址并选择新认证",
      (target) => target.putConn({ ...c, id, authId: "" }),
    );
  }
  for (const { id: old, data: t } of data.tasks) {
    const c = links.get(t.conn);
    if (names.has(t.name)) {
      b.add("monitor", t.name, "跳过", "已有同名任务");
      continue;
    }
    if (t.conn && (!c || c.s !== t.s)) {
      b.add("monitor", t.name, "跳过", "缺少本次恢复的同类连接");
      continue;
    }
    const id = randomUUID();
    tasks.set(old, id);
    names.add(t.name);
    b.add("monitor", t.name, "待绑定", "停用，重新试查后建立新基准", (target) =>
      target.putTask({
        ...t,
        id,
        conn: c?.id ?? "",
        arch: false,
        on: false,
        range: 1,
        version: 1,
        due: null,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    );
  }
  return tasks;
}

/** 只恢复可编辑的需求及安全资料链接。历史身份、仓库和对话的关联在预览列明并解除。 */
function work(
  db: Store,
  b: RestoreBatch,
  rows: NonNullable<Data["work"]>,
  now: number,
) {
  const spaces = new Map<string, string>(),
    local = db.records<Workspace>("workspace");
  const names = new Set(local.map((x) => x.name)),
    pairs = new Set(
      local
        .filter((x) => !x.authId)
        .map((x) => JSON.stringify([x.product, x.number])),
    );
  unique(rows.map((x) => x.data.id));
  for (const { data: x, roots, counts } of rows) {
    const pair = JSON.stringify([x.product, x.number]);
    if (names.has(x.name) || pairs.has(pair)) {
      b.add("work", x.name, "跳过", "需求同名或产品和编号重复");
      continue;
    }
    unique(x.links.map((l) => l.id));
    const id = randomUUID();
    spaces.set(x.id, id);
    names.add(x.name);
    pairs.add(pair);
    const [members, presets, runs, threads] = counts;
    b.add(
      "work",
      x.name,
      "待绑定",
      "重新关联禅道、" +
        members +
        " 个事项、" +
        presets +
        " 个预设、" +
        runs +
        " 次构建和 " +
        threads +
        " 个会话" +
        (roots.length ? "。重选仓库 " + roots.join("、") : ""),
      (target) =>
        target.putRecord("workspace", id, {
          ...x,
          id,
          roots: [],
          members: [],
          presets: [],
          runs: [],
          threads: [],
          updated: now,
        }),
    );
  }
  return spaces;
}

/** 不把缺少参数的配置直接当作有效预设。选定账号后只建立本地草稿。 */
function builds(db: Store, b: RestoreBatch, rows: NonNullable<Data["build"]>) {
  const pending = db.records<PendingBuild>("pendingBuild");
  const names = new Set(
    [...db.buildPresets(), ...pending.flatMap((x) => x.presets)].map((p) =>
      JSON.stringify([p.group, p.name]),
    ),
  );
  const ids = new Set(pending.map((x) => x.id));
  for (const x of rows) {
    const id = digest(x),
      label = x.source + " · " + x.job.join("/");
    if (ids.has(id)) {
      b.add("build", label, "跳过", "已在待绑定列表");
      continue;
    }
    ids.add(id);
    const presets = x.presets.filter((p) => {
      const key = JSON.stringify([p.group, p.name]);
      if (names.has(key)) {
        b.add("build", p.group + " / " + p.name, "跳过", "分组内已有同名预设");
        return false;
      }
      names.add(key);
      return true;
    });
    if (presets.length || x.favorite)
      b.add(
        "build",
        label,
        "待绑定",
        [
          x.favorite ? "收藏" : "",
          ...presets.map((p) => p.group + "/" + p.name),
          "重新选择 Jenkins 并补参数",
        ]
          .filter(Boolean)
          .join(" · "),
        (target) => target.putRecord("pendingBuild", id, { ...x, id, presets }),
        presets.length + Number(x.favorite),
      );
  }
}

/** 保留规则的任务和需求限定。未绑定的 Job 使用无法匹配真实账号的占位，禁止自动退回全部。 */
function rules(
  db: Store,
  b: RestoreBatch,
  rows: NonNullable<Data["automation"]>,
  tasks: Map<string, string>,
  spaces: Map<string, string>,
  now: number,
) {
  const names = new Set(db.records<Rule>("rule").map((x) => x.name));
  unique(rows.map((x) => x.data.id));
  for (const { data: r, job } of rows) {
    const task = r.task && tasks.get(r.task),
      space = r.space && spaces.get(r.space);
    const issue = names.has(r.name)
      ? "已有同名规则"
      : r.task && !task
        ? "缺少关联的监控任务"
        : r.space && !space
          ? "缺少关联的需求"
          : "";
    if (issue) {
      b.add("automation", r.name, "跳过", issue);
      continue;
    }
    const id = randomUUID();
    names.add(r.name);
    b.add(
      "automation",
      r.name,
      "待绑定",
      "停用，重审来源和动作" + (job ? "。重选 " + job.join("/") : ""),
      (target) =>
        target.putRecord("rule", id, {
          ...r,
          id,
          task,
          space,
          job: job ? JSON.stringify(["", "", job]) : undefined,
          enabled: false,
          since: now,
          revision: randomUUID(),
          logs: false,
        }),
    );
  }
}

/** 草稿与简报仅恢复文字和时间范围，不为旧消息重新建立来源或授权。 */
function drafts(db: Store, b: RestoreBatch, data: Data["drafts"]) {
  const seeds = new Map<string, string>();
  if (!data) return seeds;
  const goals = new Set(db.records<TaskSeed>("seed").map((x) => x.goal)),
    titles = new Set(db.records<BriefDraft>("brief").map((x) => x.title));
  unique(data.seeds.map((x) => x.id));
  unique(data.briefs.map((x) => x.id));
  for (const x of data.seeds) {
    if (goals.has(x.goal)) {
      b.add("drafts", x.goal.slice(0, 120), "跳过", "本机已有同目标草稿");
      continue;
    }
    const id = randomUUID();
    seeds.set(x.id, id);
    goals.add(x.goal);
    b.add(
      "drafts",
      x.goal.slice(0, 120),
      "新增",
      "任务草稿，不恢复对话绑定",
      (target) => target.putRecord("seed", id, { ...x, id }),
    );
  }
  for (const x of data.briefs) {
    if (titles.has(x.title)) {
      b.add("drafts", x.title, "跳过", "本机已有同名简报");
      continue;
    }
    const id = randomUUID();
    titles.add(x.title);
    b.add("drafts", x.title, "新增", "保留正文，重新选择来源", (target) =>
      target.putRecord("brief", id, { ...x, id }),
    );
  }
  return seeds;
}

/** 先决议可迁移的本机对象，返回可供计划引用的新编号。通知全局开关保持当前电脑的选择。 */
export function restoreSettings(
  db: Store,
  b: RestoreBatch,
  data: Data,
  now: number,
) {
  const tasks = monitor(db, b, data.monitor),
    spaces = work(db, b, data.work ?? [], now);
  builds(db, b, data.build ?? []);
  rules(db, b, data.automation ?? [], tasks, spaces, now);
  return { spaces, seeds: drafts(db, b, data.drafts) };
}
