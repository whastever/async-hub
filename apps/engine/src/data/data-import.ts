import { randomUUID } from "node:crypto";
import { importFiles, importLimit as limit, importRoot, readImport, sameRoot, scanProfiles, type Source } from "../settings/import-source";
import { basename, join } from "node:path";
import {
  importKinds,
  normalizedName,
  Problem,
  redact,
  snippet,
  type ChatChoice,
  type ChatRequest,
  type ImportState,
  type ImportedDefinition,
  type Prefs,
  type LocalSnippet,
} from "@orbit/protocol";
import { importIssue, sensitiveImport } from "@orbit/protocol/settings/import-drafts";
import { mapSettings, missingSettings } from "../settings/import-settings";
import { fingerprint } from "../agent/agent-access";
import type { Store } from "../store";
import type { Knowledge } from "../skills/knowledge";


type Command = Extract<ChatRequest, { op: "dataImport" }>["action"];
type FileData = Extract<Command, { kind: "file" }>;
type Sync = NonNullable<ImportState["sync"]> & {
  identity: string;
  nonce: string;
};
type Row = Record<string, unknown>;
const unsupported = "内容不兼容或超出限制，请改用 UTF-8 导出文件";
/** 只处理可转换为本地文本的字段，外部对象及权限声明永不透传。 */
function row(v: unknown): Row {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {};
}
/** 先剔除认证片段和双向控制符，超长内容显式报错，禁止截断成另一条可执行命令。 */
function clean(v: unknown, max = 16000) {
  if (typeof v !== "string") return "";
  if (v.length > max) throw new Problem(unsupported);
  return redact(v)
    .replace(
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,
      "",
    )
    .trim();
}
/** 兼容常见时间格式，拒绝无效时间戳。 */
function timestamp(t: unknown, now: number) {
  const n =
    typeof t === "string" && !Number.isFinite(+t) ? Date.parse(t) : Number(t);
  if (!Number.isFinite(n) || n <= 0) return now;
  const time = n < 1e11 ? n * 1000 : n;
  return time < 8640000000000000 ? Math.trunc(time) : now;
}
/** 只接受简单标量 TOML；未知类型和嵌套表不得作为信任、环境或凭据生效。 */
function parse(item: FileData): unknown {
  const content = item.text.trim();
  if (!content || Buffer.byteLength(content) > limit)
    throw new Problem(unsupported);
  if (/\.md$/i.test(item.name)) {
    // 角色和命令说明常有工具、模型或执行权限声明。只转入正文和简单名称。
    if (["命令", "智能体", "技能"].includes(item.category) && /^---\r?\n/.test(content)) {
      const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
      if (!header) throw new Problem(unsupported);
      const name = /^name:[ \t]*["']?([\p{L}\p{N} _.-]{1,128})["']?[ \t]*\r?$/mu.exec(header[1])?.[1];
      return { name, text: content.slice(header[0].length) };
    }
    return { text: content };
  }
  if (/\.toml$/i.test(item.name)) {
    const top: Row = Object.create(null);
    let group = top;
    for (const line of content.split(/\r?\n/)) {
      const section = /^\s*\[mcp_servers\.([a-z0-9_-]+)\]\s*$/i.exec(line);
      if (section)
        group = row((top.mcpServers ??= {}))[section[1]] = Object.create(null);
      else if (/^\s*\[/.test(line)) {
        const ui = /^\s*\[(ui|appearance|display)\]\s*$/i.exec(line);
        group = Object.create(null);
        if (item.category === "设置")
          top[ui?.[1] ?? "unsupported-" + Object.keys(top).length] = group;
      }
      const m =
        /^\s*([a-z0-9_-]+)\s*=\s*("[^"]+"|'[^']+'|\d+|true|false)\s*(?:#.*)?$/i.exec(line);
      if (m) group[m[1]] = /^(true|false)$/i.test(m[2])
        ? m[2].toLowerCase() === "true"
        : m[2].replace(/^["']|["']$/g, "");
    }
    return top;
  }
  if (/\.jsonl$/i.test(item.name))
    return content
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return JSON.parse(content);
}
/** 兼容 Codex history/rollout、通用 messages 与 ChatGPT 导出，跳过工具、系统和隐藏消息。 */
function histories(raw: unknown, now: number) {
  const all = Array.isArray(raw) ? raw : (row(raw).conversations ?? [raw]);
  if (!Array.isArray(all) || all.length > 5000) throw new Problem(unsupported);
  type Pair = { text: string; reply: string; time: number };
  const groups = new Map<
    string,
    {
      title: string;
      time: number;
      project?: string;
      parent?: string;
      agent?: string;
      task?: string;
      turns: Pair[];
    }
  >();
  for (const [i, v] of all.entries()) {
    const obj = row(v),
      own = !!(obj.messages || obj.mapping || obj.turns);
    const key =
      clean(
        obj.session_id ?? obj.conversation_id ?? (own ? obj.id : undefined),
        256,
      ) || (own ? "entry-" + i : "single");
    const time = timestamp(
      obj.create_time ?? obj.time ?? obj.ts ?? obj.timestamp,
      now,
    );
    const info = groups.get(key) ?? {
      title: clean(obj.title, 256),
      time,
      project: clean(obj.project, 128) || undefined,
      parent: clean(obj.parent_agent_id, 128) || undefined,
      agent: clean(obj.agent_id ?? obj.session_id ?? obj.conversation_id ?? (own ? obj.id : undefined), 256) || undefined,
      task: clean(obj.scheduled_task_id, 128) || undefined,
      turns: [] as Pair[],
    };
    groups.set(key, info);
    let messages = obj.messages ?? obj.turns ?? [obj];
    if (obj.mapping) {
      const map = row(obj.mapping),
        branch = [],
        seen = new Set<string>();
      let id = clean(obj.current_node, 256);
      while (id && Object.hasOwn(map, id) && !seen.has(id)) {
        seen.add(id);
        const node = row(map[id]);
        branch.push(node.message);
        id = clean(node.parent, 256);
      }
      messages = branch.reverse();
    }
    if (!Array.isArray(messages) || messages.length > 5000)
      throw new Problem(unsupported);
    for (const m of messages) {
      const envelope = row(m);
      if (
        envelope.type &&
        envelope.type !== "response_item" &&
        envelope.type !== "message"
      )
        continue;
      const value =
        envelope.type === "response_item" ? row(envelope.payload) : envelope;
      if (
        (value.type && value.type !== "message") ||
        row(value.metadata).is_visually_hidden_from_conversation
      )
        continue;
      const role = value.role ?? row(value.author).role ?? "user";
      if (!["assistant", "user"].includes(String(role))) continue;
      const content =
        row(value.content).parts ??
        value.content ??
        value.text ??
        value.prompt ??
        row(value.input).text;
      const text = clean(
        Array.isArray(content)
          ? content
              .map((s) => (typeof s === "string" ? s : row(s).text))
              .filter((s) => typeof s === "string")
              .join("\n")
          : content,
        100000,
      );
      if (!text) continue;
      const prev = info.turns.at(-1);
      if (role === "assistant") {
        if (prev) prev.reply += (prev.reply ? "\n" : "") + text;
        continue;
      }
      info.turns.push({
        text,
        reply: clean(value.reply ?? value.response, 100000),
        time: timestamp(
          value.time ?? value.ts ?? value.create_time ?? envelope.timestamp,
          time,
        ),
      });
    }
  }
  for (const [id, g] of groups) if (!g.turns.length) groups.delete(id);
  if (!groups.size || groups.size > 500) throw new Problem(unsupported);
  return groups;
}
/** 仅从公开定义提取可供审阅的字段。命令绝不沿用工具、网络、账号和执行授权。 */
function definitions(item: FileData, raw: unknown) {
  const obj = row(raw),
    category = item.category;
  const list =
    category === "MCP 服务器"
      ? (obj.mcpServers ?? obj.mcp_servers)
      : category === "插件"
        ? obj.plugins
        : category === "智能体"
          ? obj.agents
          : category === "命令"
            ? obj.commands
            : category === "钩子"
              ? obj.hooks
              : undefined;
  const data = list ?? raw;
  const pairs: Array<[string, unknown]> = Array.isArray(data)
    ? data.map((v) => ["", v])
    : list
      ? Object.entries(row(list)).flatMap<[string, unknown]>(([name, entry]) =>
          // installed_plugins 中同一名称可按来源列出多份版本记录。
          category === "插件" && Array.isArray(entry)
            ? entry.map((v): [string, unknown] => [name, v])
            : [[name, entry]],
        )
      : [["", raw]];
  if (!pairs.length || pairs.length > 100) throw new Problem(unsupported);
  return pairs.map(([label, v]) => {
    const def = row(v),
      name = clean(
        (category === "钩子" ? def.event : undefined) ??
          def.name ?? def.id ?? (label || item.name),
        128,
      );
    const value = clean(
      def.instructions ??
        def.text ??
        def.content ??
        def.prompt ??
        (typeof v === "string" ? v : ""),
    );
    let detail = "",
      note = "";
    if (category === "设置") {
      const { mapped, count, report } = mapSettings(def);
      if (!count) throw new Problem(report);
      detail = JSON.stringify(mapped);
      note = report + "。仅补充本机未设置的显示偏好。";
    } else if (category === "插件") {
      if (!def.name && !label && !def.id) throw new Problem(unsupported);
      detail =
        "版本 · " +
        (clean(def.version, 128) || "未提供") +
        " · " +
        clean(def.description, 500);
      note = "仅建立版本对应，未安装或启用";
    } else if (category === "MCP 服务器") {
      const address = clean(def.url, 1024);
      if (address) {
        const url = new URL(address);
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          throw new Problem(unsupported);
        detail = "HTTP · " + url.origin + url.pathname;
      } else if (def.command) {
        const command = clean(def.command, 200);
        if (!/^[\p{L}\p{N}_.:/\\-]+$/u.test(command))
          throw new Problem(unsupported);
        detail = "STDIO · " + command;
      }
      note = "待重新绑定。环境、请求头、参数、令牌和旧授权均不迁移";
    } else if (category === "钩子") {
      // 保留事件下各处理器与原匹配表达式的对应关系，只显示为文本，不编译、不授信。
      detail = (Array.isArray(v) ? v : [v])
        .flatMap((h) => {
          const group = row(h);
          const handlers = Array.isArray(group.hooks) ? group.hooks : [h];
          return handlers.map((item) => {
            const action = row(item);
            const body = action.type === "mcp_tool"
              ? "MCP 工具 · 未迁移服务、参数或授权"
              : clean(action.command ?? action.prompt ?? action.url, 400);
            const matcher = clean(action.matcher ?? group.matcher, 256);
            return body && matcher ? "匹配 · " + matcher + "\n" + body : body;
          });
        })
        .filter(Boolean)
        .join("\n");
      note = "定义待审。未迁移信任，不能直接执行";
    } else if (category === "智能体") {
      detail = value || clean(def.description);
      note = "外部角色，未生成 Orbit 修订。未绑定模型和工具";
    } else if (category === "命令" || category === "技能") {
      detail = value || clean(def.command);
      note = "技能候选，仅供核对，未安装或执行";
    } else if (category === "记忆") {
      detail = clean(value, 2048);
      note = "确认后进入个人记忆候选，仍需在知识库确认才可引用";
    } else if (category === "指令") {
      detail = snippet.parse({ name: item.name, text: value }).text;
      note = "待加入手动引用列表";
    }
    if (!name || !detail || detail.length > 16000)
      throw new Problem(unsupported);
    // 外部命令和说明中的参数、内嵌地址也可能带口令。保留候选位置供定位，不存储这些片段。
    if (["插件", "MCP 服务器", "智能体", "钩子", "命令", "技能"].includes(category)) {
      if (sensitiveImport(name)) throw new Problem(unsupported);
      if (sensitiveImport(detail)) detail = "[已隐藏疑似敏感定义，请脱敏后重新导入]";
    }
    return { category, name, detail, note };
  });
}

/** 自动同步仅在系统目录授权后运行，目录替换、失权或停用会取消在途结果。 */
export class DataImport {
  private running = false;
  private reports: string[] = [];
  // 临时清单只驻留当前进程，退出页面、重扫或超时后需要重新授权。
  private scanned = new Map<string, Source>();
  private expires = 0;
  /** 复用现有知识库和偏好入口，命令和记忆只导入候选。 */
  constructor(
    private db: Store,
    private knowledge: Knowledge,
    private now: () => number,
    private preferences: (p: Partial<Prefs>) => void,
    private changed: (id: string) => void,
  ) {}
  /** 不向页面提供目录身份或授权令牌。 */
  private state(reports = this.reports): ImportState {
    const s = this.db.record<Sync>("dataImport", "sync");
    return {
      records: this.db.records<ImportedDefinition>("importDefinition"),
      reports,
      sync: s
        ? {
            source: s.source,
            categories: s.categories,
            scope: s.scope,
            nested: s.nested,
            reports: this.reports,
            pending: s.scope === "all" ? importKinds.filter(k=>!s.categories.includes(k)) : [],
            last: s.last,
            issue: s.issue,
          }
        : undefined,
    };
  }
  /** 审核列表只引用本机候选，绝不写入市场、主机配置或钩子信任记录。 */
  private review(action: Extract<Command, { kind: "review" }>) {
    const d = this.db.record<ImportedDefinition>("importDefinition", action.id);
    if (!d || d.category !== action.category)
      throw new Problem("该候选已移除或分类不匹配");
    if (action.status !== "待核对" && !d.review)
      throw new Problem("请在导入页确认后再核对");
    if (action.status === "撤回") delete d.review;
    else {
      const issue = importIssue(d);
      if (issue) throw new Problem(issue);
      d.review = action.status;
    }
    this.db.putRecord("importDefinition", d.id, d);
  }
  /** 兼容项目关联仅来自本次主动选择的本机项目，不能由外部文件指定。 */
  private save(item: FileData, scope: string, sourceKey = scope) {
    const raw = parse(item),
      source = clean(item.source, 250) + " / " + clean(item.name, 180);
    if (
      item.project &&
      !this.db.chatProjects().some((p) => p.id === item.project)
    )
      throw new Problem("项目已移除");
    if (item.category === "聊天") {
      const groups = histories(raw, this.now());
      const created: string[] = [];
      this.db.tx(() => {
        for (const [key, g] of groups) {
          const ref = fingerprint([scope, item.name, key, item.project]);
          const old = this.db.record<{ id: string; n: number; hash: string }>(
            "importReceipt",
            ref,
          );
          /** 只允许在完全相同的历史前缀上追加。 */
          const hash = (n: number) =>
            fingerprint(g.turns.slice(0, n).map((t) => [t.text, t.reply]));
          if (old && (old.n >= g.turns.length || old.hash !== hash(old.n)))
            continue;
          const thread = old
            ? this.db.chatThreads().find((t) => t.id === old.id)
            : undefined;
          if (old) {
            // 本地轮次数相同也可能有过编辑。双向核对历史前缀，避免把新消息接到改写过的聊天。
            if (!thread?.archived || thread.projectId !== item.project)
              continue;
            const local = this.db.chatTurns(old.id);
            if (
              local.length !== old.n ||
              fingerprint(local.map((t) => [t.input.text, t.reply])) !==
                old.hash
            )
              continue;
          }
          const id = old?.id ?? randomUUID();
          // 使用不存在的独立供应商标识。恢复后首次发送仍须显式选择目标并确认历史。
          const choice: ChatChoice = thread?.choice ?? {
            providerId: randomUUID(),
            model: "external-history",
            protocol: "codex",
            host: "codex://local",
            mode: "chat",
            effort: "auto",
          };
          const updated = g.turns.at(-1)!.time;
          this.db.putChatThread({
            ...thread,
            id,
            choice,
            projectId: item.project,
            origin: {
              source,
              scheduled: !!g.task,
              sourceKey,
              taskKey: g.task ? fingerprint([sourceKey, g.task]) : undefined,
              agentKey: g.agent ? fingerprint([sourceKey, g.agent]) : undefined,
              project: g.project,
              agentParent: g.parent
                ? fingerprint([sourceKey, g.parent])
                : undefined,
            },
            archived: true,
            pinned: false,
            archivedAt: thread?.archivedAt ?? this.now(),
            createdAt: thread?.createdAt ?? g.time,
            updated,
            title:
              thread?.title ??
              (g.title || g.turns[0].text).replace(/\s+/g, " ").slice(0, 96),
          });
          for (const turn of g.turns.slice(old?.n ?? 0))
            this.db.putChatTurn(id, {
              id: randomUUID(),
              time: turn.time,
              input: { text: turn.text, files: [] },
              choice,
              providerName: "外部历史",
              status: turn.reply ? "已完成" : "已停止",
              reply: turn.reply,
            });
          this.db.putRecord("importReceipt", ref, {
            id,
            n: g.turns.length,
            hash: hash(g.turns.length),
          });
          created.push(id);
        }
      });
      if (created.length) this.changed(created[0]);
      return (
        "归档聊天新增或追加 " +
        created.length +
        " 条，重复、已更改或已删除跳过 " +
        (groups.size - created.length) +
        " 条"
      );
    }
    const rows = definitions(item, raw);
    const existing = this.db.records<ImportedDefinition>("importDefinition");
    let count = 0;
    this.db.tx(() => {
      for (const r of rows) {
        const key = fingerprint([scope, item.name, r]);
        if (this.db.record("importReceipt", key)) continue;
        if (existing.length + count >= 300)
          throw new Problem("候选超过 300 条，请先核对已导入内容");
        const id = randomUUID();
        this.db.putRecord("importDefinition", id, {
          ...r,
          id,
          source,
          time: this.now(),
        });
        this.db.putRecord("importReceipt", key, { id });
        count++;
      }
    });
    return (
      "新增待核对 " + count + " 条，重复跳过 " + (rows.length - count) + " 条" +
      (item.category === "设置" ? " · " + rows.map(r => r.note).join(" · ") : "")
    );
  }
  /** 可复用内容另经用户确认。配置只补充缺失项，不覆盖本人偏好。 */
  private async accept(id: string) {
    const d = this.db.record<ImportedDefinition>("importDefinition", id);
    if (!d) throw new Problem("该候选已移除");
    if (d.category === "设置") {
      const { patch, applied, skipped } = missingSettings(JSON.parse(d.detail), this.db.settings());
      if (!applied)
        throw new Problem("本机已有相应偏好，未覆盖，跳过 " + skipped + " 项");
      this.preferences(patch);
      this.db.dropRecord("importDefinition", id);
      return "已补充 " + applied + " 项，保留本机偏好 " + skipped + " 项";
    } else if (d.category === "记忆") {
      await this.knowledge.handle({
        op: "memoryPropose",
        data: {
          scope: "user",
          topic: "外部记忆 " + id.slice(0, 8),
          text: d.detail,
          origin: d.source.slice(0, 120),
          kind: "偏好",
          hard: false,
          expires: null,
        },
      });
    } else if (d.category === "指令") {
      const all = this.db.records<LocalSnippet>("instructionSnippet");
      const parsed = snippet.parse({ name: d.name, text: d.detail });
      if (
        all.length >= 64 ||
        all.some((x) => normalizedName(x.name) === normalizedName(d.name))
      )
        throw new Problem("指令已满或重名");
      this.db.putRecord("instructionSnippet", id, { ...parsed, id });
    } else throw new Problem("此类别需要在相应的管理入口重新配置");
    this.db.dropRecord("importDefinition", id);
  }
  /** 只解析当前清单中的目录令牌，拒绝过期、换源及预览后被替换的档案。 */
  private profile(id: string) {
    const source = this.scanned.get(id);
    if (!source || this.now() >= this.expires)
      throw new Problem("档案清单已过期，请重新识别");
    sameRoot(source.root);
    return source;
  }
  /** 扫描只返回类别、名称、尺寸和不可用原因，读取正文需另一次明确确认。 */
  private async discover(selected?: string) {
    if (!selected) throw new Problem("请使用系统选择器确认扫描范围");
    const current = (this.scanned = new Map<string, Source>());
    try {
      const profiles = await scanProfiles(selected, join(this.db.codexRoot(), "../.."));
      if (this.scanned !== current) throw new Problem("本次扫描已取消");
      this.expires = this.now() + 15 * 60 * 1000;
      for (const profile of profiles) current.set(profile.view.id, profile);
      return { ...this.state(), profiles: profiles.map(p => p.view) };
    } catch (e) {
      throw e instanceof Problem ? e : new Problem("目录失权或已变更，请重新选择");
    }
  }
  /** 同一档案的手工和持续同步共享目录身份。子目录同名文件仍各自去重。 */
  private receiveFile(source: string, root: string, entry: Source["files"][number], text: string) {
    return this.save({
      kind: "file", category: entry.view.category, name: entry.name, text,
      source: source.slice(0, 240),
    }, fingerprint(entry.directory.identity), fingerprint(root));
  }
  /** 主进程二次确认中展示实际选中的文件，确认后仅读取这些文件，不接收渲染层路径。 */
  private async pull(action: Extract<Command, {kind:"pull"}>, approval?:string) {
    const profile = this.profile(action.profile);
    const ids = new Set(action.files);
    const files = profile.files.filter(f=>ids.has(f.view.id));
    if (files.length !== ids.size || files.some(f=>f.view.issue))
      throw new Problem("存在未授权或不可用的文件，请重新识别");
    if (files.reduce((sum,f)=>sum+f.view.size,0)>limit*4)
      throw new Problem("本次文件超过 16 MiB，请分批导入");
    const label = profile.view.application + " / " + profile.view.label;
    if (approval === "preview") {
      const groups = importKinds.flatMap(k => {
        const n = files.filter(f=>f.view.category===k).length;
        return n ? [k+" "+n+" 份"] : [];
      });
      return { ...this.state(), preview: profile.root.path + "\n" + groups.join("、") +
        "\n聊天存入独立归档" +
        "，其余定义待核对。仅此一次，不开启同步或执行导入的内容。" };
    }
    if (approval !== "confirmed") throw new Problem("请在系统对话框确认本次读取");
    /** 读取前后再次验证授权，防止离开设置页的在途任务继续保存。 */
    const active = ()=>{ this.profile(action.profile); };
    const reports:string[] = [];
    for (const file of files) {
      active();
      try {
        const text = await readImport(profile.root,file,active);
        active();
        reports.push(file.view.name + " · " +
          this.receiveFile(label,profile.root.identity,file,text));
      } catch(e) {
        active();
        reports.push(file.view.name + " · " + (e instanceof Problem ? e.message : "读取或解析失败，请核对 UTF-8 和文件格式"));
      }
    }
    return this.state(reports);
  }
  /** 只有成功选择并确认的本机目录才可登记。绝不扫描上级、目录链接、隐藏凭据及自有数据。 */
  async handle(action: Command, selected?: string) {
    switch (action.kind) {
      case "scan":
        return this.discover(selected);
      case "clear":
        this.scanned = new Map();
        return this.state();
      case "pull":
        return this.pull(action,selected);
      case "read":
        return this.state();
      case "queue":
        return {
          records: this.db
            .records<ImportedDefinition>("importDefinition")
            .filter((r) => r.category === action.category && !!r.review),
          reports: [],
        };
      case "review":
        this.review(action);
        break;
      case "file": {
        try {
          return this.state([
            this.save(action, fingerprint(["manual", action.source])),
          ]);
        } catch (e) {
          throw e instanceof Problem ? e : new Problem(unsupported);
        }
      }
      case "remove":
        this.db.dropRecord("importDefinition", action.id);
        break;
      case "accept": {
        const result = await this.accept(action.id);
        return this.state(result ? [result] : undefined);
      }
      case "stop":
        this.db.dropRecord("dataImport", "sync");
        this.reports = [];
        break;
      case "sync": {
        if (!selected) throw new Problem("请使用系统选择器并确认同步");
        if (action.scope === "chat" && (action.categories.length !== 1 || action.categories[0] !== "聊天"))
          throw new Problem("仅聊天模式不能授权其他类别");
        if (action.scope === "all" && !importKinds.every(k=>action.categories.includes(k)))
          throw new Problem("同步类别已更新，请重新核对");
        const profile = action.profile ? this.profile(action.profile) : undefined;
        if (profile && selected === "preview")
          return { ...this.state(), preview: profile.root.path };
        if (profile && selected !== "confirmed") throw new Problem("请单独确认持续同步");
        const root = profile?.root ?? await importRoot(selected, join(this.db.codexRoot(), "../.."));
        this.db.putRecord("dataImport", "sync", {
          source: root.path,
          identity: root.identity,
          categories: action.categories,
          // 旧授权只读首层，不能因版本升级而自动下钻到新的目录。
          nested: !!action.scope,
          scope: action.scope,
          nonce: randomUUID(),
          last: 0,
        });
        this.reports = [];
        await this.check();
        break;
      }
      case "check":
        await this.check();
        break;
    }
    return this.state();
  }
  /** 五分钟至多扫描一次；失权或目录被替换后保持暂停，恢复需要再次选择。 */
  tick() {
    const s = this.db.record<Sync>("dataImport", "sync");
    if (s && !s.issue && this.now() - s.last >= 300000)
      void this.check().catch(() => {});
  }
  /** 只检查授权目录、类别和层级，不自动扩大到其他档案或未来的新类别。 */
  private async check() {
    const state = this.db.record<Sync>("dataImport", "sync");
    if (!state || state.issue || this.running) return;
    this.running = true;
    const root = { path: state.source, identity: state.identity };
    /** 取消或替换授权后不再读取内容，也不能覆盖新的同步记录。 */
    const same = () => this.db.record<Sync>("dataImport", "sync")?.nonce === state.nonce;
    /** 不允许在途请求跨越用户的停止操作。 */
    const active = () => { if (!same()) throw new Problem("授权已变化"); };
    const reports: string[] = [];
    try {
      const files = await importFiles(root, state.categories, !!state.nested, active);
      let total = 0;
      for (const file of files) {
        active();
        const { name, size, issue } = file.view;
        if (issue) {
          reports.push(name + " · 已跳过" + issue);
          continue;
        }
        if ((total += size) > limit * 4) throw new Problem("兼容文件超过 16 MiB，已暂停");
        let text: string;
        try {
          text = await readImport(root, file, active);
        } catch(e) {
          if (!(e instanceof TypeError)) throw e;
          reports.push(name + " · 不是有效的 UTF-8，已跳过");
          continue;
        }
        active();
        sameRoot(root);
        try {
          reports.push(name + " · " +
            this.receiveFile("同步目录 · " + basename(root.path),root.identity,file,text));
        } catch (e) {
          reports.push(name + " · " + (e instanceof Problem ? e.message : "解析失败，未写入"));
        }
      }
      active();
      sameRoot(root);
      this.reports = reports.length ? reports : ["当前授权范围内未发现兼容文件"];
      this.db.putRecord("dataImport", "sync", { ...state, last: this.now() });
    } catch (e) {
      if (same()) {
        this.reports = reports;
        this.db.putRecord("dataImport", "sync", {
          ...state, last: this.now(),
          issue: e instanceof Problem ? e.message : "目录失权或文件变化，已暂停，请重新授权",
        });
      }
    } finally {
      this.running = false;
      if (!same()) this.tick();
    }
  }
}
