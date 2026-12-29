import { useContext, useEffect, useState } from "react";
import { ClipboardList, FileText, Trash2 } from "lucide-react";
import {
  label,
  redact,
  briefKinds,
  seedFields,
  seedSections,
  seedWarnings,
  seedLimits,
  seedRequirements,
  reviseSeed,
  briefPrompt,
  appendReport,
  localDay,
  localBrief,
  triad,
  documentText,
  belongs,
  type BriefData,
  type TaskSeed,
  type BriefDraft,
  type BriefQuery,
  type SourceRef,
  type Material,
  type ChatChoice,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { BriefContext, type Editor, type StartBrief } from "./brief-context";
import { ModelConsent } from "../settings/models/model-consent";
import type { DevProps } from "../workspace/work-data";
import { reason } from "../connections/auth";
import "./briefs.css";
const { call } = window.hub;
/** 独立任务草稿不触发执行，保留对话来源与空缺字段。 */
function SeedEditor({ seed, close }: { seed: TaskSeed; close: () => void }) {
  const [x, set] = useState(seed),
    [error, fail] = useState("");
  const fields = seedFields,
    revisions = reviseSeed(x, seed),
    prior = seedRequirements(seed),
    rows = seedRequirements(revisions),
    keys = new Set(rows.map((r) => r.id)),
    warnings = seedWarnings(x),
    limits = seedLimits(x);
  return (
    <Sheet
      title="任务草稿"
      wide
      close={close}
      dirty={x !== seed}
      foot={
        <button
          className="btn primary"
          onClick={() =>
            void call({ op: "taskSeed", data: x }).then(close, (e) =>
              fail(reason(e)),
            )
          }
        >
          保存任务草稿
        </button>
      }
    >
      <div className="desk-form dev-form">
        <p>
          保存本机草稿和脱敏对照材料。不会执行步骤、继承授权或发送材料。每条验收条件独占一行，换行拆项，合并请改写为一行。
        </p>
        {x.original !== undefined && (
          <details>
            <summary>对照原文 · {seedSections(x.original).length} 段</summary>
            <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {x.original
                .split(/\r?\n/)
                .map((s, i) => i + 1 + "　" + s)
                .join("\n")}
            </pre>
          </details>
        )}
        {fields.map(([k, name]) => (
          <label key={k}>
            {name}
            <textarea
              aria-label={name}
              rows={3}
              value={x[k] ?? ""}
              onChange={(e) => set({ ...x, [k]: e.target.value })}
              placeholder="待补充"
            />
          </label>
        ))}
        <p>
          待补充{" "}
          {fields
            .filter(([k]) => !x[k]?.trim())
            .map(([, n]) => n)
            .join("、") || "无空白字段，仍需核对覆盖范围"}
        </p>
        <details open={rows.length > 0 && rows.length < 10}>
          <summary>验收对照 · {rows.length} 条</summary>
          {rows.slice(0, 100).map((r) => (
            <p key={r.id}>
              {r.id} ·{" "}
              {r.origin
                ? "原文第 " + r.origin + " 行"
                : "手工第 " + r.line + " 行"}
              {!prior.some((p) => p.id === r.id) ? " · 新增" : ""}　{r.text}
            </p>
          ))}
          {prior
            .filter((r) => !keys.has(r.id))
            .slice(0, 100)
            .map((r) => (
              <p className="warn" key={r.id}>
                {r.id} · 移除或改写　{r.text}
              </p>
            ))}
          {(rows.length > 100 || prior.length > 100) && (
            <p>对照区仅列前 100 项，全文保留在上方。</p>
          )}
        </details>
        {limits.map((v) => (
          <p className="warn" key={v}>
            {v}。可先保存草稿。
          </p>
        ))}
        {!!warnings.length && (
          <p className="warn">
            {warnings.slice(0, 8).join("。")}。请补充处理说明后转计划。
          </p>
        )}
        <label>
          处理说明
          <textarea
            aria-label="处理说明"
            maxLength={4000}
            placeholder="记录未归类材料、拆分或改写的原因"
            value={x.review ?? ""}
            onChange={(e) => set({ ...x, review: e.target.value })}
          />
        </label>
        {error && <div className="warn">{error}</div>}
      </div>
    </Sheet>
  );
}
/** 请求材料只以实际读取的范围为准。 */
function initialQuery(start: StartBrief): BriefQuery {
  if (start.draft) return start.draft.query;
  const from = new Date(),
    to = new Date();
  from.setHours(0, 0, 0, 0);
  to.setHours(24, 0, 0, 0);
  if (
    start.kind === "周报" ||
    start.kind === "研发统计" ||
    start.kind === "发布说明"
  )
    from.setDate(from.getDate() - 6);
  return {
    kind: start.kind,
    from: from.getTime(),
    to: to.getTime(),
    space: start.space,
    identity: start.identity,
    build: start.build,
    change: start.change,
    runs: start.kind === "发布说明" ? [] : undefined,
  };
}
/** 根据来源比较版本，保留草稿结论同时标出过期内容。 */
function versionWarning(source: SourceRef, props: DevProps) {
  if (!source.version) return false;
  if (source.kind === "原单")
    return (
      props.state.checklist?.find((x) => x.identity === source.id)?.sha !==
      source.version
    );
  if (source.kind === "仓库")
    return (
      props.data.repos.find((x) => x.id === source.id)?.sha !== source.version
    );
  return false;
}
/** 按来源定位回业务记录。原单只传已登记编号，外链由引擎核对。 */
function openSource(source: SourceRef, props: DevProps) {
  const { state, go, act, follow } = props;
  switch (source.kind) {
    case "原单":
      return follow(source.id);
    case "变化":
      return act(() =>
        call({
          op: "open",
          id: source.id,
          key: source.key || "",
          change: true,
        }),
      );
    case "任务":
      return act(() =>
        call({ op: "workOpen", id: source.id, task: source.key }),
      );
    case "仓库":
      return go(9, undefined, source.id);
    case "需求":
      return go(7, undefined, source.id);
    case "构建":
      return [...state.builds, ...(state.followedBuilds ?? [])].some(
        (b) => b.id === source.id,
      )
        ? go(6, undefined, source.id)
        : act(() => call({ op: "briefBuildOpen", id: source.id }));
    case "对话":
      return go(3, undefined, source.id);
    case "运行":
      return go(
        14,
        undefined,
        source.id + (source.key ? "/" + source.key : ""),
      );
    case "草稿":
      return go(10, undefined, source.id);
  }
}
/** 同一草稿分开保存本机事实、手动编辑结果和独立模型会话。 */
function BriefEditor({
  start,
  props,
  close,
}: {
  start: StartBrief;
  props: DevProps;
  close: () => void;
}) {
  const [q, query] = useState(() => initialQuery(start)),
    [result, load] = useState<BriefData>(),
    [selected, choose] = useState<number[]>([]),
    [revision, refresh] = useState(0);
  const [notes, note] = useState(""),
    [error, fail] = useState(""),
    [notice, say] = useState(""),
    [preview, show] = useState(false),
    [busy, setBusy] = useState(false);
  const [draft, set] = useState<BriefDraft>(
    () =>
      start.draft ?? {
        id: crypto.randomUUID(),
        title: q.kind + " · " + localDay(),
        query: q,
        text: "",
        sections: q.kind === "Bug 分析" ? ["", "", ""] : [],
        sources: [],
        updated: 0,
      },
  );
  const [dirty, changed] = useState(false),
    [answer, reply] = useState("");
  const report = q.kind === "日报" || q.kind === "周报",
    release = q.kind === "发布说明",
    stats = q.kind === "研发统计",
    filtered = report || release || stats;
  const group = props.data.spaces.find((x) => x.id === q.space);
  const builds = props.state.builds.filter(
    (b) => b.time >= q.from && b.time < q.to && (!group || belongs(group, b)),
  );
  const materials = result?.items ?? [];
  const chosen = materials.filter((_, i) => selected.includes(i));
  const hand: Material[] = [
    ...(notes.trim() ? [{ label: "本人补充", text: redact(notes) }] : []),
    ...(result?.gaps.length
      ? [{ label: "证据缺口", text: result.gaps.join("\n") }]
      : []),
  ];
  const prompt = briefPrompt(q.kind, [
    ...chosen,
    ...hand,
    ...(release ? [{ label: "目标版本", text: q.release || "未指定" }] : []),
  ]);
  const ready =
    !release ||
    !!(q.release?.trim() && chosen.some((x) => x.source?.kind === "构建"));
  const stale = [
    ...draft.sources,
    ...chosen.flatMap((x) => (x.source ? [x.source] : [])),
  ].some((s) => versionWarning(s, props));
  useEffect(() => {
    let live = true;
    fail("");
    load(undefined);
    choose([]);
    void call({ op: "briefFacts", query: q }).then(
      (data) => {
        if (!live) return;
        const all = [...data.items, ...(start.materials ?? [])];
        load({ ...data, items: all });
        choose(all.flatMap((m, i) => (m.private || m.owner ? [] : [i])));
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [q, revision, start]);
  /** 编辑正文后不会被材料更新或迟到的模型回复覆盖。 */
  function update(next: Partial<BriefDraft>) {
    set((x) => ({ ...x, ...next }));
    changed(true);
    say("");
  }
  /** 按选中的材料生成本地文本；再次整理时保留已有内容。 */
  function generate() {
    if (!result) return;
    if (report) {
      const next = appendReport(draft, q, chosen, result.gaps, notes);
      if (!next) return say("所选记录已收录，没有新增材料");
      update(next);
      note("");
      return;
    }
    const text = localBrief(q, chosen, result.gaps, notes);
    const sources = chosen.flatMap((x) => (x.source ? [x.source] : []));
    update({
      query: q,
      text: [draft.text, text].filter(Boolean).join("\n\n"),
      sources: [
        ...new Map(
          [...draft.sources, ...sources].map((x) => [JSON.stringify(x), x]),
        ).values(),
      ],
    });
    note("");
  }
  /** 只有确认后的脱敏文本进入新会话。 */
  async function send(choice: ChatChoice, text: string) {
    const id = await call({
      op: "chatSendPreview",
      choice,
      text,
    });
    update({
      thread: id,
      query: q,
      sources: [
        ...draft.sources,
        ...chosen.flatMap((x) => (x.source ? [x.source] : [])),
      ],
    });
    reply("");
    say("会话已创建，可读取回复后再采纳。");
  }
  /** 只采纳该次独立发送的第一轮，不把后续聊天自动拼入草稿。 */
  async function checkReply() {
    if (!draft.thread) return;
    const turn = (await call({ op: "chatRead", id: draft.thread })).turns[0];
    if (!turn || turn.status !== "已完成") {
      say(turn?.status || "等待生成");
      return;
    }
    reply(redact(turn.reply));
    say("已读取模型草稿，请核对原始证据。");
  }
  /** 保存后保留关联编号，编辑期间有变化时由引擎阻止覆盖。 */
  async function save() {
    if (notes.trim()) throw new Error("请先将补充材料整理到正文或清空补充栏");
    const saved = await call({ op: "briefSave", data: draft });
    set(saved);
    changed(false);
    say("已保存到本机");
  }
  /** 所有可失败操作在当前窗口展示安全的错误信息。 */
  async function act(f: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    fail("");
    try {
      await f();
    } catch (e) {
      fail(reason(e));
    } finally {
      setBusy(false);
    }
  }
  /** 查看来源前保护现有正文，不因导航丢弃用户输入。 */
  function visit(source: SourceRef) {
    if (dirty || notes) {
      fail("请先保存草稿，再查看来源");
      return;
    }
    if (
      source.kind === "原单" &&
      !props.state.checklist?.some((x) => x.identity === source.id)
    ) {
      fail("该原单已不在当前清单");
      return;
    }
    close();
    openSource(source, props);
  }
  /** 用户确认后应用建议，Bug 三栏各自独立，原有文字始终保留。 */
  function adopt() {
    const parts = triad.map((key, i) =>
      answer
        .split("【" + key + "】")[1]
        ?.split("【" + triad[i + 1] + "】")[0]
        ?.trim(),
    );
    if (q.kind === "Bug 分析" && parts.every(Boolean))
      update({
        sections: draft.sections.map((x, i) =>
          [x, parts[i]].filter(Boolean).join("\n"),
        ),
      });
    else update({ text: draft.text + "\n\n## 模型建议（待核实）\n" + answer });
    reply("");
  }
  return (
    <Sheet
      wide
      title={q.kind + " · 材料与草稿"}
      close={close}
      dirty={dirty || !!notes}
      foot={
        <>
          <button
            className="btn"
            disabled={busy}
            onClick={() =>
              act(async () => {
                await navigator.clipboard.writeText(documentText(draft));
                say("已复制正文");
              })
            }
          >
            复制
          </button>
          <button
            className="btn"
            disabled={busy}
            onClick={() =>
              act(async () => {
                if (
                  await call({ op: "briefExport", text: documentText(draft) })
                )
                  say("已导出 Markdown");
              })
            }
          >
            导出
          </button>
          <button
            className="btn primary"
            disabled={busy}
            onClick={() => act(save)}
          >
            保存草稿
          </button>
        </>
      }
    >
      <div className="desk-form dev-form brief">
        {filtered && (
          <>
            <div className="dev-pair">
              {(["from", "to"] as const).map((k) => (
                <label key={k}>
                  {k === "from" ? "开始日" : "结束日"}
                  <input
                    type="date"
                    value={localDay(q[k] - (k === "to" ? 1 : 0))}
                    onChange={(e) => {
                      if (!e.target.value) return;
                      const d = new Date(e.target.value + "T00:00:00");
                      if (k === "to") d.setDate(d.getDate() + 1);
                      query({
                        ...q,
                        [k]: d.getTime(),
                        runs: release ? [] : undefined,
                      });
                    }}
                  />
                </label>
              ))}
            </div>
            <NativeSelect
              aria-label="统计需求"
              value={q.space || ""}
              onChange={(e) =>
                query({
                  ...q,
                  space: e.target.value || undefined,
                  commits: false,
                  runs: release ? [] : undefined,
                })
              }
            >
              <option value="">所有需求</option>
              {props.data.spaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.number} · {s.name} / {s.product}
                </option>
              ))}
            </NativeSelect>
            {report && q.space && (
              <label>
                <input
                  type="checkbox"
                  checked={!!q.commits}
                  onChange={(e) => query({ ...q, commits: e.target.checked })}
                />
                读取关联仓库当前分支中匹配本机 Git 邮箱的提交
              </label>
            )}
            {release && (
              <>
                <label>
                  目标版本
                  <input
                    value={q.release ?? ""}
                    onChange={(e) => query({ ...q, release: e.target.value })}
                  />
                </label>
                <div className="dev-choices">
                  {builds.map((b) => (
                    <label key={b.id}>
                      <input
                        type="checkbox"
                        checked={q.runs?.includes(b.id)}
                        onChange={(e) =>
                          query({
                            ...q,
                            runs: e.target.checked
                              ? [...(q.runs ?? []), b.id]
                              : q.runs?.filter((id) => id !== b.id),
                          })
                        }
                      />
                      {b.job.join("/")} #{b.number} · {b.status} ·{" "}
                      {label(b.time)}
                    </label>
                  ))}
                </div>
              </>
            )}
          </>
        )}
        {(stats || report) && (
          <p className="note">
            本机从 0.8
            开始记录明确的跟进、举证、复核、驳回、重跑和签收。旧记录和试跑不补算，系统动作单列，不推算工时。
          </p>
        )}
        {report && (
          <div className="desk-actions">
            {(["本人", "系统"] as const).map((owner) => (
              <button
                className="btn"
                key={owner}
                onClick={() =>
                  choose([
                    ...new Set([
                      ...selected,
                      ...materials.flatMap((m, i) =>
                        m.owner === owner ? [i] : [],
                      ),
                    ]),
                  ])
                }
              >
                选入{owner}记录 ·{" "}
                {materials.filter((x) => x.owner === owner).length}
              </button>
            ))}
            <span>默认不勾选，重复追加会跳过已收录材料。</span>
          </div>
        )}
        {!!result?.stats?.length && (
          <div className="brief-stats">
            {result.stats.map((x) => (
              <div key={x.name}>
                {x.name}
                <strong>{x.value}</strong>
                <small>{x.hint}</small>
              </div>
            ))}
          </div>
        )}
        <div className="dev-row">
          <span>
            <b>
              本机材料 · 已选 {selected.length} / {materials.length}
            </b>
          </span>
          <button
            className="link"
            onClick={() => choose(materials.map((_, i) => i))}
          >
            全选
          </button>
          <button className="link" onClick={() => choose([])}>
            清空
          </button>
          <button className="link" onClick={() => refresh((x) => x + 1)}>
            刷新材料
          </button>
        </div>
        {stale && (
          <p className="warn">关联版本已变化或不可见，旧结论需要重新核对。</p>
        )}
        {!!result?.gaps.length && (
          <div className="warn">{result.gaps.join("。")}</div>
        )}
        <div className="dev-choices brief-sources">
          {materials.map((m, i) => (
            <div key={i} className="dev-row">
              <label>
                <input
                  type="checkbox"
                  checked={selected.includes(i)}
                  onChange={(e) =>
                    choose(
                      e.target.checked
                        ? [...selected, i]
                        : selected.filter((x) => x !== i),
                    )
                  }
                />
                <span>
                  {m.label}
                  {m.recordId &&
                    draft.included?.includes(m.recordId) &&
                    " · 已收录"}
                  {m.time ? " · " + label(m.time) : ""}
                  <small>
                    {m.group} {m.text}
                  </small>
                </span>
              </label>
              {m.source && (
                <button className="link" onClick={() => visit(m.source!)}>
                  来源
                </button>
              )}
            </div>
          ))}
        </div>
        <label>
          {q.kind === "Bug 分析"
            ? "补充复现步骤、期望、实际和已核实变更"
            : "补充材料（仅整理后写入正文）"}
          <textarea
            value={notes}
            onChange={(e) => note(e.target.value)}
            placeholder="仅填可核实的信息，会议与工时由本人确认"
          />
        </label>
        <div className="desk-actions">
          <button
            className="btn primary"
            disabled={!result || !ready}
            onClick={generate}
          >
            {draft.text ? "追加本地记录" : "生成本地草稿"}
          </button>
          <button
            className="btn"
            disabled={!ready || !result || (!chosen.length && !notes)}
            onClick={() => show(true)}
          >
            预览外发材料
          </button>
          {draft.thread && (
            <>
              <button className="link" onClick={() => act(checkReply)}>
                读取模型回复
              </button>
              <button
                className="link"
                onClick={() => visit({ kind: "对话", id: draft.thread! })}
              >
                查看会话
              </button>
            </>
          )}
        </div>
        <p className="note">
          私有差异、参数和日志默认不勾选。仅所选材料与补充、缺口和任务说明用于预览，正文不会自动外发。
        </p>
        {answer && (
          <>
            <pre>{answer}</pre>
            <button className="btn" onClick={adopt}>
              采纳并追加
            </button>
          </>
        )}
        <label>
          草稿标题
          <input
            value={draft.title}
            onChange={(e) => update({ title: e.target.value })}
          />
        </label>
        <label>
          正文
          <textarea
            rows={10}
            aria-label="正文"
            value={draft.text}
            onChange={(e) => update({ text: e.target.value })}
          />
        </label>
        {draft.sections.map((value, i) => (
          <label key={i}>
            【{triad[i]}】
            <textarea
              value={value}
              onChange={(e) =>
                update({
                  sections: draft.sections.map((t, n) =>
                    i === n ? e.target.value : t,
                  ),
                })
              }
            />
          </label>
        ))}
        {!!draft.sources.length && (
          <details>
            <summary>草稿来源 · {draft.sources.length}</summary>
            {draft.sources.map((x, i) => (
              <button key={i} className="widebtn" onClick={() => visit(x)}>
                {i + 1}. {x.kind} · {x.version || x.key || x.id.slice(0, 8)}
              </button>
            ))}
          </details>
        )}
        {notice && <p role="status">{notice}</p>}
        {error && (
          <div role="alert" className="warn">
            {error}
          </div>
        )}
      </div>
      {preview && (
        <ModelConsent text={prompt} close={() => show(false)} send={send} />
      )}
    </Sheet>
  );
}
/** 通过统一弹层从业务页面进入，不替换调用方页面与未提交的预设。 */
export function Editing({
  editor,
  props,
  close,
}: {
  editor: Editor;
  props: DevProps;
  close: () => void;
}) {
  return "seed" in editor ? (
    <SeedEditor seed={editor.seed} close={close} />
  ) : (
    <BriefEditor start={editor} props={props} close={close} />
  );
}
/** 研发助手保留独立草稿和任务计划；删除只影响选中的本机文档。 */
export function AssistantPage(props: DevProps) {
  const open = useContext(BriefContext);
  const [rows, set] = useState<BriefDraft[]>([]),
    [seeds, list] = useState<TaskSeed[]>([]),
    [readingSeed, reading] = useState(false),
    [remove, ask] = useState<{ id: string; seed: boolean }>(),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    void Promise.all([
      call({ op: "briefList" }),
      call({ op: "taskSeeds" }),
    ]).then(
      ([drafts, tasks]) => {
        if (live) {
          set(drafts);
          list(tasks);
        }
      },
      (e) => fail(reason(e)),
    );
    return () => {
      live = false;
    };
  }, [props.state]);
  /** 保存回执可能先于列表刷新。按编号取当前版本，再决定留在编辑器还是进入编排。 */
  async function openLatestSeed(
    button: HTMLButtonElement,
    id: string,
    action: "编辑" | "转计划" | "拆解",
  ) {
    if (readingSeed) return;
    reading(true);
    fail("");
    try {
      const [seed] = await call({ op: "taskSeeds", id });
      // 读取期间若切换了模块或已进入其他编辑器，不再打断新的动作。
      if (!button.isConnected || document.querySelector("dialog[open]")) return;
      if (!seed) return fail("任务草稿已移除，请刷新后重新选择");
      const suggest = action === "拆解";
      if (
        action === "编辑" ||
        (suggest ? seedLimits(seed, 0, 0) : seedLimits(seed)).length ||
        (seedWarnings(seed).length && !seed.review?.trim())
      )
        return open({ seed });
      props.go(12, undefined, (suggest ? "suggest-seed:" : "seed:") + seed.id);
    } catch (e) {
      fail(reason(e));
    } finally {
      reading(false);
    }
  }
  return (
    <div className="dev-page">
      <section className="dev-card">
        <h3>从本机记录开始</h3>
        <p className="note">
          先选择材料并编辑。只有核对接收方后点确认发送，才会新建模型对话。
        </p>
        <div className="desk-actions">
          {briefKinds.map((kind) => (
            <button
              className="btn"
              key={kind}
              onClick={() => {
                if (kind === "MR 评审" || kind === "Bug 分析")
                  return props.go(8);
                if (kind === "构建排障")
                  return props.go(6, undefined, "failed");
                if (kind === "需求进度") return props.go(7);
                open({ kind });
              }}
            >
              <FileText size={14} />
              {kind}
            </button>
          ))}
        </div>
        <p className="note">
          MR、Bug 从单据「跟进」进入，排障从构建详情进入，需求进度从需求页进入。
        </p>
      </section>
      <section className="dev-card">
        <h3>本机草稿 · {rows.length}</h3>
        {rows.map((x) => (
          <div className="dev-row" key={x.id}>
            <span>
              <b>{x.title}</b>
              <small>
                {label(x.updated)} · {x.sources.length} 项来源{" "}
                {props.target === x.id ? " · 当前定位" : ""}{" "}
                {x.sources.some((v) => versionWarning(v, props))
                  ? "· 版本待复核"
                  : ""}
              </small>
            </span>
            <button
              className="link"
              onClick={() => open({ kind: x.query.kind, draft: x })}
            >
              打开草稿
            </button>
            <button
              className="link"
              aria-label="删除草稿"
              onClick={() => ask({ id: x.id, seed: false })}
            >
              <Trash2 size={15} />
            </button>
          </div>
        ))}
        {!rows.length && <p className="note">尚未保存草稿。</p>}
      </section>
      <section className="dev-card">
        <div className="dev-row">
          <span>
            <b>任务草稿 · {seeds.length}</b>
          </span>
          <button
            className="btn"
            onClick={() =>
              open({
                seed: {
                  id: crypto.randomUUID(),
                  goal: "",
                  scope: "",
                  inputs: "",
                  output: "",
                  criteria: "",
                  time: Date.now(),
                },
              })
            }
          >
            <ClipboardList size={14} />
            新建任务草稿
          </button>
        </div>
        {seeds.map((seed) => (
          <div className="dev-row" key={seed.id}>
            <span>
              {seed.goal.slice(0, 140) || "目标待补充"}
              <small>{label(seed.time)} · 未执行</small>
            </span>
            <button
              className="btn"
              disabled={readingSeed}
              onClick={(e) =>
                void openLatestSeed(e.currentTarget, seed.id, "转计划")
              }
            >
              转为编排计划
            </button>
            <button
              className="link"
              disabled={readingSeed}
              onClick={(e) =>
                void openLatestSeed(e.currentTarget, seed.id, "拆解")
              }
            >
              审阅拆解建议
            </button>
            {seed.thread && (
              <button
                className="link"
                onClick={() => props.go(3, undefined, seed.thread)}
              >
                原对话
              </button>
            )}
            <button
              className="link"
              disabled={readingSeed}
              onClick={(e) =>
                void openLatestSeed(e.currentTarget, seed.id, "编辑")
              }
            >
              编辑
            </button>
            <button
              className="link"
              aria-label="删除任务草稿"
              onClick={() => ask({ id: seed.id, seed: true })}
            >
              <Trash2 size={15} />
            </button>
          </div>
        ))}
      </section>
      {remove && (
        <Sheet
          center
          title="删除本机草稿"
          close={() => ask(undefined)}
          foot={
            <button
              className="btn danger"
              onClick={() =>
                void call({
                  op: remove.seed ? "seedRemove" : "briefRemove",
                  id: remove.id,
                }).then(
                  () => ask(undefined),
                  (e) => fail(reason(e)),
                )
              }
            >
              确认删除
            </button>
          }
        >
          源对话和业务记录继续保留。
        </Sheet>
      )}
      {error && <p className="warn">{error}</p>}
    </div>
  );
}
