import { SearchInput } from "../shared/search-input";
import { NativeSelect } from "../shared/native-select";
import { useState } from "react";
import {
  extraKinds,
  reviewSkillScope,
  skillKey,
  refOf,
  type CapabilityReplies,
  type ReviewRole,
  type ReviewDraft,
  type SkillCard,
  type SkillSource,
  type ExtraRead,
  type Mount,
  type CodexEntry,
} from "@orbit/protocol";
const { call } = window.hub;
export type Catalog = CapabilityReplies["capIndex"];
type Props = {
  catalog: Catalog;
  run: (f: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
};
export const readers = {
  file: "MR 固定提交文件",
  local: "本地项目片段",
  external: "已核验的外部工具",
};
/** 名称相同时仍能识别来源、版本和具体内容。 */
function title(c: SkillCard) {
  return (
    c.name +
    " · " +
    c.source +
    " v" +
    c.version +
    " · " +
    c.hash.slice(0, 8) +
    " · " +
    c.id.slice(-6) +
    (c.disabled ? " · 已停用" : "")
  );
}
/** 同一预览用于安装前审阅和历史版本回看。 */
function Summary({ card: c }: { card: SkillCard }) {
  return (
    <section>
      <strong>{title(c)}</strong>
      <p>{c.description}</p>
      <p>
        需要 S{c.level} · 可用 S{c.available} · {c.origin}{" "}
        {c.level === 4 ? " · 脚本未执行" : ""}
      </p>
      <p>忽略字段或条目　{c.ignored.join("、") || "无"}</p>
      <p>缺口　{c.gaps.join("、") || "无"} · 任务约束在启动时检查</p>
      <p>前置　{c.needs.map(skillKey).join("、") || "无"}</p>
      <details>
        <summary>标识、约束与文件清单（{c.files.length}）</summary>
        <pre>
          {skillKey(c)}
          {"\n"}
          {c.hash}
          {"\n"}
          {JSON.stringify(c.rules, null, 2)}
        </pre>
        {c.files.map((f) => (
          <p key={f.name}>
            {f.name} {f.selected ? "· 随技能加载" : ""} · {f.size} B · {f.hash}
          </p>
        ))}
      </details>
    </section>
  );
}
/** 引用升级只提交本人勾选且仍在同一修订的角色。 */
function Upgrade({ catalog, refresh, run, card }: Props & { card: SkillCard }) {
  const [checked, set] = useState<string[]>([]);
  const next = catalog.skills
    .filter((s) => s.id === card.id && s.version > card.version)
    .sort((a, b) => b.version - a.version)[0];
  const before = reviewSkillScope(catalog.skills, [card]);
  const after = reviewSkillScope(catalog.skills, next ? [next] : []);
  const dependent = catalog.skills.filter((c) =>
    c.needs.some((n) => skillKey(n) === skillKey(card)),
  );
  const usage = catalog.usage.filter((u) =>
    u.mounts.some((m) => skillKey(m) === skillKey(card)),
  );
  return (
    <section>
      <strong>当前评审角色引用 · {usage.length}</strong>
      {!!dependent.length && (
        <p>
          依赖此版本的技能 · {dependent.map(title).join("、")}
          。需通过新修订单独升级前置。
        </p>
      )}
      {usage.map((r) => (
        <label key={r.id}>
          <input
            type="checkbox"
            disabled={!next || !!after.errors.length}
            checked={checked.includes(r.id)}
            onChange={(e) =>
              set(
                e.target.checked
                  ? [...checked, r.id]
                  : checked.filter((id) => id !== r.id),
              )
            }
          />
          {r.name} v{r.version} · {r.id.slice(0, 6)}
        </label>
      ))}
      {next && (
        <>
          <p>
            v{card.version} → {title(next)} · 仅新增勾选角色的修订，旧任务保留
          </p>
          <p className="pref-text">
            来源 · {card.origin} → {next.origin}　内容 ·{" "}
            {card.hash.slice(0, 12)} → {next.hash.slice(0, 12)}
          </p>
          <p>
            新增所需材料 ·{" "}
            {after.requires
              .filter((k) => !before.requires.includes(k))
              .join("、") || "无"}
            　移除 ·{" "}
            {before.requires
              .filter((k) => !after.requires.includes(k))
              .join("、") || "无"}
          </p>
          <p>
            前置修订 ·{" "}
            {before.items
              .filter((s) => s.id !== card.id)
              .map(skillKey)
              .join("、") || "无"}{" "}
            →{" "}
            {after.items
              .filter((s) => s.id !== card.id)
              .map(skillKey)
              .join("、") || "无"}
          </p>
          {after.errors.map((e, i) => (
            <p key={i} role="alert">
              {e}
            </p>
          ))}
          <Summary card={next} />
          <button
            className="btn"
            disabled={!checked.length || !!after.errors.length}
            onClick={() =>
              void run(async () => {
                await call({
                  op: "capUpgrade",
                  from: refOf(card),
                  to: refOf(next),
                  roles: usage
                    .filter((r) => checked.includes(r.id))
                    .map(({ id, version }) => ({ id, version })),
                });
                set([]);
                await refresh();
              })
            }
          >
            升级勾选引用
          </button>
        </>
      )}
      <small>工作流节点和旧智能体的引用与升级请在技能管理中查看。</small>
    </section>
  );
}
/** 目录发现和工具探测均由本人触发，不随打开任务自动联网。 */
export function Center(props: Props) {
  const { catalog, run, refresh } = props;
  const [q, search] = useState(""),
    [repo, pick] = useState(""),
    [path, input] = useState("");
  const [entries, list] = useState<CodexEntry[]>([]),
    [warnings, warn] = useState<string[]>([]);
  const [tools, show] = useState<CapabilityReplies["capProbe"]>([]),
    [proof, note] = useState("");
  const [view, select] = useState<
    CapabilityReplies["capInspect"] & { ticket?: string }
  >();
  const [name, rename] = useState(""),
    [body, write] = useState("");
  /** 已批准的原文与编辑副本分离。 */
  function display(v: NonNullable<typeof view>) {
    select(v);
    rename(v.card.name);
    write(v.instructions);
  }
  /** 保留本次原生选择的票据，不允许页面指定机器上的绝对路径。 */
  function preview(from: SkillSource) {
    void run(async () => {
      const v = await call({ op: "capPreview", from });
      if (v) display(v);
    });
  }
  const current =
    view && catalog.skills.find((c) => skillKey(c) === skillKey(view.card));
  return (
    <>
      <div className="review-row">
        <strong>技能来源</strong>
        <button className="btn" onClick={() => preview({ kind: "single" })}>
          预览单文件
        </button>
        <button className="btn" onClick={() => preview({ kind: "directory" })}>
          预览技能目录
        </button>
        <button
          className="btn"
          onClick={() =>
            void run(async () => {
              const d = await call({ op: "chatCodexDirectory" });
              list(d.entries);
              warn(d.warnings);
              show([]);
            })
          }
        >
          发现 Codex 技能与工具
        </button>
      </div>
      {catalog.repos.length > 0 && (
        <div className="review-row">
          <NativeSelect
            aria-label="技能项目"
            value={repo}
            onChange={(e) => pick(e.target.value)}
          >
            <option value="">选择登记项目</option>
            {catalog.repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {r.id.slice(0, 6)}
              </option>
            ))}
          </NativeSelect>
          <input
            placeholder="项目内技能目录，如 skills/review"
            value={path}
            onChange={(e) => input(e.target.value)}
          />
          <button
            className="btn"
            disabled={!repo || !path}
            onClick={() => preview({ kind: "project", repo, path })}
          >
            预览项目技能
          </button>
        </div>
      )}
      {warnings.map((w) => (
        <small key={w}>{w}</small>
      ))}
      {entries.length > 0 && (
        <section>
          <p>在设置 → 插件中启用来源后，再单独核验工具。</p>
          <div className="review-row">
            {entries
              .filter((e) => e.kind !== "插件")
              .map((e) => (
                <button
                  className="btn"
                  key={e.key}
                  disabled={!e.available}
                  onClick={() =>
                    e.kind === "技能"
                      ? preview({ kind: "codex", key: e.key })
                      : void run(async () => {
                          show([]);
                          note("");
                          show(await call({ op: "capProbe", source: e.key }));
                        })
                  }
                >
                  {e.kind === "技能" ? "预览" : "探测"} {e.kind} · {e.name} ·{" "}
                  {e.source}
                </button>
              ))}
          </div>
        </section>
      )}
      {!!tools.length && (
        <section>
          <p>
            仅服务自报只读不会开放。请先核对实现或独立只读权限，记录依据，不填凭据。
          </p>
          <label>
            独立核验依据
            <input value={proof} onChange={(e) => note(e.target.value)} />
          </label>
          {tools.map(
            ({ source, name, label, key, reason, schema, description }) => (
              <details key={key}>
                <summary>
                  {label} · {name} · {reason || "待核验"}
                </summary>
                <p>{description}</p>
                <pre>
                  {key}
                  {"\n"}
                  {schema}
                </pre>
                {!reason && (
                  <button
                    className="btn"
                    disabled={proof.trim().length < 6}
                    onClick={() =>
                      void run(async () => {
                        await call({
                          op: "capTrust",
                          tool: { source, name, label, key },
                          proof,
                        });
                        note("");
                        await refresh();
                      })
                    }
                  >
                    核验只读操作
                  </button>
                )}
              </details>
            ),
          )}
        </section>
      )}
      <details>
        <summary>
          工具中心 · 内置只读操作及外部核验记录（{catalog.trusted.length}）
        </summary>
        <p>
          内置 v1 ·
          项目与版本、文件差异、讨论、固定提交文件、本地项目片段。取证和外发分别确认。命令与原生直回关闭。
        </p>
        {catalog.trusted.map((t) => (
          <div key={t.ref.key}>
            <p>
              {t.ref.label} · {t.ref.name} · {t.proof} ·{" "}
              {new Date(t.stamp).toLocaleString()}
            </p>
            <pre>
              {t.ref.key}
              {"\n"}
              {t.ref.schema}
            </pre>
            <button
              className="btn"
              onClick={() =>
                void run(async () => {
                  await call({ op: "capRevoke", key: t.ref.key });
                  await refresh();
                })
              }
            >
              撤销核验
            </button>
          </div>
        ))}
      </details>
      <label>
        搜索技能
        <SearchInput
          value={q}
          onChange={(e) => search(e.target.value)}
          placeholder="名称、简介、来源或标识"
        />
      </label>
      <div className="review-row">
        {catalog.skills
          .filter((c) =>
            [title(c), c.description, c.origin, c.id]
              .join(" ")
              .toLowerCase()
              .includes(q.toLowerCase()),
          )
          .map((c) => (
            <button
              className="btn"
              key={skillKey(c)}
              onClick={() =>
                void run(async () =>
                  display(await call({ op: "capInspect", ref: refOf(c) })),
                )
              }
            >
              {title(c)} · {c.origin}
            </button>
          ))}
      </div>
      {view && (
        <>
          <Summary card={current ?? view.card} />
          <pre>{view.instructions}</pre>
          {view.resources.map((r) => (
            <details key={r.name}>
              <summary>随说明加载 · {r.name}</summary>
              <pre>{r.text}</pre>
            </details>
          ))}
          {view.ticket ? (
            <button
              className="btn primary"
              onClick={() =>
                void run(async () => {
                  const card = await call({
                    op: "capInstall",
                    ticket: view.ticket!,
                  });
                  display({ ...view, card, ticket: undefined });
                  await refresh();
                })
              }
            >
              保存只读快照
            </button>
          ) : (
            current && (
              <>
                <div className="review-row">
                  <button
                    className="btn"
                    onClick={() =>
                      void run(async () => {
                        await call({
                          op: "capToggle",
                          ref: refOf(current),
                          disabled: !current.disabled,
                        });
                        await refresh();
                      })
                    }
                  >
                    {current.disabled ? "启用全部版本" : "停用全部版本"}
                  </button>
                </div>
                <Upgrade {...props} key={skillKey(current)} card={current} />
                <small>
                  另存仅修改名称和说明，保留已选资源、前置与约束。更改资源请重新预览目录。
                </small>
                <label>
                  副本名称
                  <input
                    value={name}
                    onChange={(e) => rename(e.target.value)}
                  />
                </label>
                <label>
                  副本说明
                  <textarea
                    value={body}
                    onChange={(e) => write(e.target.value)}
                  />
                </label>
                <button
                  className="btn"
                  disabled={current.disabled}
                  onClick={() =>
                    void run(async () => {
                      const card = await call({
                        op: "capCopy",
                        ref: refOf(current),
                        name,
                        instructions: body,
                      });
                      display({
                        card,
                        instructions: body,
                        resources: view.resources,
                      });
                      await refresh();
                    })
                  }
                >
                  另存自建副本
                </button>
              </>
            )
          )}
        </>
      )}
    </>
  );
}

