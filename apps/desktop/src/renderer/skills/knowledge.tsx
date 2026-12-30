import { SearchInput } from "../shared/search-input";
import { NativeSelect } from "../shared/native-select";
import { useState, useEffect } from "react";
import {
  type KnowledgeReplies,
  type KnowledgeSource,
  type ReviewRole,
  type LibraryScope,
  type MemoryView,
  type MemoryCandidate,
  type Passage,
  type TaskFiles,
  type ReviewSession,
} from "@orbit/protocol";
import { reason } from "../connections/auth";
const { call } = window.hub;
type Index = KnowledgeReplies["knowledgeIndex"];
type Run = (fn: () => Promise<void>) => Promise<void>;
export type ReadingDraft = { scope: LibraryScope; files: TaskFiles };
export const blankReading: ReadingDraft = {
  scope: { recall: true, directions: [], picks: [] },
  files: [],
};
/** 同名工作区要同时显示类别和身份片段。 */
function Project({
  index,
  value,
  select,
}: {
  index: Index;
  value: string;
  select: (v: string) => void;
}) {
  return (
    <label>
      资料项目
      <NativeSelect
        aria-label="资料项目"
        value={value}
        onChange={(e) => select(e.target.value)}
      >
        <option value="">不绑定项目</option>
        {index.projects.map((p) => (
          <option key={p.key} value={p.key}>
            {p.kind} · {p.name} · {p.key.slice(0, 8)}
          </option>
        ))}
      </NativeSelect>
    </label>
  );
}
/** 来源和路径过滤先于全文检索，变更过滤条件时清空旧结果。 */
function Finder({
  project,
  items,
  run,
  pick,
  label,
}: {
  project: string;
  items: KnowledgeSource[];
  run: Run;
  pick: (r: Passage) => void;
  label: string;
}) {
  const [query, set] = useState(""),
    [source, choose] = useState(""),
    [path, filter] = useState(""),
    [offset, page] = useState(0);
  const [data, show] = useState<KnowledgeReplies["knowledgeSearch"]>();
  /** 同一次检索只展示当前页的版本片段。 */
  function search(n: number) {
    void run(async () => {
      show(undefined);
      const result = await call({
        op: "knowledgeSearch",
        project,
        query,
        source: source || undefined,
        path,
        offset: n,
      });
      show(result);
      page(n);
    });
  }
  return (
    <section>
      <div className="review-row" onChange={() => show(undefined)}>
        <NativeSelect
          aria-label="知识来源筛选"
          value={source}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">全部授权来源</option>
          {items.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · {s.id.slice(0, 6)}
            </option>
          ))}
        </NativeSelect>
        <SearchInput
          aria-label="相对路径筛选"
          placeholder="相对路径"
          value={path}
          onChange={(e) => filter(e.target.value)}
        />
        <SearchInput
          aria-label="知识全文"
          placeholder="正文或文件名"
          value={query}
          onChange={(e) => set(e.target.value)}
        />
        <button className="btn" onClick={() => search(0)}>
          检索资料
        </button>
      </div>
      {data && (
        <>
          <p>命中 {data.total} 个片段</p>
          {data.issues.map((x, i) => (
            <p key={i} role="alert">
              {x}
            </p>
          ))}
          {data.matches.map((p) => (
            <details key={JSON.stringify(p.ref)}>
              <summary>
                {p.name} / {p.ref.path} · L{p.ref.line}–{p.ref.end} ·{" "}
                {p.ref.hash.slice(0, 10)}
              </summary>
              <small>
                {new Date(p.updated).toLocaleString()} · 来源 {p.ref.source} v
                {p.ref.revision}
              </small>
              <pre>{p.text}</pre>
              <button className="btn" onClick={() => pick(p)}>
                {label}
              </button>
            </details>
          ))}
          {offset > 0 && (
            <button className="btn" onClick={() => search(offset - 40)}>
              上一页
            </button>
          )}
          {offset + 40 < data.total && (
            <button className="btn" onClick={() => search(offset + 40)}>
              下一页
            </button>
          )}
        </>
      )}
    </section>
  );
}
/** 知识管理和任务分配共用项目编号，不从名称或文件夹猜测项目。 */
export function KnowledgeCenter({
  index,
  role,
  refresh,
  run,
}: {
  index: Index;
  role: ReviewRole;
  refresh: () => Promise<void>;
  run: Run;
}) {
  const [project, pick] = useState(""),
    [target, select] = useState("user");
  const [linked, link] = useState<Passage>();
  const items = index.sources.filter((s) => s.project === project);
  /** 只有本人重新选择目录后才修复来源。 */
  function bind(s?: KnowledgeSource) {
    void run(async () => {
      const result = await call({
        op: "knowledgeBind",
        project,
        replace: s ? { id: s.id, revision: s.revision } : undefined,
      });
      if (result) {
        link(undefined);
        await refresh();
      }
    });
  }
  return (
    <>
      <strong>项目知识</strong>
      <Project
        index={index}
        value={project}
        select={(v) => {
          pick(v);
          select(v || "user");
          link(undefined);
        }}
      />
      <small>
        资料按项目编号隔离。只选择专用 Markdown、TXT
        目录，本次授权随引擎关闭而失效。目录移动或重启后请修复。
      </small>
      {project && (
        <button className="btn" onClick={() => bind()}>
          授权知识目录
        </button>
      )}
      {index.sources
        .filter(
          (s) =>
            s.project === project ||
            !index.projects.some((p) => p.key === s.project),
        )
        .map((s) => (
          <div className="review-row" key={s.id}>
            <span>
              {s.name} · {s.id.slice(0, 6)} v{s.revision} ·{" "}
              {s.active ? "已授权" : "待修复"}
            </span>
            {project === s.project && (
              <button className="btn" onClick={() => bind(s)}>
                修复目录
              </button>
            )}
            <button
              className="btn"
              onClick={() =>
                void run(async () => {
                  await call({
                    op: "knowledgeRevoke",
                    id: s.id,
                    revision: s.revision,
                  });
                  link(undefined);
                  await refresh();
                })
              }
            >
              撤销目录
            </button>
          </div>
        ))}
      {project && (
        <Finder
          key={project + JSON.stringify(items)}
          project={project}
          items={items}
          run={run}
          pick={(p) => {
            link(p);
            select(project);
          }}
          label="作为项目记忆依据"
        />
      )}
      <strong>长期记忆</strong>
      <label>
        记忆范围
        <NativeSelect
          value={target}
          onChange={(e) => {
            link(undefined);
            select(e.target.value);
          }}
        >
          {project && <option value={project}>当前项目</option>}
          <option value={"role:" + role.id}>
            角色 · {role.name} · {role.id.slice(0, 6)}
          </option>
          <option value="user">本人全局</option>
          {index.orphaned.map((k) => (
            <option key={k} value={k}>
              已失效 · {k.slice(0, 12)} · 仅供清理
            </option>
          ))}
        </NativeSelect>
      </label>
      {index.blocked.map((b) => (
        <div key={b.id}>
          清理失败，已禁用 · {b.id}
          <button
            className="btn"
            onClick={() =>
              void run(async () => {
                await call({
                  op: "memoryChange",
                  id: b.id,
                  revision: b.revision,
                  action: "删除",
                });
                await refresh();
              })
            }
          >
            重试删除
          </button>
        </div>
      ))}
      <Memories
        key={
          target + JSON.stringify(linked?.ref) + JSON.stringify(index.sources)
        }
        scope={target}
        orphaned={index.orphaned.includes(target)}
        linked={linked}
        clear={() => link(undefined)}
        run={run}
        refresh={refresh}
      />
    </>
  );
}
/** 按需查询已保存的历史、待发箱和需求依赖，换版本后销毁旧结果。 */
function MemoryImpact({ item }: { item: MemoryView }) {
  const [expanded,open]=useState(false);
  const [result,show]=useState<KnowledgeReplies["memoryImpact"]>();
  const [error,fail]=useState("");
  useEffect(()=>{
    if(!expanded)return;
    let live=true;
    show(undefined);
    fail("");
    void call({op:"memoryImpact",scope:item.scope,id:item.id,revision:item.revision}).then(
      value=>{if(live)show(value)},
      e=>{if(live)fail(reason(e))}
    );
    return ()=>{live=false;};
  },[expanded,item.scope,item.id,item.revision]);
  return <details className="memory-impact" open={expanded} onToggle={event=>open(event.currentTarget.open)}>
    <summary>受影响的引用</summary>
    {expanded&&(error?<p role="alert">{error}</p>:!result?<p role="status">正在核对引用…</p>:<>
      <p>评审任务 {item.uses.length} 项 · 需求讨论 {result.demands} 轮（已失效 {result.invalidated} 轮）</p>
      {result.chats.length?result.chats.map((r,index)=><p key={index}>
        {r.queue?"待发箱":"对话历史"} · {r.name}（{r.thread.slice(0,8)}） · {r.count} 处 · {r.current?"当前版本":"已失效，需重新选择"}
      </p>):<p>本机对话历史和待发箱未找到引用。</p>}
      <small>纠错、撤销或过期后，旧引用在发送时会被拦截，纠错候选须重新确认。已发送的副本不会被撤回。未提交的其他窗口草稿不计入此处。</small>
    </>)}
  </details>;
}

