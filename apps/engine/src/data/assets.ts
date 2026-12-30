import { basename, dirname, join } from "node:path";
import { readdirSync, lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  assetNames,
  builtinSkills,
  builtinAgents,
  builtins,
  skillKey,
  redact,
  type Category,
  type AgentConfig,
  type AssetList,
  type AssetRef,
  type FlowSkill,
  type SavedPlan,
  type Recipe,
  type SkillRef,
} from "@orbit/protocol";
import type { Store } from "../store";

/** 按确切版本保留引用方向。快照能解释旧结论，但不能替代新执行所需的本地配置。 */
export function references(db: Store) {
  const skills = [...builtinSkills, ...db.records<FlowSkill>("skill")],
    roles = [...builtinAgents, ...db.records<AgentConfig>("agent")],
    recipes = [...builtins, ...db.records<Recipe>("recipe")],
    disabled = new Set(
      db.records<{ id: string }>("disabledSkill").map((x) => x.id),
    );
  const refs = new Map<string, AssetRef>();
  /** 以来源和目标联合去重，同一计划反复引用同一版本只占一条。 */
  function link(
    from: string,
    kind: AssetRef["kind"],
    to: string,
    status: AssetRef["status"],
  ) {
    const item = { from: redact(from), kind, to: redact(to), status };
    refs.set(JSON.stringify(item), item);
  }
  /** 只解析声明的版本，不用最新版本补齐缺失依赖。 */
  function check(
    from: string,
    kind: "技能" | "子流程",
    ref: SkillRef,
    book?: FlowSkill[],
  ) {
    const list = kind === "技能" ? skills : recipes;
    const current = list.find(
      (x) => x.id === ref.id && x.version === ref.version,
    );
    const old = list.some((x) => x.id === ref.id && x.version > ref.version);
    const historic = book?.find((x) => skillKey(x) === skillKey(ref));
    link(
      from,
      kind,
      skillKey(ref) +
        " " +
        (current
          ? "name" in current
            ? current.name
            : current.title
          : (historic?.name ?? "")),
      !current
        ? historic
          ? "仅快照"
          : "缺失"
        : kind === "技能" && disabled.has(ref.id)
          ? "已停用"
          : old
            ? "旧版"
            : "可用",
    );
  }
  for (const s of skills)
    for (const x of s.needs)
      check("技能 " + skillKey(s) + " " + s.name, "技能", x);
  for (const a of [...db.records<AgentConfig>("agentHistory"), ...roles]) {
    for (const x of a.skills ?? [])
      check(
        "智能体 " + a.name + " " + a.id + " v" + (a.revision ?? 1),
        "技能",
        x,
      );
  }
  for (const r of recipes) {
    const origin = "子流程 " + skillKey(r) + " " + r.title;
    for (const child of r.includes) check(origin, "子流程", child);
    for (const step of r.steps)
      for (const s of step.skills ?? []) check(origin, "技能", s);
  }
  for (const p of db.records<SavedPlan>("plan")) {
    const origin =
      "计划 " + p.name + " v" + p.version + " · " + p.id.slice(0, 8);
    if (p.space)
      link(
        origin,
        "需求",
        p.space,
        db.record("workspace", p.space) ? "可用" : "缺失",
      );
    if (p.seed)
      link(origin, "草稿", p.seed, db.record("seed", p.seed) ? "可用" : "缺失");
    for (const s of p.skillBook ?? []) check(origin, "技能", s, p.skillBook);
    for (const f of p.fragments ?? []) check(origin, "子流程", f.source);
    for (const sub of p.subjects)
      if (sub.recipe) check(origin, "子流程", sub.recipe);
    for (const n of p.nodes) {
      const a = p.agents.find((a) => a.id === n.agent);
      const live = roles.findLast((x) => x.id === n.agent);
      const version = a?.revision ?? 1;
      link(
        origin,
        "智能体",
        n.agent + " v" + version + " " + (a?.name ?? ""),
        !live
          ? a
            ? "仅快照"
            : "缺失"
          : (live.revision ?? 1) === version
            ? "可用"
            : "旧版",
      );
      for (const s of n.skills ?? []) check(origin, "技能", s, p.skillBook);
      if (n.recipe) check(origin, "子流程", n.recipe);
    }
  }
  const rank = { 缺失: 0, 仅快照: 1, 已停用: 2, 旧版: 3, 可用: 4 };
  return [...refs.values()].sort(
    (a, b) => rank[a.status] - rank[b.status] || a.from.localeCompare(b.from),
  );
}