/** 版本挂载不赋予任何取证或外发许可。 */
export function Mounts({
  role,
  edit,
  catalog,
}: {
  role: ReviewRole;
  edit: (r: ReviewRole) => void;
  catalog: Catalog;
}) {
  const mounts = role.mounts ?? [],
    enabled = role.readers ?? [];
  return (
    <details>
      <summary>技能策略与补读工具 · 已挂载 {mounts.length}</summary>
      {catalog.skills.map((c) => (
        <label key={skillKey(c)}>
          {title(c)}
          <NativeSelect
            aria-label={"挂载 " + title(c)}
            value={
              mounts.find((m) => skillKey(m) === skillKey(c))?.policy ?? ""
            }
            onChange={(e) => {
              const policy = e.target.value as Mount["policy"];
              edit({
                ...role,
                mounts: [
                  ...mounts.filter((m) => skillKey(m) !== skillKey(c)),
                  ...(policy ? [{ ...refOf(c), policy }] : []),
                ],
              });
            }}
          >
            <option value="">不挂载</option>
            {["必选", "自动", "禁止"].map((p) => (
              <option key={p}>{p}</option>
            ))}
          </NativeSelect>
        </label>
      ))}
      <p>允许申请补读</p>
      {extraKinds.map((k) => (
        <label key={k}>
          <input
            type="checkbox"
            checked={enabled.includes(k)}
            onChange={(e) =>
              edit({
                ...role,
                readers: e.target.checked
                  ? [...enabled, k]
                  : enabled.filter((v) => v !== k),
              })
            }
          />
          {readers[k]}
        </label>
      ))}
    </details>
  );
}
export type Scope = {
  allow?: ReviewDraft["allow"];
  ban?: string[];
  stack?: string;
  extra?: ExtraRead;
  args?: string;
};
/** 任务仅选择一个精确补读范围，取消勾选同时禁止作为前置加载。 */
export function ScopePicker({
  role,
  catalog,
  value: v,
  set,
  online,
  mr,
}: {
  role: ReviewRole;
  catalog: Catalog;
  value: Scope;
  set: (v: Scope) => void;
  online: boolean;
  mr: boolean;
}) {
  const mounts = role.mounts ?? [],
    allow = v.allow ?? mounts.filter((m) => m.policy !== "禁止").map(refOf),
    x = v.extra;
  return (
    <>
      {!!mounts.length && (
        <section>
          <label>
            项目技术栈
            <input
              value={v.stack ?? ""}
              onChange={(e) => set({ ...v, stack: e.target.value })}
            />
          </label>
          <p>允许加载选中技能及其前置，禁止优先。自动项根据任务目标匹配。</p>
          {mounts.map((m) => (
            <label key={skillKey(m)}>
              <input
                type="checkbox"
                disabled={m.policy === "禁止"}
                checked={
                  m.policy !== "禁止" &&
                  allow.some((a) => skillKey(a) === skillKey(m))
                }
                onChange={(e) =>
                  set({
                    ...v,
                    allow: e.target.checked
                      ? [...allow, refOf(m)]
                      : allow.filter((a) => a.id !== m.id),
                    ban: e.target.checked
                      ? v.ban?.filter((id) => id !== m.id)
                      : [...(v.ban ?? []), m.id],
                  })
                }
              />
              {m.policy} ·{" "}
              {catalog.skills.find((c) => skillKey(c) === skillKey(m))?.name} ·{" "}
              {skillKey(m)}
            </label>
          ))}
        </section>
      )}
      {online && !!role.readers?.length && (
        <>
          <label>
            差异后补读
            <NativeSelect
              value={x?.kind ?? ""}
              onChange={(e) => {
                const kind = e.target.value as ExtraRead["kind"];
                set({
                  ...v,
                  args: "{}",
                  extra: !kind
                    ? undefined
                    : kind === "external"
                      ? { kind, key: "", args: {} }
                      : kind === "local"
                        ? { kind, repo: "", path: "", line: 1, count: 1 }
                        : { kind, path: "", line: 1, count: 1 },
                });
              }}
            >
              <option value="">不补读</option>
              {role.readers
                .filter((k) => mr || k !== "file")
                .map((k) => (
                  <option value={k} key={k}>
                    {readers[k]}
                  </option>
                ))}
            </NativeSelect>
          </label>
          {x &&
            (x.kind === "external" ? (
              <>
                <label>
                  已核验工具
                  <NativeSelect
                    value={x.key}
                    onChange={(e) =>
                      set({ ...v, extra: { ...x, key: e.target.value } })
                    }
                  >
                    <option value="">请选择</option>
                    {catalog.trusted.map((t) => (
                      <option key={t.ref.key} value={t.ref.key}>
                        {t.ref.label} · {t.ref.name} · {t.ref.key.slice(0, 8)}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
                <pre>
                  {catalog.trusted.find((t) => t.ref.key === x.key)?.ref.schema}
                </pre>
                <label>
                  参数 JSON
                  <textarea
                    value={v.args}
                    onChange={(e) => set({ ...v, args: e.target.value })}
                  />
                </label>
              </>
            ) : (
              <>
                {x.kind === "local" && (
                  <label>
                    登记项目
                    <NativeSelect
                      value={x.repo}
                      onChange={(e) =>
                        set({ ...v, extra: { ...x, repo: e.target.value } })
                      }
                    >
                      <option value="">请选择</option>
                      {catalog.repos.map((r) => (
                        <option value={r.id} key={r.id}>
                          {r.name} · {r.id.slice(0, 6)}
                        </option>
                      ))}
                    </NativeSelect>
                  </label>
                )}
                <label>
                  相对文件路径
                  <input
                    value={x.path}
                    onChange={(e) =>
                      set({ ...v, extra: { ...x, path: e.target.value } })
                    }
                  />
                </label>
                <div className="review-row">
                  {(["line", "count"] as const).map((k) => (
                    <label key={k}>
                      {k === "line" ? "起始行" : "行数（最多 100）"}
                      <input
                        type="number"
                        min="1"
                        value={x[k]}
                        onChange={(e) =>
                          set({
                            ...v,
                            extra: { ...x, [k]: Number(e.target.value) },
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
              </>
            ))}
        </>
      )}
    </>
  );
}
