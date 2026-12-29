import { SearchInput } from "./search-input";
import {TraceLink} from "./demand-trace";
import {
  Center,
  Mounts,
  ScopePicker,
  readers,
  type Catalog,
  type Scope,
} from "./capabilities";
import { refOf } from "../../../../packages/protocol/src";
import {
  KnowledgeCenter,
  ReadingPicker,
  ReadingHistory,
  blankReading,
  type ReadingDraft,
} from "./knowledge";
import type { KnowledgeReplies } from "../../../../packages/protocol/src";
import { useState, useEffect, useRef } from "react";
import {
  redact,
  activeTemplate,
  reviewText,
  type LocalTemplate,
  reviewSamples,
  type ChatTurn,
  type ReviewRequest,
  type ReviewReplies,
  type ReviewRole,
  type ReviewField,
  type ReviewDraft,
  type ReviewDetail,
  type ReviewPreview,
} from "../../../../packages/protocol/src";
import { NativeSelect, Sheet } from "./components";
import { reason } from "./auth";
import type {ReviewScope} from "../../../../packages/protocol/src";
import "./reviews.css";

type Entry = {
  source: ReviewDraft["source"];
  id?: string;
  history?: boolean;
  capabilities?: boolean;
  identity?: string;
  turns?: ChatTurn[];
  // 只转交已展示的评审结论，评审证据、访问权限与角色凭据留在评审中心。
  publish?:(text:string)=>boolean;
  separate?:boolean;
};
type Control = Extract<ReviewRequest, { op: "reviewControl" }>["action"];
const { call } = window.hub;
const fields: Record<ReviewField, string> = {
  version: "项目与版本",
  diff: "文件差异",
  discussion: "讨论",
  ...readers,
};
const channel = "orbit:review";
/** 三个业务入口只打开编辑器，不签发权限。 */
export function openReviews(entry: Entry) {
  window.dispatchEvent(new CustomEvent(channel, { detail: entry }));
}
/** 保持打开的编辑器，外部跳转不会覆盖草稿。 */
export function ReviewCenter() {
  const [entry, set] = useState<Entry>();
  useEffect(() => {
    /** 通知只打开历史，不能触发运行。 */
    function open(e: Event) {
      set((old) => old ?? (e as CustomEvent<Entry>).detail);
    }
    window.addEventListener(channel, open);
    return () => window.removeEventListener(channel, open);
  }, []);
  return entry ? <Editor entry={entry} close={() => set(undefined)} /> : null;
}
/** 导出仅保留经过脱敏的名称、职责和能力，不带模型及运行数据。 */
function portable(role: ReviewRole) {
  /** 共享预览另行移除本地绝对路径与站点地址。 */
  const clean = (value: string) =>
    redact(value).replace(
      /(?:https?:\/\/|[a-z]:[\\/]|~?\/|\\\\)[^\s，。]*/gi,
      "[隐藏路径]",
    );
  return JSON.stringify(
    {
      name: clean(role.name),
      instruction: clean(role.instruction),
      fields: role.fields,
    },
    null,
    2,
  );
}
/** 通过唯一任务编号和修订号防止双击或历史视图重复启动。 */
function Editor({ entry, close }: { entry: Entry; close: () => void }) {
  const [knowledge, setKnowledge] =
      useState<KnowledgeReplies["knowledgeIndex"]>(),
    [reading, chooseReading] = useState<ReadingDraft>(blankReading),
    [hidden, hide] = useState<string[]>([]);
  const [catalog, update] = useState<Catalog>(),
    [scope, setScope] = useState<Scope>({});
  const [index, list] = useState<ReviewReplies["reviewList"]>(),
    [detail, show] = useState<ReviewDetail>(),
    [preview, confirm] = useState<ReviewPreview>();
  const [role, edit] = useState<ReviewRole>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false),
    lock = useRef(false);
  const [view, go] = useState(
      entry.capabilities
        ? "能力中心"
        : entry.id
          ? "详情"
          : entry.history
            ? "任务"
            : "分配",
    ),
    [text, note] = useState(""),
    [transfer, exchange] = useState("");
  const [goal, aim] = useState("检查筛选后是否回第一页"),
    [input, add] = useState(""),
    [mode, change] = useState<ReviewDraft["mode"]>("受控执行");
  const [offline, trial] = useState(!entry.identity),
    [target, pick] = useState(entry.identity ?? ""),
    [sample, choose] = useState<(typeof reviewSamples)[number]>("分页缺陷");
  const [discussion, expand] = useState(false),
    [excluded, omit] = useState<ReviewField[]>([]),
    [filter, search] = useState("");
  const [dirty, mark] = useState(false);
  const s = detail?.session,
    latest = index?.roles.find((x) => x.id === role?.id);
  const [reviewScope,setReviewScope]=useState<ReviewScope>();
  // 从具体 MR 进入时保留显式目标，普通分配默认仅列设置页选定的实例。
  const eligible=index?.targets.filter(t=>entry.identity===t.identity||!reviewScope||
    (reviewScope.provider==="GitLab"&&(!reviewScope.instance||reviewScope.instance===t.host)))??[];
  const selected = eligible.find((x) => x.identity === target);
  const [templates, setTemplates] = useState<LocalTemplate[]>([]);
  const [applied, apply] = useState("");
  const saved = activeTemplate(templates, selected?.projectKey);
  const template = saved?.value.kind === "review" ? saved.value : undefined;
  const chosenRole = index?.roles.find(
    (r) => r.id === template?.role?.id && r.version === template.role.version,
  );
  const material = [applied, input].filter(Boolean).join("\n\n");
  // 目标变更时清空模板文字，避免项目专属要求被带到另一项评审。
  useEffect(() => {
    apply("");
  }, [target, selected?.projectKey]);
  const sources =
    entry.turns
      ?.flatMap((t) => [
        t.input.text,
        t.reply,
        ...t.input.files.filter((f) => f.type === "text" && !f.mention && !f.slot).map((f) => f.data),
      ])
      .filter(Boolean) ?? [];
  /** 仅本地回读，不生成新预览。 */
  async function read(id: string) {
    const result = await call({ op: "reviewRead", id });
    show(result);
    hide(result.session.withheld ?? []);
    go("详情");
    confirm(undefined);
    // 补读结果默认留在本地，每轮都需主动选择外发。
    omit(
      result.session.next === "model"
        ? result.session.proofs
            .filter(
              (p) =>
                p.field === "local" ||
                p.field === "external" ||
                p.field === "file" ||
                result.session.excluded.includes(p.field),
            )
            .map((p) => p.field)
        : [],
    );
    note("");
    mark(false);
  }
  /** 操作期间保留取消通道，异常只展示受控提示。 */
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    wait(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(reason(e));
    } finally {
      wait(false);
      lock.current = false;
    }
  }
  /** 刷新版本历史和独立任务列表。 */
  async function refresh() {
    const result = await call({ op: "reviewList" });
    setReviewScope(await call({op:"reviewScope"}));
    list(result);
    setTemplates(await call({ op: "templates", kind: "review" }));
    update(await call({ op: "capIndex" }));
    setKnowledge(await call({ op: "knowledgeIndex" }));
    edit((r) => r ?? result.roles[0]);
  }
  useEffect(() => {
    void run(async () => {
      await refresh();
      if (entry.id) await read(entry.id);
    });
  }, []);
  useEffect(() => {
    if (!s || view !== "详情" || (!busy && s.status !== "执行中")) return;
    let valid = true;
    const timer = setInterval(
      () =>
        void call({ op: "reviewRead", id: s.id })
          .then((d) => {
            if (valid)
              show((old) =>
                old && old.session.revision > d.session.revision ? old : d,
              );
          })
          .catch(() => {}),
      500,
    );
    return () => {
      valid = false;
      clearInterval(timer);
    };
  }, [s?.id, s?.status, busy, view]);
  /** 只保存已编辑字段，新修订不会改变历史任务。 */
  function save(copy: boolean) {
    if (!role) return;
    const { name, instruction, fields, choice } = role;
    void run(async () => {
      const r = await call({
        op: "reviewRole",
        id: copy ? undefined : role.id,
        base: copy ? 0 : latest!.version,
        profile: {
          name,
          instruction,
          fields,
          mounts: role.mounts,
          knowledge: copy ? false : role.knowledge,
          readers: copy ? [] : role.readers,
          choice: copy ? null : choice,
        },
      });
      edit(r);
      await refresh();
      mark(false);
      exchange("");
    });
  }
  /** 本人从当前状态单步操作。 */
  function control(action: Control) {
    if (!s) return;
    const command = {
      op: "reviewControl",
      id: s.id,
      revision: s.revision,
      action,
      text,
    } as const;
    if (action === "cancel" && busy) {
      void call(command).catch((e) => fail(reason(e)));
      return;
    }
    void run(async () => {
      await call(command);
      await read(s.id);
    });
  }
  /** 每次只审批眼前这一版投影，改选必须重新预览。 */
  function decide(approve: boolean) {
    if (!s || !preview) return;
    void run(async () => {
      confirm(undefined);
      await call({
        op: "reviewDecision",
        id: s.id,
        revision: s.revision,
        preview: preview.preview,
        approve,
      });
      await read(s.id);
    });
  }
  const match =
    role &&
    index?.roles.find((x) => x.id === role.id && x.version === role.version);
  const bound =
    role?.choice &&
    index?.choices.find(
      (c) =>
        c.providerId === role.choice?.providerId &&
        c.protocol === role.choice.protocol &&
        c.host === role.choice.host &&
        c.model === role.choice.model &&
        c.effort === role.choice.effort,
    );
  const altered = JSON.stringify(role) !== JSON.stringify(match);
  return (
    <Sheet
      title="智能体任务 · 只读评审"
      center
      wide
      close={close}
      dirty={dirty}
    >
      <div
        className="review-pane"
        onChange={() => {
          if (view !== "任务" && view !== "能力中心") mark(true);
        }}
      >
        <div className="review-row">
          {[
            "分配",
            "角色",
            "能力中心",
            "知识与记忆",
            "任务",
            ...(s ? ["详情"] : []),
          ].map((x) => (
            <button
              key={x}
              className={"btn " + (x === view ? "primary" : "")}
              disabled={busy}
              onClick={() => {
                if (x === "详情" && s?.reading && view !== "详情") {
                  void run(() => read(s.id));
                  return;
                }
                go(x);
                fail("");
                confirm(undefined);
                if (x === "任务" || x === "知识与记忆") void run(refresh);
              }}
            >
              {x}
            </button>
          ))}
        </div>
        {view === "能力中心" && catalog && (
          <Center catalog={catalog} run={run} refresh={refresh} />
        )}
        {view === "知识与记忆" && role && knowledge && (
          <KnowledgeCenter
            role={role}
            index={knowledge}
            run={run}
            refresh={refresh}
          />
        )}
        {error && <p role="alert">{error}</p>}
        {index && role && (view === "角色" || view === "分配") && (
          <>
            <label>
              角色修订
              <NativeSelect
                value={role.id + role.version}
                onChange={(e) => {
                  edit(
                    index.roles.find(
                      (r) => r.id + r.version === e.target.value,
                    ),
                  );
                  exchange("");
                  expand(false);
                  setScope({});
                  chooseReading(blankReading);
                }}
              >
                {index.roles.map((r) => (
                  <option key={r.id + r.version} value={r.id + r.version}>
                    {r.name} · v{r.version} · {r.id.slice(0, 6)}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <small>
              {bound
                ? bound.host + " · " + bound.model + " · auto"
                : "模型待绑定。可先保存草稿、生成计划或用合成样本离线试跑。"}
            </small>
            {view === "角色" ? (
              <>
                <label>
                  名称
                  <input
                    value={role.name}
                    onChange={(e) => edit({ ...role, name: e.target.value })}
                  />
                </label>
                <label>
                  职责与交付要求
                  <textarea
                    value={role.instruction}
                    onChange={(e) =>
                      edit({ ...role, instruction: e.target.value })
                    }
                  />
                </label>
                <label>
                  行动模型
                  <NativeSelect
                    value={bound ? index.choices.indexOf(bound) : -1}
                    onChange={(e) =>
                      edit({
                        ...role,
                        choice: index.choices[Number(e.target.value)] ?? null,
                      })
                    }
                  >
                    <option value={-1}>待绑定</option>
                    {index.choices.map((c, i) => (
                      <option key={i} value={i}>
                        {c.model} · {c.host} · {c.providerId.slice(0, 8)}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
                <small>
                  只列已验证组合。Codex 经 ChatGPT
                  外发，网络协议当前仅开放回环测试。技能仅加载说明及选择的资源，命令关闭。
                </small>
                <div className="review-row">
                  {(["version", "diff", "discussion"] as const).map((f) => (
                    <label key={f}>
                      <input
                        type="checkbox"
                        checked={role.fields.includes(f)}
                        onChange={(e) =>
                          edit({
                            ...role,
                            fields: e.target.checked
                              ? [...role.fields, f]
                              : role.fields.filter((x) => x !== f),
                          })
                        }
                      />
                      {fields[f]}
                    </label>
                  ))}
                </div>
                {catalog && (
                  <Mounts role={role} edit={edit} catalog={catalog} />
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={!!role.knowledge}
                    onChange={(e) => {
                      edit({ ...role, knowledge: e.target.checked });
                      chooseReading(blankReading);
                    }}
                  />
                  允许选择知识、记忆和任务附件
                </label>
                {latest && (
                  <details>
                    <summary>对比最新版本 v{latest.version}</summary>
                    {(
                      [
                        "name",
                        "instruction",
                        "fields",
                        "choice",
                        "mounts",
                        "readers",
                        "knowledge",
                      ] as const
                    ).map((k) => (
                      <p key={k}>
                        {k} ·{" "}
                        {JSON.stringify(latest[k]) === JSON.stringify(role[k])
                          ? "相同"
                          : JSON.stringify(latest[k]) +
                            " → " +
                            JSON.stringify(role[k])}
                      </p>
                    ))}
                  </details>
                )}
                <div className="review-row">
                  <button
                    className="btn primary"
                    disabled={busy}
                    onClick={() => save(false)}
                  >
                    {latest?.version === role.version
                      ? "保存新修订"
                      : "另存为最新修订"}
                  </button>
                  <button className="btn" onClick={() => save(true)}>
                    复制角色
                  </button>
                  <button
                    className="btn"
                    onClick={() => exchange(portable(role))}
                  >
                    预览脱敏导出
                  </button>
                </div>
                <label>
                  共享配置 · 导出前请人工检查正文，移除项目资料
                  <textarea
                    value={transfer}
                    placeholder="复制脱敏配置，或粘贴配置以新身份导入"
                    onChange={(e) => exchange(e.target.value)}
                  />
                </label>
                <button
                  className="btn"
                  disabled={!transfer}
                  onClick={() =>
                    void run(async () => {
                      edit(
                        await call({
                          op: "reviewImport",
                          data: JSON.parse(transfer),
                        }),
                      );
                      await refresh();
                      exchange("");
                      mark(false);
                    })
                  }
                >
                  导入为新角色
                </button>
              </>
            ) : (
              <>
                <label>
                  任务目标
                  <input value={goal} onChange={(e) => aim(e.target.value)} />
                </label>
                <div className="review-row">
                  <label>
                    模式
                    <NativeSelect
                      value={mode}
                      onChange={(e) => change(e.target.value as typeof mode)}
                    >
                      {["受控执行", "计划", "咨询"].map((m) => (
                        <option key={m}>{m}</option>
                      ))}
                    </NativeSelect>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={offline}
                      onChange={(e) => {
                        trial(e.target.checked);
                        if (e.target.checked) pick("");
                      }}
                    />
                    本机试运行 · 不联网
                  </label>
                </div>
                <label>
                  评审目标
                  <NativeSelect
                    value={target}
                    disabled={offline}
                    onChange={(e) => pick(e.target.value)}
                  >
                    <option value="">合成样本</option>
                    {eligible.map((t) => (
                      <option value={t.identity} key={t.identity}>
                        {t.host} · {t.account} · {t.repo} · {t.key}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
                {!offline&&!entry.identity&&reviewScope&&<small>{reviewScope.provider} · {reviewScope.instance||"全部实例"}{!eligible.length?" · 暂无可用目标，可在代码审查设置切换":""}</small>}
                {target ? (
                  <small>
                    {selected
                      ? selected.branch + " · " + selected.sha
                      : "目标不完整，请重新同步清单"}
                  </small>
                ) : (
                  <label>
                    样本
                    <NativeSelect
                      value={sample}
                      onChange={(e) => choose(e.target.value as typeof sample)}
                    >
                      {reviewSamples.map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </NativeSelect>
                  </label>
                )}
                {mode === "咨询" ? (
                  <small>只分析下方输入和目标标识，不读取 MR。</small>
                ) : (
                  <div className="review-row">
                    必查版本与全部差异
                    <label>
                      <input
                        type="checkbox"
                        checked={discussion}
                        disabled={!role.fields.includes("discussion")}
                        onChange={(e) => expand(e.target.checked)}
                      />
                      允许按需请求讨论
                    </label>
                  </div>
                )}
                {template && (
                  <div className="pref-detail">
                    <strong>{saved?.scope === "default" ? "默认评审模板" : "项目评审模板"}</strong>
                    <p>
                      {chosenRole
                        ? chosenRole.name + " · v" + chosenRole.version
                        : template.role
                          ? "原角色修订不可用"
                          : "沿用当前角色"}
                    </p>
                    {applied ? (
                      <label>
                        本次评审要求
                        <textarea
                          aria-label="本次评审要求"
                          value={applied}
                          maxLength={3000}
                          onChange={(e) => apply(e.target.value)}
                        />
                        <button className="btn" onClick={() => apply("")}>
                          移除本次要求
                        </button>
                      </label>
                    ) : (
                      <>
                        <pre>{reviewText(template)}</pre>
                        <button
                          className="btn"
                          disabled={busy || altered || (!!template.role && !chosenRole)}
                          onClick={() => {
                            // 切换角色时不继承旧角色的技能、附加读取范围和知识文件。
                            if (
                              chosenRole &&
                              (chosenRole.id !== role.id || chosenRole.version !== role.version)
                            ) {
                              edit(chosenRole);
                              exchange("");
                              expand(false);
                              setScope({});
                              chooseReading(blankReading);
                            }
                            apply(reviewText(template));
                            mark(true);
                          }}
                        >
                          套用评审模板
                        </button>
                      </>
                    )}
                  </div>
                )}
                {!!sources.length && (
                  <details>
                    <summary>从本次对话逐项选入 · 默认不携带</summary>
                    {sources.map((v, i) => (
                      <p key={i}>
                        <button
                          className="link"
                          onClick={() => {
                            add(input + "\n" + v);
                            mark(true);
                          }}
                        >
                          加入
                        </button>{" "}
                        {v.slice(0, 100)}
                      </p>
                    ))}
                  </details>
                )}
                <label>
                  补充材料
                  <textarea
                    value={input}
                    maxLength={8192}
                    onChange={(e) => add(e.target.value)}
                  />
                </label>
                {catalog && (
                  <ScopePicker
                    role={role}
                    catalog={catalog}
                    value={scope}
                    set={setScope}
                    online={!offline && mode !== "咨询"}
                    mr={!!target}
                  />
                )}
                {role.knowledge && knowledge && (
                  <ReadingPicker
                    index={knowledge}
                    value={reading}
                    set={chooseReading}
                    run={run}
                  />
                )}
                {altered && <p>请先保存角色修订。</p>}
                {material.length > 8192 && (
                  <p role="alert">评审要求与补充材料总计不能超过 8192 字。</p>
                )}
                <button
                  disabled={busy || altered || !goal.trim() || material.length > 8192}
                  className="btn primary"
                  onClick={() =>
                    void run(async () => {
                      const extra =
                        offline || mode === "咨询" ? undefined : scope.extra;
                      const data: ReviewDraft = {
                        library: role.knowledge ? reading.scope : undefined,
                        allow:
                          scope.allow ??
                          (role.mounts ?? [])
                            .filter((m) => m.policy !== "禁止")
                            .map(refOf),
                        ban: scope.ban,
                        stack: scope.stack,
                        extra:
                          extra?.kind === "external"
                            ? { ...extra, args: JSON.parse(scope.args ?? "{}") }
                            : extra,
                        source: entry.source,
                        role: role.id,
                        version: role.version,
                        goal,
                        input: material,
                        mode,
                        target: target ? { identity: target } : { sample },
                        offline,
                        fields:
                          mode === "咨询"
                            ? []
                            : discussion
                              ? ["version", "diff", "discussion"]
                              : ["version", "diff"],
                      };
                      await read(
                        await call({
                          op: "reviewDraft",
                          files: role.knowledge ? reading.files : undefined,
                          id: crypto.randomUUID(),
                          data,
                        }),
                      );
                      chooseReading(blankReading);
                    })
                  }
                >
                  保存任务草稿
                </button>
              </>
            )}
          </>
        )}

        {view === "任务" && index && (
          <>
            <SearchInput
              aria-label="筛选评审任务"
              placeholder="搜索项目、目标、来源或状态"
              value={filter}
              onChange={(e) => search(e.target.value)}
            />
            {!index.tasks.length && <small>暂无评审任务</small>}
            {index.tasks
              .filter((t) =>
                [t.goal, t.repo, t.status, t.source].join(" ").includes(filter),
              )
              .sort(
                (a, b) =>
                  Number(b.status.startsWith("待")) -
                  Number(a.status.startsWith("待")),
              )
              .map((t) => (
                <button
                  className="review-item"
                  key={t.id}
                  onClick={() => void run(() => read(t.id))}
                >
                  <b>
                    {t.status} · {t.goal}
                  </b>
                  <small>
                    {t.repo} · {t.source} · {t.next} · {t.reason}
                  </small>
                </button>
              ))}
          </>
        )}
        {view === "详情" && s && detail && (
          <>
            <TraceLink key={s.id} run={s.id} mode="智能体" close={close}/>
            <b>
              {s.status} · {s.draft.goal}
            </b>
            <small>
              {s.role.name} v{s.role.version} · {s.draft.mode} ·{" "}
              {s.draft.offline
                ? "本机演练"
                : (s.role.choice?.model ?? "未绑定")}{" "}
              · {s.draft.source}
            </small>
            <p>
              {s.target.host} · {s.target.account} · {s.target.repo} ·{" "}
              {s.target.key.split(":")[0]} !{s.target.key.split(":")[1]} →{" "}
              {s.target.branch} · {s.target.sha}
            </p>
            <p>
              范围 ·{" "}
              {s.draft.fields.map((f) => fields[f]).join("、") || "仅咨询"}　
              {s.reason}
            </p>
            <ReadingHistory
              s={s}
              omit={hidden}
              set={(ids) => {
                confirm(undefined);
                hide(ids);
              }}
              clean={() =>
                void run(async () => {
                  await call({ op: "knowledgeClean", task: s.id });
                  await read(s.id);
                })
              }
            />
            {s.extraReceipt && (
              <details>
                <summary>补读回执 · {s.extraReceipt.receiver}</summary>
                <pre>{JSON.stringify(s.extraReceipt, null, 2)}</pre>
              </details>
            )}
            {s.draft.extra && (
              <pre>
                {fields[s.draft.extra.kind]} · {JSON.stringify(s.draft.extra)}
              </pre>
            )}
            {!!s.role.mounts?.length && (
              <section>
                <strong>技能选择与使用</strong>
                <p>
                  {detail.unconfirmedSkills?.length
                    ? "另有 " +
                      detail.unconfirmedSkills.length +
                      " 轮已进入发送流程，未采纳回执，无法确认实收。"
                    : ""}
                  已用于 {s.skillActions?.length ?? 0} 轮
                  {s.draft.offline ? "本机演练" : "模型请求"} · 脚本未执行
                </p>
                {s.selection?.loaded.map((r) => (
                  <p key={r.id}>
                    {r.required ? "必选" : "自动"} · {r.name} · {r.source} v
                    {r.version} · {r.hash} ·{" "}
                    {r.resources.join("、") || "仅正文"}
                  </p>
                ))}
                {s.contexts.some((ctx) =>
                  ctx.omitted.includes("optionalSkills"),
                ) && <p>部分轮次因上下文不足省略自动技能，详见动作记录。</p>}
                {s.selection?.skipped.map((x, i) => (
                  <p key={i}>未选 · {x}</p>
                ))}
                <details>
                  <summary>任务允许范围与动作记录</summary>
                  <pre>
                    {JSON.stringify(
                      {
                        mounts: s.role.mounts,
                        allow: s.draft.allow,
                        ban: s.draft.ban,
                        stack: s.draft.stack,
                        actions: s.skillActions,
                        unconfirmed: detail.unconfirmedSkills,
                      },
                      null,
                      2,
                    )}
                  </pre>
                </details>
              </section>
            )}
            {s.draft.input && (
              <details>
                <summary>已选材料</summary>
                <pre>{s.draft.input}</pre>
              </details>
            )}
            {s.status === "草稿" && (
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => control("plan")}
              >
                生成计划
              </button>
            )}
            {s.status === "待确认计划" && (
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => control("start")}
              >
                {s.draft.offline ? "确认并离线试跑" : "确认计划并启动"}
              </button>
            )}
            <button
              className="link"
              onClick={() => {
                edit(s.role);
                chooseReading(blankReading);
                setScope({
                  allow: s.draft.allow,
                  ban: s.draft.ban,
                  stack: s.draft.stack,
                });
                aim(s.draft.goal);
                change(s.draft.mode);
                apply("");
                add(s.draft.input);
                trial(s.draft.offline);
                expand(s.draft.fields.includes("discussion"));
                if ("sample" in s.draft.target) {
                  choose(s.draft.target.sample);
                  pick("");
                } else pick(s.draft.target.identity);
                go("分配");
                void run(refresh);
              }}
            >
              调整计划或重新取证 · 另建草稿
            </button>
            {s.proofs.map((p) => (
              <details key={p.field}>
                <summary>
                  {fields[p.field]} · {p.coverage} · {p.reason}
                </summary>
                <small>{p.sha}</small>
                {p.items.map((i) => (
                  <pre key={i.ref}>
                    {i.ref} · {i.path}
                    {"\n"}
                    {i.text}
                  </pre>
                ))}
              </details>
            ))}
            {s.status === "待授权" && (
              <>
                <b>
                  下一步 ·{" "}
                  {s.next === "model"
                    ? "发送给模型"
                    : s.next === "verify"
                      ? "复查版本"
                      : fields[s.next]}
                </b>
                {s.next === "model" &&
                  s.proofs.map((p) => (
                    <label key={p.field}>
                      <input
                        type="checkbox"
                        checked={!excluded.includes(p.field)}
                        onChange={(e) => {
                          confirm(undefined);
                          omit(
                            e.target.checked
                              ? excluded.filter((k) => k !== p.field)
                              : [...excluded, p.field],
                          );
                        }}
                      />
                      发送{fields[p.field]}
                    </label>
                  ))}
                <div className="review-row">
                  <button
                    className="btn primary"
                    disabled={busy}
                    onClick={() =>
                      void run(async () =>
                        confirm(
                          await call({
                            op: "reviewPreview",
                            id: s.id,
                            revision: s.revision,
                            exclude: excluded,
                            omit: s.next === "model" ? hidden : [],
                          }),
                        ),
                      )
                    }
                  >
                    预览本次操作
                  </button>
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() => control("pause")}
                  >
                    暂停
                  </button>
                </div>
                {preview && (
                  <>
                    <b>接收方 · {preview.receiver}</b>
                    {preview.context && (
                      <small>
                        输入估算含预留开销 {preview.context.used} /{" "}
                        {preview.context.tokenLimit} · 预留输出{" "}
                        {preview.context.reserved} · 省略{" "}
                        {preview.context.omitted
                          .map((name) =>
                            name.startsWith("kb")
                              ? name +
                                (hidden.includes(name)
                                  ? "（本人取消）"
                                  : "（预算不足或重复）")
                              : name,
                          )
                          .join("、") || "无"}{" "}
                        · 费用未知
                      </small>
                    )}
                    {preview.fields.map((f) => (
                      <pre key={f.name}>
                        {f.name === "rules" ? "" : f.name + "="}
                        {f.value}
                      </pre>
                    ))}
                    <div className="review-row">
                      <button
                        className="btn primary"
                        disabled={busy}
                        onClick={() => decide(true)}
                      >
                        仅批准本次
                      </button>
                      <button
                        className="btn"
                        disabled={busy}
                        onClick={() => decide(false)}
                      >
                        拒绝本次
                      </button>
                    </div>
                  </>
                )}
              </>
            )}
            {s.status === "执行中" && (
              <p>接收进度 · {detail.stream ?? 0} 字符</p>
            )}
            {s.answer && (
              <section>
                <b>
                  {s.draft.mode === "咨询"
                    ? "咨询结果"
                    : s.answer.issues.length
                      ? s.answer.gaps.length
                        ? "部分范围发现风险 · 仍待验证"
                        : "业务不通过 · 静态风险"
                      : s.answer.gaps.length
                        ? "证据不足 · 待验证"
                        : "本次范围未发现问题"}{" "}
                  · {s.decision ?? "待本人复核"}
                </b>
                {entry.publish && <button className="btn" onClick={()=>{
                  const a=s.answer!;
                  const text=[a.summary,...a.issues.map(i=>i.kind+" · "+i.reason+"\n影响 · "+i.impact+"\n建议 · "+i.fix),...a.gaps.map(g=>"待验证 · "+g)].join("\n\n");
                  if(entry.publish?.(text))close()
                }}>{entry.separate?"在独立审查聊天中打开":"在当前聊天中查看"}</button>}
                <p>{s.answer.summary}</p>
                {s.answer.issues.map((i, n) => (
                  <p key={n}>
                    {i.kind} ·{" "}
                    {i.refs
                      .map(
                        (ref) =>
                          ref +
                          " " +
                          s.proofs
                            .flatMap((p) => p.items)
                            .find((x) => x.ref === ref)?.path,
                      )
                      .join("、")}
                    <br />
                    {i.reason}
                    <br />
                    影响 · {i.impact}
                    <br />
                    建议 · {i.fix}
                  </p>
                ))}
                {s.answer.gaps.map((v, i) => (
                  <p key={i}>待验证 · {v}</p>
                ))}
                <small>静态检查，不更新 GitLab，不触发构建。</small>
              </section>
            )}
            {s.attempt &&
              !["已完成", "已取消", "已超期"].includes(s.status) && (
                <>
                  {s.status !== "执行中" && (
                    <textarea
                      placeholder="本人补充、接管、核实或复核说明"
                      value={text}
                      onChange={(e) => note(e.target.value)}
                    />
                  )}
                  <div className="review-row">
                    {s.status === "已暂停" && (
                      <button className="btn" onClick={() => control("resume")}>
                        恢复
                      </button>
                    )}
                    {s.status === "待输入" && (
                      <button className="btn" onClick={() => control("input")}>
                        提交补充
                      </button>
                    )}
                    {s.status === "待复核" && (
                      <>
                        <button
                          className="btn primary"
                          onClick={() => control("accept")}
                        >
                          本人采纳
                        </button>
                        <button
                          className="btn"
                          onClick={() => control("return")}
                        >
                          退回
                        </button>
                      </>
                    )}
                    {s.status === "结果待核实" ? (
                      <button
                        className="btn"
                        onClick={() => control("resolve")}
                      >
                        已人工核实，放弃旧结果
                      </button>
                    ) : (
                      <>
                        {s.status !== "执行中" && (
                          <button
                            className="btn"
                            onClick={() => control("takeover")}
                          >
                            人工接管
                          </button>
                        )}
                        <button
                          className="btn"
                          onClick={() => control("cancel")}
                        >
                          取消任务
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            {s.notes.map((x, i) => (
              <p key={i}>{x}</p>
            ))}
            {detail.plan && (
              <details>
                <summary>
                  执行记录 · 计划 v{detail.plan.revision} · 剩余{" "}
                  {detail.checkpoint?.remaining.actions} 步
                </summary>
                <small>
                  任务 {s.id} · 尝试 {s.attempt?.attemptId}
                </small>
                <p>{s.trace.join(" → ")}</p>
                {s.contexts.map((c) => (
                  <p key={c.roundId}>
                    {c.used} 词元 · 来源 {c.included.join("、")} · 省略{" "}
                    {c.omitted.join("、") || "无"}
                  </p>
                ))}
                {detail.events.map((e) => (
                  <p key={e.sequence}>
                    {e.sequence} · {e.category} · {e.phase ?? e.state} ·{" "}
                    {e.elapsedMs ?? 0} ms{" "}
                    {e.usage
                      ? "输入 " +
                        e.usage.input +
                        " 输出 " +
                        e.usage.output +
                        " · 费用未知"
                      : e.category === "model"
                        ? "用量未知"
                        : ""}
                  </p>
                ))}
              </details>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