/** 不从模型答复自动提取或跨范围复制。纠错创建新候选，须再次确认。 */
export function Memories({
  scope,
  linked,
  clear,
  run,
  refresh,
  orphaned,
}: {
  scope: string;
  orphaned: boolean;
  linked?: Passage;
  clear: () => void;
  run: Run;
  refresh: () => Promise<void>;
}) {
  const [rows, list] = useState<MemoryView[]>([]),
    [failure, error] = useState("");
  const [topic, title] = useState(""),
    [text, write] = useState(""),
    [origin, cite] = useState(linked?.ref.path.slice(-120) ?? ""),
    [date, expire] = useState("");
  const [kind, type] = useState<MemoryCandidate["kind"]>("事实"),
    [hard, lock] = useState(false),
    [old, edit] = useState<MemoryView>();
  const project = scope !== "user" && !scope.startsWith("role:");
  useEffect(() => {
    let alive = true;
    call({ op: "memoryList", scope })
      .then((r) => {
        if (alive) list(r);
      })
      .catch((e) => {
        if (alive) error(reason(e));
      });
    return () => {
      alive = false;
    };
  }, [scope]);
  /** 发生故障也重新查询，确保禁用状态和重试入口立即可见。 */
  async function reload() {
    list(await call({ op: "memoryList", scope }));
    await refresh();
  }
  /** 只对看到的版本操作，保护并行编辑。 */
  function change(
    item: MemoryView,
    action: "确认" | "拒绝" | "撤销" | "过期" | "删除",
  ) {
    void run(async () => {
      try {
        await call({
          op: "memoryChange",
          id: item.id,
          revision: item.revision,
          action,
        });
      } finally {
        if (old?.id === item.id) reset();
        await reload();
      }
    });
  }
  /** 清除已保存或退出的候选内容。 */
  function reset() {
    edit(undefined);
    title("");
    write("");
    cite("");
    expire("");
    lock(false);
    clear();
  }
  return (
    <>
      {failure && <p role="alert">{failure}</p>}
      {!orphaned && (
        <section className="review-pane">
          <small>
            候选经本人确认后生效。项目事实请保留在项目范围，避免写入全局。
          </small>
          {linked && (
            <div>
              绑定 {linked.ref.path} · L{linked.ref.line}–{linked.ref.end}{" "}
              <button className="btn" onClick={clear}>
                取消依据
              </button>
            </div>
          )}
          <label>
            记忆主题
            <input
              value={topic}
              disabled={!!old}
              onChange={(e) => title(e.target.value)}
              maxLength={60}
            />
          </label>
          <label>
            类型
            <NativeSelect
              value={kind}
              disabled={!!old}
              onChange={(e) => type(e.target.value as MemoryCandidate["kind"])}
            >
              {["事实", "偏好", "推断"].map((k) => (
                <option key={k}>{k}</option>
              ))}
            </NativeSelect>
          </label>
          <label>
            记忆内容
            <textarea
              value={text}
              maxLength={2048}
              onChange={(e) => write(e.target.value)}
            />
          </label>
          <label>
            依据说明
            <input
              value={origin}
              maxLength={120}
              onChange={(e) => cite(e.target.value)}
            />
          </label>
          <label>
            有效期至
            <input
              type="datetime-local"
              value={date}
              onChange={(e) => expire(e.target.value)}
            />
            留空为长期
          </label>
          {project && (
            <label>
              <input
                type="checkbox"
                disabled={!!old}
                checked={hard}
                onChange={(e) => lock(e.target.checked)}
              />
              项目硬约束 · 冲突时暂停
            </label>
          )}
          <div className="review-row">
            <button
              className="btn primary"
              disabled={!text.trim() || !topic.trim() || !origin.trim()}
              onClick={() =>
                void run(async () => {
                  const values = {
                    text,
                    origin,
                    expires: date ? new Date(date).getTime() : null,
                    link: linked?.ref,
                  };
                  if (old)
                    await call({
                      op: "memoryCorrect",
                      id: old.id,
                      revision: old.revision,
                      ...values,
                    });
                  else
                    await call({
                      op: "memoryPropose",
                      data: { scope, kind, topic, hard, ...values },
                    });
                  reset();
                  await reload();
                })
              }
            >
              {old ? "保存纠错候选" : "添加候选"}
            </button>
            {old && (
              <button className="btn" onClick={reset}>
                取消纠错
              </button>
            )}
          </div>
        </section>
      )}
      {rows.filter(r=>r.scope===scope).map((r) => (
        <section key={r.id}>
          <strong>
            {r.topic} · {r.kind} v{r.revision} · {r.state}
            {r.hard ? " · 硬约束" : ""}
          </strong>
          {r.reason && r.reason !== r.state && <p role="alert">{r.reason}</p>}
          <pre>{r.text}</pre>
          <p>
            {r.origins.join("、")} ·{" "}
            {r.expires
              ? new Date(r.expires).toLocaleString() + " 到期"
              : "长期"}
            {r.confirmed
              ? " · 本人确认 " + new Date(r.confirmed).toLocaleString()
              : ""}
            {r.replaces ? " · 替代 v" + r.replaces : ""}
          </p>
          {r.link && (
            <p>
              来源 {r.link.path} · L{r.link.line} · {r.link.hash.slice(0, 10)}
            </p>
          )}
          <small>
            {r.scope==="user"?"个人":r.scope.startsWith("role:")?"角色 "+r.scope.slice(5,13):"项目 "+r.scope.slice(0,8)}
            {" · "}{r.id} · 引用任务 {r.uses.join("、") || "无"}
          </small>
          {!orphaned&&<MemoryImpact key={r.id+":"+r.revision} item={r}/>}
          <div className="review-row">
            {!orphaned && (
              <>
                {r.state === "候选" && (
                  <>
                    <button className="btn" onClick={() => change(r, "确认")}>
                      确认记忆
                    </button>
                    <button className="btn" onClick={() => change(r, "拒绝")}>
                      拒绝
                    </button>
                  </>
                )}
                {r.state === "已确认" && (
                  <button className="btn" onClick={() => change(r, "撤销")}>
                    撤销记忆
                  </button>
                )}
                <button
                  className="btn"
                  onClick={() => {
                    edit(r);
                    title(r.topic);
                    write(r.text);
                    type(r.kind);
                    cite(linked?.ref.path.slice(-120) ?? "");
                    lock(r.hard);
                    expire(
                      r.expires
                        ? new Date(
                            r.expires -
                              new Date(r.expires).getTimezoneOffset() * 60000,
                          )
                            .toISOString()
                            .slice(0, 16)
                        : "",
                    );
                  }}
                >
                  纠错
                </button>
                <button className="btn" onClick={() => change(r, "过期")}>
                  标记过期
                </button>
              </>
            )}
            <details>
              <summary>删除记忆</summary>
              同时移除检索内容并使引用失效，离线备份无法同步擦除。
              <button className="btn" onClick={() => change(r, "删除")}>
                确认删除记忆
              </button>
            </details>
          </div>
        </section>
      ))}
    </>
  );
}
/** 保存前只记录选中的引用。附件原文随本次草稿单独保存。 */
export function ReadingPicker({
  value,
  set,
  index,
  run,
}: {
  value: ReadingDraft;
  set: (d: ReadingDraft) => void;
  index: Index;
  run: Run;
}) {
  const { scope, files } = value,
    { project, picks, directions } = scope;
  /** 切换项目时只保留当前任务的手工要求，不沿用项目引用。 */
  function update(change: Partial<LibraryScope>) {
    set({ ...value, scope: { ...scope, ...change } });
  }
  return (
    <section className="review-pane">
      <strong>知识、记忆与任务附件</strong>
      <Project
        index={index}
        value={project ?? ""}
        select={(v) => update({ project: v || undefined, picks: [] })}
      />
      {project && (
        <Finder
          key={project}
          project={project}
          items={index.sources.filter((s) => s.project === project)}
          run={run}
          label="选用片段"
          pick={({ ref }) => {
            if (
              !picks.some((p) => JSON.stringify(p.ref) === JSON.stringify(ref))
            )
              update({ picks: [...picks, { ref, required: false }] });
          }}
        />
      )}
      {picks.map((p, i) => (
        <div className="review-row" key={i}>
          {p.ref.path} · L{p.ref.line}–{p.ref.end}
          <label>
            <input
              type="checkbox"
              checked={p.required}
              onChange={(e) =>
                update({
                  picks: picks.map((v) =>
                    v === p ? { ...v, required: e.target.checked } : v,
                  ),
                })
              }
            />
            必需片段
          </label>
          <button
            className="btn"
            onClick={() => update({ picks: picks.filter((v) => v !== p) })}
          >
            移除片段
          </button>
        </div>
      ))}
      <label>
        <input
          type="checkbox"
          checked={scope.recall}
          onChange={(e) => update({ recall: e.target.checked })}
        />
        使用已确认的项目、角色和本人记忆
      </label>
      <small>项目硬约束始终生效。用相同主题填写本次要求，覆盖旧偏好。</small>
      {directions.map((d, i) => (
        <div className="review-row" key={i}>
          <input
            placeholder="本次要求主题"
            value={d.topic}
            onChange={(e) =>
              update({
                directions: directions.map((x) =>
                  x === d ? { ...x, topic: e.target.value } : x,
                ),
              })
            }
          />
          <input
            placeholder="本次要求内容"
            value={d.text}
            onChange={(e) =>
              update({
                directions: directions.map((x) =>
                  x === d ? { ...x, text: e.target.value } : x,
                ),
              })
            }
          />
          <button
            className="btn"
            onClick={() =>
              update({ directions: directions.filter((x) => x !== d) })
            }
          >
            移除要求
          </button>
        </div>
      ))}
      <button
        className="btn"
        onClick={() =>
          update({ directions: [...directions, { topic: "", text: "" }] })
        }
      >
        添加本次要求
      </button>
      <label>
        本任务文本附件
        <input
          type="file"
          accept=".txt,.md"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file)
              void run(async () => {
                if (file.size > 128000 || files.length >= 4)
                  throw Error("最多 4 个文本附件，每个最多 32000 字符");
                const text = new TextDecoder("utf-8", { fatal: true }).decode(
                  await file.arrayBuffer(),
                );
                if (text.length > 32000) throw Error("附件过长");
                set({
                  ...value,
                  files: [...files, { name: file.name, text, required: false }],
                });
              });
          }}
        />
      </label>
      {files.map((f, i) => (
        <details key={i}>
          <summary>
            {f.name} · {f.text.length} 字符
          </summary>
          <pre>{f.text}</pre>
          <label>
            <input
              type="checkbox"
              checked={f.required}
              onChange={(e) =>
                set({
                  ...value,
                  files: files.map((x) =>
                    x === f ? { ...x, required: e.target.checked } : x,
                  ),
                })
              }
            />
            必需附件
          </label>
          <button
            className="btn"
            onClick={() =>
              set({ ...value, files: files.filter((x) => x !== f) })
            }
          >
            移除附件
          </button>
        </details>
      ))}
    </section>
  );
}
/** 每项名称对应本轮清单中的稳定编号，仅允许取消可选来源。 */
export function ReadingHistory({
  s,
  omit,
  set,
  clean,
}: {
  s: ReviewSession;
  omit: string[];
  set: (ids: string[]) => void;
  clean: () => void;
}) {
  if (!s.reading) return null;
  return (
    <section className="review-pane">
      <strong>知识与记忆引用</strong>
      {s.reading.notes.map((n, i) => (
        <p key={i}>{n}</p>
      ))}
      {s.reading.refs.map((r) => (
        <label key={r.name}>
          {s.status === "待授权" && s.next === "model" && (
            <input
              type="checkbox"
              checked={!omit.includes(r.name)}
              disabled={r.required}
              onChange={(e) =>
                set(
                  e.target.checked
                    ? omit.filter((n) => n !== r.name)
                    : [...omit, r.name],
                )
              }
            />
          )}
          {r.name} · {r.kind} · {r.label}
          {r.line ? " L" + r.line + "–" + r.end : ""} ·{" "}
          {r.required ? "必需" : "可选"} · v{r.version.slice(0, 12)}
          <small>
            {r.scope.slice(0, 8)} · {new Date(r.updated).toLocaleString()} ·{" "}
            {r.id}
          </small>
        </label>
      ))}
      {s.reading.refs.some((r) => r.kind === "附件") && (
        <details>
          <summary>清理任务附件</summary>清理后旧引用失效，关联结果将移除。
          <button className="btn" onClick={clean}>
            确认清理附件
          </button>
        </details>
      )}
    </section>
  );
}