/** 只为显式打开的数据页聚合体积与数量，不把对话、路径、密文或原始材料交给页面。 */
export class AssetCatalog {
  /** 路径只在引擎内用于核对本机保护文件。 */
  constructor(
    private sql: DatabaseSync,
    private path: string,
  ) {}
  /** 主库和 SQLite 辅助文件按实际逻辑字节统计，同机保护副本独立列示。 */
  disk(linked?: (root: string, key: string, bytes: number) => void) {
    let bytes: number | undefined;
    try {
      const main = lstatSync(this.path);
      if (!main.isFile()) throw new Error();
      bytes = main.size;
      if (main.nlink > 1) linked?.(this.path, main.dev + ":" + main.ino, main.size);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const part = lstatSync(this.path + suffix, { throwIfNoEntry: false });
        if (!part) continue;
        if (!part.isFile()) throw new Error();
        bytes += part.size;
        if (part.nlink > 1) linked?.(this.path, part.dev + ":" + part.ino, part.size);
      }
    } catch {
      bytes = undefined;
    }
    return { database: { path: this.path, bytes }, protection: this.migration(linked) };
  }
  /** 同机迁移副本仅接受当前数据库旁具有数值时间戳的普通文件。 */
  private migration(linked?: (root: string, key: string, bytes: number) => void): AssetList["migration"] {
    const info: AssetList["migration"] = { count: 0, bytes: 0 };
    if (this.path === ":memory:") return info;
    const dir = dirname(this.path),
      p = basename(this.path) + ".backup-";
    try {
      for (const file of readdirSync(dir)) {
        if (!file.startsWith(p) || !/^\d{10,15}$/.test(file.slice(p.length)))
          continue;
        const s = lstatSync(join(dir, file));
        if (!s.isFile()) continue;
        if (s.nlink > 1) linked?.(this.path, s.dev + ":" + s.ino, s.size);
        info.count++;
        info.bytes += s.size;
        info.time = Math.max(info.time ?? 0, Number(file.slice(p.length)));
      }
    } catch {
      info.unknown = true;
    }
    return info;
  }
  /** 表和过滤条件完全来自模块内的固定清单，容量为记录的 UTF-8 字节数，排除索引与空闲页。 */
  read(db: Store): AssetList {
    const rows: AssetList["rows"] = [];
    /** 同一类别合计指定表的本地记录数。 */
    const add = (
      name: string,
      category: Category | undefined,
      note: string,
      tables: string[],
      light = false,
    ) => {
      let count = 0,
        bytes = 0;
      for (const table of tables) {
        const row = this.sql
          .prepare(
            "SELECT count(*) n,coalesce(sum(length(cast(data AS BLOB))),0) b FROM " +
              table,
          )
          .get()!;
        count += Number(row.n);
        bytes += Number(row.b);
      }
      rows.push({ name, category, count, bytes, note, light });
    };
    /** 只在明确允许的业务种类内计量，避免把临时调度记录混入用户资产。 */
    const record = (category: Category, note: string, ...kinds: string[]) =>
      add(assetNames[category], category, note, [
        "orbit_records WHERE kind IN (" +
          kinds.map((x) => "'" + x + "'").join(",") +
          ")",
      ]);
    add("连接地址", "monitor", "不含认证和测试状态", ["connections"], true);
    add(
      "未归档监控",
      "monitor",
      "仅任务配置，另含通知总开关",
      ["tasks WHERE coalesce(json_extract(data,'$.arch'),0)=0"],
      true,
    );
    add("已归档监控", undefined, "留在本机", [
      "tasks WHERE json_extract(data,'$.arch')=1",
    ]);
    record(
      "work",
      "需求与本地仓库。迁移后需核对目录与账号",
      "workspace",
      "repo",
    );
    add("远端交付文件",undefined,"来源、版本与核对状态，仅本机保留，不含正文和登录信息",[
      "(SELECT f.value AS data FROM orbit_records r,json_each(r.data,'$.files') f WHERE r.kind='remoteFile')"
    ]);
    add(assetNames.build, "build", "收藏与预设。换机不带参数值", [
      "ci_presets",
      "ci_favorites",
      "orbit_records WHERE kind='pendingBuild'",
    ]);
    record("automation", "须重新确认数据源和动作", "rule");
    record(
      "people",
      "含本机角色与历史修订，不重复统计内置默认值",
      "agent",
      "agentHistory",
    );
    record("skills", "包含旧版本，内置说明随应用提供", "skill");
    record("recipes", "包含自定义子流程各版本", "recipe");
    record("plans", "包括保存的旧版及使用时的角色、技能快照", "plan");
    record("drafts", "任务、日报等草稿与本机跟进", "seed", "brief", "follow");
    add("检查历史与变化", "history", "不含当前监控基准", ["runs", "changes"]);
    add("构建历史", "history", "不含提交参数密文", ["ci_runs"]);
    add("编排运行与证据", "history", "含报告与历史证据，换机时证据单独选择", [
      "orbit_records WHERE kind='flow'",
    ]);
    add("本机提醒与处理记录", undefined, "供本机诊断与统计", [
      "orbit_records WHERE kind IN ('activity','noticeTrail','ruleLog','reminder')",
    ]);
    add(assetNames.chat, "chat", "项目、会话与轮次，附件和目录绑定另计", [
      "chat_projects",
      "chat_threads",
      "chat_turns",
    ]);
    const files = this.sql
      .prepare(
        "SELECT count(*) n,coalesce(sum(length(cast(f.value AS BLOB))),0) b FROM chat_turns t,json_each(t.data,'$.input.files') f",
      )
      .get()!;
    // 绑定随项目存储，容量单列并从对话中扣除。统计不访问用户的源目录。
    const folders = this.sql
      .prepare(
        "SELECT count(*) n,coalesce(sum(length(cast(f.value AS BLOB))),0) b FROM chat_projects p,json_each(p.data,'$.folders') f",
      )
      .get()!;
    const instructions = this.sql.prepare(
      "SELECT count(*) n,coalesce(sum(length(cast(json_extract(data,'$.instructions') AS BLOB))),0) b FROM chat_projects WHERE json_extract(data,'$.instructions') IS NOT NULL",
    ).get()!;
    const chat = rows.at(-1)!;
    chat.bytes = Math.max(0, chat.bytes - Number(files.b) - Number(folders.b) - Number(instructions.b));
    rows.push({
      name:"项目指令",note:"本机手写指令与修订，不随换机包迁移",
      light:false,count:Number(instructions.n),bytes:Number(instructions.b),
    });
    add("本机偏好与外部指令", undefined, "只计个人与项目模板、手动导入的指令，不随换机包迁移", [
      "orbit_records WHERE kind IN ('instructionSnippet','template:git','template:review','template:personal')",
    ]);
    add("知识与记忆记录", undefined, "只计本机记录，不含知识目录内的磁盘文件", ["orbit_records WHERE kind IN ('kbSource','kbMemory','kbBlocked','kbVectorSpec','kbVector')"]);
    rows.push({
      name: "项目源文件夹绑定",
      note: "仅本机路径与绑定信息，换机需重选。磁盘原件不计入容量",
      light: false,
      count: Number(folders.n),
      bytes: Number(folders.b),
    });
    rows.push({
      name: assetNames.files,
      category: "files",
      note: "含手选的项目文件副本，按存储文本与编码后的文件估算",
      light: false,
      count: Number(files.n),
      bytes: Number(files.b),
    });
    for (const category of [
      "history",
      "chat",
      "files",
      "evidence",
      "drafts",
    ] as const) {
      const start = rows.length;
      add(
        "只读归档 · " + assetNames[category],
        category,
        "再次换机时按原类别选入",
        [
          "orbit_records WHERE kind='archive' AND json_extract(data,'$.category')='" +
            category +
            "'",
        ],
      );
      if (!rows[start].count) rows.pop();
    }
    return {
      rows,
      refs: references(db),
      migration: this.migration(),
      portable: db.record("backupMeta", "last"),
    };
  }
}
