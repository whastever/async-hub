import { SearchInput } from "../shared/search-input";
import { Development } from "../development/development";
import { openReviews } from "../review/reviews";
import { useState, useRef } from "react";
import {
  Blocks,
  BookOpenText,
  ChevronRight,
  FileUp,
  Plus,
  Workflow,
  Bot,
  Link2,
  CircleAlert,
} from "lucide-react";
import {
  agentSkillIssues,
  latestSkills,
  skillPaths,
  skillSpec,
  skillKey,
  skillTools,
  resolveSkills,
  refOf,
  parseSkillFile,
  builtinSkills,
  redact,
  nodeGuides,
  type SkillRef,
  type SkillSpec,
  type FlowSkill,
  type AgentConfig,
  type FlowNode,
  type SavedPlan,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { reason } from "../connections/auth";
import { UpgradeSheet } from "../skills/skill-upgrade";
import { SkillCompare } from "../skills/skill-compare";
import "./flow-skills.css";
const { call } = window.hub;

/** 展开精确版本的依赖树，根项变更时只更新本次显式引用。 */
export function SkillPicker({
  book,
  value = [],
  change,
  title,
  exclude,
  tool,
  locked = [],
  preferred = [],
}: {
  book: FlowSkill[];
  value?: SkillRef[];
  change: (v: SkillRef[]) => void;
  title: string;
  exclude?: string;
  tool?: FlowNode["tool"];
  locked?: SkillRef[];
  preferred?: SkillRef[];
}) {
  const [q, search] = useState("");
  const [versions, choose] = useState<Record<string, number>>({});
  const { items, errors } = resolveSkills(book, value, tool);
  const auto = items.filter(
    (s) => !value.some((x) => skillKey(x) === skillKey(s)),
  );
  // 先列出该角色明确挂载的根技能，保留其他选项便于按能力反查适合的执行者。
  const pinned = new Map(preferred.map((s) => [s.id, s.version]));
  const rows = latestSkills(book)
    .filter(
      (x) =>
        x.id !== exclude &&
        (value.some((a) => a.id === x.id) ||
          ((!tool ||
            book.some(
              (s) => s.id === x.id && s.tools.some((t) => t === tool),
            )) &&
            [x.name, x.description, ...x.tools]
              .join(" ")
              .toLowerCase()
              .includes(q.toLowerCase()))),
    )
    .sort((x, y) => Number(pinned.has(y.id)) - Number(pinned.has(x.id)));
  return (
    <div className="skill-pick">
      <div className="skill-pick-top">
        <b>{title}</b>
        <small>
          {value.length} 项{auto.length ? " ＋ " + auto.length + " 项依赖" : ""}
        </small>
      </div>
      {book.length > 8 && (
        <SearchInput
          aria-label={"搜索" + title}
          placeholder="搜索名称或能力"
          value={q}
          onChange={(e) => search(e.target.value)}
        />
      )}
      <div className="skill-rows">
        {rows.map((latest) => {
          const picked = value.find((x) => x.id === latest.id);
          const options = book
            .filter((s) => s.id === latest.id)
            .sort((a, b) => b.version - a.version);
          const s =
            options.find(
              (x) =>
                x.version ===
                (picked?.version ??
                  versions[latest.id] ??
                  pinned.get(latest.id)),
            ) ?? latest;
          const forced = locked.some((x) => x.id === s.id);
          const issues = resolveSkills(book, [refOf(s)], tool).errors;
          return (
            <div className="skill-choice" key={s.id}>
              <label title={s.description}>
                <input
                  type="checkbox"
                  aria-label={title + " · " + s.name}
                  checked={!!picked}
                  disabled={forced || (!picked && !!issues.length)}
                  onChange={(e) =>
                    change(
                      e.target.checked
                        ? [...value, refOf(s)]
                        : value.filter((x) => x.id !== s.id),
                    )
                  }
                />
                <span>
                  <b>{s.name}</b>
                  {pinned.get(s.id) === s.version && <em>已挂载</em>}
                  {forced && " · 模板固定"}
                  {auto.some((x) => x.id === s.id) && <em>前置</em>}
                  <small>{issues[0] || s.description}</small>
                </span>
              </label>
              {options.length === 1 ? (
                <code>v{s.version}</code>
              ) : (
                <NativeSelect
                  aria-label={s.name + " 版本"}
                  disabled={forced}
                  value={s.version}
                  onChange={(e) => {
                    const version = Number(e.target.value);
                    choose({ ...versions, [s.id]: version });
                    if (picked)
                      change(
                        value.map((x) =>
                          x.id === s.id ? { id: s.id, version } : x,
                        ),
                      );
                  }}
                >
                  {options.map((x) => (
                    <option key={x.version} value={x.version}>
                      v{x.version}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </div>
          );
        })}
        {!rows.length && <small>没有适用的技能</small>}
        {value
          .filter((x) => !book.some((s) => s.id === x.id))
          .map((x) => (
            <button
              className="link"
              key={x.id}
              onClick={() => change(value.filter((y) => y.id !== x.id))}
            >
              移除缺失引用 {skillKey(x)}
            </button>
          ))}
      </div>
      {!!auto.length && (
        <small className="skill-auto">
          <Link2 size={13} /> 自动带入　
          {auto.map((s) => s.name + " v" + s.version).join("、")}
        </small>
      )}
      {!!items.length && (
        <details className="dev-lines">
          <summary>查看实际使用顺序与说明</summary>
          {items.map((s) => (
            <div key={skillKey(s)}>
              <b>
                {s.name} · v{s.version}
              </b>
              <pre>{s.instructions}</pre>
            </div>
          ))}
        </details>
      )}
      {errors.map((s) => (
        <small className="skill-warning" key={s}>
          {s}
        </small>
      ))}
    </div>
  );
}
/** 运行页面和授权确认只展示该节点实际使用的版本，不读取后来编辑的说明。 */
export function SavedGuides({
  plan,
  node,
  open = false,
}: {
  plan: SavedPlan;
  node: FlowNode;
  open?: boolean;
}) {
  const items = nodeGuides(plan, node);
  if (!items.length) return null;
  return (
    <details className="dev-lines saved-guides" open={open || undefined}>
      <summary>
        使用技能 · {items.map((x) => x.name + " v" + x.version).join("、")}
      </summary>
      <p>
        {node.tool === "模型"
          ? "说明会随本次预览正文发送，需再次确认。"
          : "请按下列说明逐项核对。技能不会改变只读工具的权限。"}
      </p>
      {items.map((s) => (
        <div key={skillKey(s)}>
          <b>
            {s.name} · v{s.version}
          </b>
          <pre>{s.instructions}</pre>
        </div>
      ))}
    </details>
  );
}
/** 空白技能先以本地人工检查为适用方式，扩展到模型需要主动选择。 */
export function emptySkill(): SkillSpec {
  return {
    id: crypto.randomUUID(),
    version: 0,
    name: "",
    description: "",
    instructions: "",
    tools: ["人工举证"],
    needs: [],
  };
}
/** 将用户选择的单份说明载入内存供编辑，不扫描同目录、加载插件或运行任何脚本。 */
async function fromFile(file: File) {
  if (!/\.md$/i.test(file.name) || file.size > 100000)
    throw Error("请选择 100 KB 内的 Markdown 说明文件");
  const parsed = parseSkillFile(
    new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()),
  );
  return { ...emptySkill(), ...parsed };
}
/** 版本追加前显示结构与适用范围，不覆盖已被引用的旧版本。 */
export function SkillEditor({
  initial,
  book,
  close,
  saved,
}: {
  saved?: (id:string)=>void;
  initial: SkillSpec;
  book: FlowSkill[];
  close: () => void;
}) {
  const [x, set] = useState(initial),
    [impact, see] = useState(false),
    [compare, show] = useState(false),
    [error, fail] = useState(""),
    [busy, lock] = useState(false);
  /** 局部修改草稿时清除上一次的提交错误。 */
  const patch = (v: Partial<SkillSpec>) => {
    set({ ...x, ...v });
    fail("");
  };
  const issues = x.tools.flatMap((t) => resolveSkills(book, x.needs, t).errors);
  const horizon = x.version + 1;
  /** 交由引擎再次验证依赖、工具与并发更新，失败时保留草稿。 */
  async function save() {
    const parsed = skillSpec.safeParse(x);
    if (!parsed.success)
      return fail("请填写名称、用途、正文，至少选一个适用工具，并核对字段长度");
    if (issues.length) return fail(issues[0]);
    if ([x.name, x.description, x.instructions].some((a) => redact(a) !== a))
      return fail("发现疑似凭据，请去除后再保存");
    lock(true);
    try {
      await call({ op: "flowSkillSave", data: parsed.data });
      saved?.(parsed.data.id);
      close();
    } catch (e) {
      fail(reason(e));
    } finally {
      lock(false);
    }
  }
  return (
    <Sheet
      center
      wide
      title={initial.version ? "编辑技能 · " + initial.name : "新建技能"}
      dirty={x !== initial}
      close={() => {
        if (!busy) close();
      }}
      foot={
        <>
          <span>仅保存到本机</span>
          <button className="btn primary" onClick={save} disabled={busy}>
            保存技能 v{horizon}
          </button>
        </>
      }
    >
      <div className="desk-form dev-form skill-edit">
        <label>
          技能名称
          <input
            value={x.name}
            aria-label="技能名称"
            maxLength={80}
            placeholder="如 接口契约核对"
            onChange={(e) => patch({ name: e.target.value })}
          />
        </label>
        <label>
          什么时候使用
          <input
            value={x.description}
            aria-label="技能用途"
            maxLength={600}
            placeholder="用于什么任务，需要什么输入"
            onChange={(e) => patch({ description: e.target.value })}
          />
        </label>
        <label>
          执行说明
          <textarea
            rows={7}
            value={x.instructions}
            aria-label="执行说明"
            maxLength={16000}
            placeholder="逐步写明处理方法、验收标准和预期产物。"
            onChange={(e) => patch({ instructions: e.target.value })}
          />
        </label>
        <small>
          {x.instructions.length.toLocaleString()} / 16,000
          字。仅使用说明文字。不会读取附属目录或运行脚本。
        </small>
        <b>适用工具</b>
        <div className="desk-actions">
          {skillTools.map((t) => (
            <label key={t}>
              <input
                type="checkbox"
                checked={x.tools.includes(t)}
                onChange={(e) =>
                  patch({
                    tools: e.target.checked
                      ? [...x.tools, t]
                      : x.tools.filter((a) => a !== t),
                  })
                }
              />
              {t}
            </label>
          ))}
        </div>
        <small>技能不授予工具权限。模型只接收本次预览并确认的正文。</small>
        <SkillPicker
          title="前置技能"
          book={book}
          value={x.needs}
          exclude={x.id}
          change={(needs) => patch({ needs })}
        />
        <button
          className="btn"
          aria-expanded={compare}
          onClick={() => show(!compare)}
        >
          {compare ? "收起对照" : initial.version ? "对照旧版" : "用样例核对"}
        </button>
        {compare && <SkillCompare book={book} draft={x} />}
        {initial.version > 0 && (
          <button className="btn" onClick={() => see(true)}>
            查看现有引用
          </button>
        )}
        {impact && (
          <UpgradeSheet
            versions={book
              .filter((s) => s.id === x.id)
              .sort((a, b) => b.version - a.version)}
            version={x.version}
            viewOnly
            close={() => see(false)}
          />
        )}
        {initial.version > 0 && (
          <p>
            创建 v{horizon}{" "}
            后，已挂载的角色继续使用原版。可在智能体配置中切换版本。
          </p>
        )}
        {(error || issues[0]) && (
          <p role="alert" className="skill-warning">
            {error || issues[0]}
          </p>
        )}
      </div>
    </Sheet>
  );
}
/** 以技能为中心查询适配工具、依赖链、版本记录和挂载对象。 */
export function SkillPage({
  locator,
  book,
  agents,
  configure,
}: {
  book: FlowSkill[];
  agents: AgentConfig[];
  locator?: string[];
  configure: (a: AgentConfig, attached?: boolean) => void;
}) {
  const [q, filter] = useState(""),
    [draft, edit] = useState<SkillSpec>(),
    [error, fail] = useState("");
  const [active, select] = useState(locator?.[0] ?? ""),
    [version, view] = useState<number | undefined>(
      locator?.[1] ? Number(locator[1]) : undefined,
    ),
    [impact, see] = useState(false),
    [disabling, ask] = useState<FlowSkill>();
  const [develop, openDevelopment] = useState(false);
  const [adding, attach] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const latest = latestSkills(book);
  const list = latest.filter((s) =>
    [s.name, s.description, ...s.tools]
      .join(" ")
      .toLowerCase()
      .includes(q.trim().toLowerCase()),
  );
  const chosen = list.find((s) => s.id === active) ?? list[0];
  const versions = book
    .filter((x) => x.id === chosen?.id)
    .sort((a, b) => b.version - a.version);
  const s = versions.find((x) => x.version === version) ?? chosen;
  /** 区分直接挂载与由其他技能自动带入的能力。 */
  const direct = (a: AgentConfig) => !!a.skills?.some((x) => x.id === s.id);
  const mounted = s
    ? agents.filter(
        (a) =>
          direct(a) ||
          resolveSkills(book, a.skills).items.some((x) => x.id === s.id),
      )
    : [];
  /** 版本停用后阻止新的使用，保留历史记录和依赖声明。 */
  async function toggle(item: FlowSkill) {
    try {
      await call({
        op: "flowSkillToggle",
        id: item.id,
        disabled: !item.disabled,
      });
      fail("");
    } catch (e) {
      fail(reason(e));
    } finally {
      ask(undefined);
    }
  }
  return (
    <>
      {develop && <Development close={() => openDevelopment(false)} />}
      <div className="skill-head">
        <div>
          <h2>
            技能管理 <small>Skills · {latest.length}</small>
          </h2>
          <p>把可复用的工作方法挂到智能体，再按节点选择。</p>
        </div>
        <div className="desk-actions">
          <input
            ref={file}
            hidden
            type="file"
            accept=".md"
            aria-label="导入技能文件"
            onChange={async (e) => {
              const source = e.target.files?.[0];
              e.target.value = "";
              if (!source) return;
              try {
                edit(await fromFile(source));
                fail("");
              } catch (e) {
                fail(e instanceof Error ? e.message : "说明读取失败");
              }
            }}
          />
          <button
            className="btn"
            onClick={() =>
              openReviews({ source: "direct", capabilities: true })
            }
          >
            能力中心
          </button>
          <button className="btn" onClick={() => openDevelopment(true)}>
            本地开发
          </button>
          <button className="btn" onClick={() => file.current?.click()}>
            <FileUp size={15} />
            导入 SKILL.md
          </button>
          <button className="btn primary" onClick={() => edit(emptySkill())}>
            <Plus size={15} />
            新建技能
          </button>
        </div>
      </div>
      {error && (
        <p className="warn" role="alert">
          {error}
        </p>
      )}
      <div className="skill-library">
        <aside>
          <SearchInput
            aria-label="搜索技能"
            placeholder="搜索技能或工具"
            value={q}
            onChange={(e) => {
              filter(e.target.value);
              view(undefined);
            }}
          />
          {list.map((x) => (
            <button
              className="skill-nav"
              key={x.id}
              aria-pressed={s?.id === x.id}
              onClick={() => {
                select(x.id);
                view(undefined);
              }}
            >
              <i>
                <Blocks size={17} />
              </i>
              <span>
                <b>{x.name}</b>
                <small>
                  v{x.version} · {x.disabled ? "已停用" : x.tools.join(" / ")}
                </small>
              </span>
              <ChevronRight size={14} />
            </button>
          ))}
          {!list.length && <p>没有匹配的技能</p>}
        </aside>
        {s && (
          <section>
            <div className="skill-head">
              <div>
                <h2>
                  {s.name} <small>v{s.version}</small>
                </h2>
                <small>
                  {builtinSkills.some((x) => skillKey(x) === skillKey(s))
                    ? "内置说明"
                    : "本机说明"}{" "}
                  · {s.disabled ? "已停用" : "可用"}
                </small>
              </div>
              <div className="desk-actions">
                <button className="btn" onClick={() => see(true)}>
                  引用与升级
                </button>
                <button
                  className="link"
                  onClick={() => (s.disabled ? toggle(s) : ask(s))}
                >
                  {s.disabled ? "启用" : "停用"}
                </button>
                <button
                  className="btn"
                  disabled={s.disabled}
                  onClick={() =>
                    edit(skillSpec.parse({ ...s, version: chosen.version }))
                  }
                >
                  编辑为新版
                </button>
              </div>
            </div>
            <p>{s.description}</p>
            <div className="skill-tags">
              {s.tools.map((x) => (
                <span key={x}>{x}</span>
              ))}
            </div>
            <h3>
              <Workflow size={16} />
              依赖顺序
            </h3>
            <div className="skill-chain">
              {resolveSkills(book, [refOf(s)]).items.map((x) => (
                <span key={skillKey(x)}>
                  {x.name} · v{x.version}
                </span>
              ))}
            </div>
            <h3>依赖路径</h3>
            {skillPaths(book, [s]).map((path, i) => (
              <p key={i}>{path}</p>
            ))}
            {resolveSkills(book, [refOf(s)]).errors.map((x) => (
              <p key={x} className="skill-warning">
                <CircleAlert size={14} /> {x}
              </p>
            ))}
            <h3>
              <BookOpenText size={16} />
              执行说明
            </h3>
            <pre>{s.instructions}</pre>
            <h3>
              <Bot size={16} />
              使用该技能的智能体 · {mounted.length}
            </h3>
            <div className="desk-actions">
              {mounted.map((a) => (
                <button key={a.id} className="btn" onClick={() => configure(a)}>
                  {a.name} ·{" "}
                  {direct(a)
                    ? "v" + a.skills?.find((x) => x.id === s.id)?.version
                    : "前置"}
                </button>
              ))}
              <button
                className="link"
                disabled={s.disabled}
                onClick={() => attach(true)}
              >
                挂载到智能体 →
              </button>
            </div>
            <h3>版本记录</h3>
            <div className="skill-versions">
              {versions.map((v) => (
                <button
                  key={v.version}
                  aria-pressed={v.version === s.version}
                  className="btn"
                  onClick={() => {
                    select(v.id);
                    view(v.version);
                  }}
                >
                  v{v.version}
                  {v.version === chosen.version ? " · 最新" : ""}
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
      {adding && s && (
        <Sheet
          center
          title={"挂载「" + s.name + "」v" + s.version}
          close={() => attach(false)}
        >
          <div className="skill-attach">
            <p>选择后预填到智能体，确认保存角色后生效。</p>
            {agents.map((a) => {
              const next = {
                ...a,
                skills: [
                  ...(a.skills ?? []).filter((t) => t.id !== s.id),
                  refOf(s),
                ],
              };
              const same = a.skills?.some((t) => skillKey(t) === skillKey(s));
              const issues = agentSkillIssues(next, book);
              return (
                <button
                  key={a.id}
                  disabled={same || !!issues.length}
                  onClick={() => {
                    attach(false);
                    configure(next, true);
                  }}
                >
                  <span>
                    <b>{a.name}</b>
                    <small>{same ? "已挂载" : issues[0] || a.duty}</small>
                  </span>
                  <ChevronRight size={16} />
                </button>
              );
            })}
          </div>
        </Sheet>
      )}
      {draft && (
        <SkillEditor
          initial={draft}
          book={book}
          close={() => {
            edit(undefined);
            filter("");
            select(draft.id);
            view(undefined);
          }}
        />
      )}
      {impact && s && (
        <UpgradeSheet
          versions={versions}
          version={s.version}
          close={() => see(false)}
        />
      )}
      {disabling && (
        <Sheet
          center
          title="停用技能"
          close={() => ask(undefined)}
          foot={
            <button className="btn danger" onClick={() => toggle(disabling)}>
              确认停用
            </button>
          }
        >
          将停用「{disabling.name}
          」的所有版本。需要该技能的节点将无法取得新授权或再次调用。历史记录和已经发出的请求仍保留。
        </Sheet>
      )}
    </>
  );
}
