import { randomUUID } from "node:crypto";
import {
  Problem,
  builtinSkills,
  skillKey,
  refOf,
  resolveSkills,
  redact,
  normalizedName,
  type CapabilityRequest,
  type SkillRef,
  type SkillCard,
  reviewSkillScope,
  type SkillSelection,
  type ReviewRole,
  type ReviewSession,
  type FlowSkill,
  type SkillSource,
  type TrustedTool,
  type Repository,
} from "@orbit/protocol";
import type { Store } from "../store";
import type { SkillLibrary } from "./skills";
import { fingerprint } from "../agent/agent-access";
import { scan, type Guide } from "./skill-package";
import { extraBinding, unsuitable } from "./extra-read";
import { listCodexTools } from "../codex/codex";
import { matchTool } from "../codex/codex-tools";

/** 仅用元数据构造依赖图，未选包的正文不参与匹配。 */
function expand(cards: SkillCard[], refs: SkillRef[]) {
  const nodes: FlowSkill[] = cards.map((c) => ({
    ...c,
    instructions: "",
    tools: ["模型"],
  }));
  const { items, errors } = resolveSkills(nodes, refs);
  if (errors.length) throw new Problem(errors.join("，"));
  if (items.length > 128) throw new Problem("前置技能过多");
  return items.map((i) => cards.find((c) => skillKey(c) === skillKey(i))!);
}
/** 只保留最新角色作为可升级对象，旧任务和旧修订永不原地重写。 */
export class Capabilities {
  private previews = new Map<
    string,
    { from: SkillSource; path?: string; card: SkillCard; expires: number }
  >();
  /** 共享旧说明库和停用记录，目录资源另存。 */
  constructor(
    private db: Store,
    private library: SkillLibrary,
  ) {}
  /** 历史版本也遵循当前停用设置。 */
  private cards(metadata = false) {
    const prefs = this.db.settings().codexItems;
    const legacy = (
      metadata
        ? [...builtinSkills, ...this.db.skillHeaders()]
        : this.library.list()
    ).map((s): SkillCard => ({
      ...refOf(s),
      source: builtinSkills.some((b) => skillKey(s) === skillKey(b))
        ? "内置"
        : "自建",
      name: s.name,
      description: s.description,
      origin: s.id,
      hash: metadata ? "" : fingerprint({ ...s, disabled: false }),
      disabled: !!s.disabled || !!this.db.record("disabledSkill", s.id),
      rules: {},
      needs: s.needs,
      level: s.needs.length ? 3 : 1,
      available: s.needs.length ? 3 : 1,
      ignored: [],
      files: [],
      gaps: s.tools.includes("模型") ? [] : ["不适用模型"],
    }));
    return legacy.concat(
      this.db.records<SkillCard>("capCard").map((c) => ({
        ...c,
        disabled:
          !!this.db.record("capDisabled", c.id) ||
          [c.codex, c.parent].some(
            (k) => k && ["off", "removed"].includes(prefs?.[k] ?? ""),
          ) ||
          !!(c.project && !this.db.record("repo", c.project)),
      })),
    );
  }
  /** 来源与版本必须精确匹配。 */
  private card(ref: SkillRef, book = this.cards()) {
    const card = book.find((c) => skillKey(c) === skillKey(ref));
    if (!card) throw new Problem("技能版本不存在 · " + skillKey(ref));
    return card;
  }
  /** 只解析一个旧库版本，内置条目没有磁盘来源。 */
  private legacy(c: SkillCard) {
    return (
      builtinSkills.find((s) => skillKey(c) === skillKey(s)) ??
      this.db.record<FlowSkill>("skill", skillKey(c))
    );
  }
  /** 隔离入口只核对已登记的版本和停用状态，不加载脚本内容。 */
  scriptCard(ref: SkillRef) {
    return this.cards(true).find((item) => skillKey(item) === skillKey(ref));
  }
  /** 旧库没有摘要字段，仅对已经选定的版本计算正文指纹。 */
  private hash(c: SkillCard) {
    return c.hash || fingerprint({ ...this.legacy(c), disabled: false });
  }
  /** 正文读取只使用不可变快照。 */
  private body(c: SkillCard): Guide {
    const body = this.db.record<Guide>("capBody", skillKey(c));
    if (body) return body;
    const s = this.legacy(c);
    if (!s) throw new Problem("缺少已批准的技能快照");
    return { instructions: s.instructions, resources: [] };
  }
  /** 条目、正文在同一事务中落盘，禁止重复覆盖。 */
  private save(c: SkillCard, body: Guide) {
    return this.db.tx(() => {
      if (this.cards().some((x) => skillKey(x) === skillKey(c)))
        throw new Problem("版本已变化，请重新预览");
      this.db.putRecord("capBody", skillKey(c), body);
      this.db.putRecord("capCard", skillKey(c), c);
      return c;
    });
  }
  /** 列出当前可升级的引用。 */
  private roles() {
    const rows = this.db.records<ReviewRole>("reviewRole");
    return rows.filter(
      (r, i) => rows.findIndex((other) => other.id === r.id) === i,
    );
  }
  /** 导入时重新解析来源并核对修订，目录变化不影响旧版本。 */
  private async inspect(from: SkillSource, path?: string) {
    const result = await scan(this.db, from, path),
      c = result.card,
      book = this.cards();
    const prior = book
      .filter((x) => x.id === c.id)
      .sort((a, b) => b.version - a.version)[0];
    if (prior?.disabled) throw new Problem("请先启用技能");
    if (prior?.hash === c.hash) throw new Problem("已存在相同版本");
    c.version = (prior?.version ?? 0) + 1;
    const deps = expand([...book, c], [c]);
    for (const d of deps.slice(0, -1))
      if (d.gaps.length) c.gaps.push(d.name + " · 前置条件未满足");
    return result;
  }
  /** 逐项比较挂载与任务约束。只有自动候选可以跳过不兼容项。 */
  select(s: ReviewSession) {
    const d = s.draft,
      mounts = s.role.mounts ?? [];
    if (!mounts.length) return { loaded: [], skipped: [] };
    const book = this.cards(true),
      ban = new Set([
        ...(d.ban ?? []),
        ...mounts.filter((m) => m.policy === "禁止").map((m) => m.id),
      ]);
    const result: SkillSelection = { loaded: [], skipped: [] },
      roots: SkillRef[] = [];
    const allowed = new Set(d.allow?.map(skillKey) ?? []),
      required = new Set<string>();
    for (const m of mounts) if (!allowed.has(skillKey(m))) ban.add(m.id);
    const environment =
      process.platform === "darwin"
        ? "macos"
        : process.platform === "win32"
          ? "windows"
          : process.platform;
    for (const m of [
      ...mounts.filter((m) => m.policy === "必选"),
      ...mounts.filter((m) => m.policy === "自动"),
    ]) {
      try {
        const c = this.card(m, book);
        if (ban.has(c.id) || !allowed.has(skillKey(c)))
          throw new Problem(c.name + " 被禁止或不在本次允许范围");
        if (
          m.policy === "自动" &&
          ![c.name, ...c.description.split(/[，。 、,]+/)].some(
            (word) =>
              word.length >= 2 &&
              d.goal.toLowerCase().includes(word.toLowerCase()),
          )
        )
          throw new Problem(c.name + " 未匹配目标");
        const deps = expand(book, [...roots, m]);
        for (const dep of deps) {
          const r = dep.rules;
          const gaps = [...dep.gaps];
          if (ban.has(dep.id)) gaps.push("被禁止");
          if (r.stack && r.stack.toLowerCase() !== d.stack?.toLowerCase())
            gaps.push(
              "技能要求 " + r.stack + "，项目为 " + (d.stack || "未指定"),
            );
          if (r.environment && r.environment !== environment)
            gaps.push("技能环境 " + r.environment + "，本机 " + environment);
          if (r.behavior === "写入") gaps.push("技能要求写入，任务只读");
          if (r.acceptance === "自动通过")
            gaps.push("技能要求自动通过，任务须本人复核");
          for (const tool of r.requires ?? [])
            if (![...d.fields, d.extra?.kind].includes(tool))
              gaps.push("缺少工具 " + tool);
          if (gaps.length)
            throw new Problem(
              c.name + " → " + dep.name + " · " + gaps.join("，"),
            );
        }
        roots.push(refOf(c));
        if (m.policy === "必选") for (const item of deps) required.add(item.id);
        result.loaded = deps.map((item) => ({
          ...refOf(item),
          name: item.name,
          source: item.source,
          hash: item.hash,
          required: required.has(item.id),
          resources: item.files.filter((f) => f.selected).map((f) => f.name),
        }));
      } catch (error) {
        if (m.policy === "必选" || !(error instanceof Problem)) throw error;
        result.skipped.push(error.message);
      }
    }
    for (const item of result.loaded)
      if (!item.hash) item.hash = this.hash(this.card(item, book));
    return result;
  }
  /** 停用后重新启用也不能复用之前批准的任务。 */
  binding(s: ReviewSession) {
    const book = s.selection?.loaded.length ? this.cards(true) : [];
    const grants = s.selection?.loaded.map((ref) => {
      const c = this.card(ref, book);
      if (c.disabled || this.hash(c) !== ref.hash)
        throw new Problem(c.name + " 已停用或版本变化");
      return [
        ref.hash,
        this.db.record("capEpoch", c.id),
        ...[c.codex, c.parent].map(
          (id) => id && this.db.record("capSourceEpoch", id),
        ),
      ];
    });
    return fingerprint([grants, extraBinding(this.db, s.draft.extra)]);
  }
  /** 预览、出队、发送和结算都检查可用性。 */
  live(s: ReviewSession) {
    if (s.readBinding && s.readBinding !== this.binding(s))
      throw new Problem("能力授权已变化，请重新分配");
  }
  /** 将已选择的前置和正文按序投影，脚本不属于正文。 */
  guides(s: ReviewSession) {
    this.live(s);
    const items = s.selection?.loaded ?? [],
      book = items.length ? this.cards(true) : [];
    // 必选及自动各自整体装入，避免超限时留下没有前置项的说明。
    return [true, false].flatMap((required) => {
      const group = items.filter((ref) => ref.required === required);
      if (!group.length) return [];
      const value = group.map((ref) => ({
        skill: skillKey(ref),
        name: ref.name,
        ...this.body(this.card(ref, book)),
      }));
      return [
        {
          name: required ? "requiredSkills" : "optionalSkills",
          value: JSON.stringify(value),
          allowed: true,
          required,
        },
      ];
    });
  }
  /** 偏好变化立即撤销本地核验，重新启用不能恢复历史授权。 */
  invalidate(source: string) {
    this.db.putRecord("capSourceEpoch", source, randomUUID());
    for (const item of this.db.records<TrustedTool>("capTrust"))
      if (item.ref.source === source)
        this.db.dropRecord("capTrust", item.ref.key);
  }
  /** 仅在显式请求下探测本机服务，绝不复用对话许可。 */
  private async probe(source: string) {
    return listCodexTools(
      source,
      { prefs: () => this.db.settings(), requireIdentity: true },
      AbortSignal.timeout(15000),
    );
  }
  /** 原生路径和独立核验标记仅能由主进程附带。 */
  async handle(m: CapabilityRequest, path?: string) {
    switch (m.op) {
      case "capIndex":
        return {
          skills: this.cards(),
          repos: this.db
            .records<Repository>("repo")
            .map(({ id, name }) => ({ id, name })),
          trusted: this.db.records<TrustedTool>("capTrust"),
          usage: this.roles().map(({ id, name, version, mounts }) => ({
            id,
            name,
            version,
            mounts: mounts ?? [],
          })),
        };
      case "capPreview": {
        const { card, body } = await this.inspect(m.from, path);
        const ticket = randomUUID();
        for (const [k, v] of this.previews)
          if (v.expires < Date.now() || this.previews.size >= 16)
            this.previews.delete(k);
        this.previews.set(ticket, {
          from: m.from,
          path,
          card,
          expires: Date.now() + 300000,
        });
        return { ticket, card, ...body };
      }
      case "capInstall": {
        const p = this.previews.get(m.ticket);
        this.previews.delete(m.ticket);
        if (!p || p.expires < Date.now()) throw new Problem("请重新预览");
        const { card, body } = await this.inspect(p.from, p.path);
        if (fingerprint(card) !== fingerprint(p.card))
          throw new Problem("来源已变化，请重新预览");
        // 迁移入口只能新增，来源复查期间其他窗口已安装的同名技能也要跳过。
        if (
          m.skipExisting &&
          this.cards().some((c) => normalizedName(c.name) === normalizedName(card.name))
        )
          throw new Problem("重名跳过，已有技能保持不变");
        return this.save(card, body);
      }
      case "capInspect": {
        const card = this.card(m.ref);
        return { card, ...this.body(card) };
      }
      case "capCopy": {
        const c = this.card(m.ref);
        if (
          c.disabled ||
          redact(m.instructions) !== m.instructions ||
          redact(m.name) !== m.name
        )
          throw new Problem("来源已停用或内容含敏感字段");
        const body = { ...this.body(c), instructions: m.instructions };
        return this.save(
          {
            ...c,
            id: "pkg." + randomUUID(),
            name: m.name,
            version: 1,
            origin: skillKey(c),
            hash: fingerprint([c.hash, body, m.name]),
            source: "自建",
            parent: undefined,
            codex: undefined,
            project: undefined,
            files: c.files.filter((f) =>
              body.resources.some((r) => r.name === f.name),
            ),
          },
          body,
        );
      }
      case "capToggle": {
        const c = this.card(m.ref);
        if (!this.db.record("capCard", skillKey(c)))
          return this.library.toggle(c.id, m.disabled);
        this.db.putRecord("capEpoch", c.id, randomUUID());
        if (m.disabled) this.db.putRecord("capDisabled", c.id, { id: c.id });
        else this.db.dropRecord("capDisabled", c.id);
        return;
      }
      case "capUpgrade":
        return this.db.tx(() => {
          const book = this.cards(),
            to = this.card(m.to, book);
          if (
            to.id !== m.from.id ||
            to.version <= m.from.version ||
            to.disabled ||
            to.gaps.length
          )
            throw new Problem("升级目标不可用");
          const issues=reviewSkillScope(book,[to]).errors;
          if(issues.length)throw new Problem(issues.join("，"));
          return m.roles.map((item) => {
            const r = this.roles().find((x) => x.id === item.id);
            if (
              !r ||
              r.version !== item.version ||
              !r.mounts?.some((x) => skillKey(x) === skillKey(m.from))
            )
              throw new Problem("引用版本已变化");
            const mounts = r.mounts.map((x) =>
              skillKey(x) === skillKey(m.from) ? { ...x, ...m.to } : x,
            );
            const active = mounts.filter((x) => x.policy !== "禁止");
            const deps = expand(book, active);
            if (
              deps.some((c) =>
                mounts.some((x) => x.policy === "禁止" && x.id === c.id),
              )
            )
              throw new Problem("前置技能被禁止");
            this.db.putRecord("reviewRole", r.id + ":" + (r.version + 1), {
              ...r,
              version: r.version + 1,
              mounts,
            });
            return r.name;
          });
        });
      case "capProbe":
        return (await this.probe(m.source)).map((t) => ({
          ...t,
          reason: unsuitable(t),
        }));
      case "capTrust": {
        if (path !== "confirmed:" + m.tool.key || redact(m.proof) !== m.proof)
          throw new Problem("需要本机独立核验记录");
        const ref = matchTool(await this.probe(m.tool.source), m.tool);
        const reason = unsuitable(ref);
        if (reason) throw new Problem(reason);
        this.db.putRecord("capTrust", ref.key, {
          ref,
          proof: m.proof,
          stamp: Date.now(),
        });
        return;
      }
      case "capRevoke":
        this.db.dropRecord("capTrust", m.key);
        return;
    }
  }
}
