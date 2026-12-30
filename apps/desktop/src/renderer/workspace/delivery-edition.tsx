import { useEffect, useState } from "react";
import {
  candidates,
  label,
  type DeliveryEdition,
  type DeliveryBuild,
  type DeliveryChoice,
  type DeliveryTree,
  type SpaceRecord,
  type Repository,
  type DemandReplies,
  type MRCandidate,
  type ChatThread,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { PageLoading } from "../shared/loading";
import { reason } from "../connections/auth";
import { EditionCheck } from "./delivery-check";
import "./delivery-edition.css";

const { call } = window.hub;
type Source = {
  space?: string;
  thread?: string;
  demand?: DeliveryChoice["demand"];
  version?: number;
};
type Catalog = {
  spaces: SpaceRecord[];
  repos: Repository[];
  threads: ChatThread[];
  boards: DemandReplies["demandIndex"];
  mrs: MRCandidate[];
};

/** 会话、需求节点和交付清单只传入真实来源标识，不从链接解析文件位置。 */
export function EditionButton(source: Source) {
  const [open, set] = useState(false);
  return (
    <>
      <button type="button" className="link" onClick={() => set(true)}>
        {source.version
          ? "查看清单 v" + source.version
          : source.space
            ? "固定交付版本"
            : "关联交付清单"}
      </button>
      {open &&
        (source.version && source.space ? (
          <EditionHistory
            space={source.space}
            latest={source.version}
            close={() => set(false)}
          />
        ) : (
          <EditionEditor source={source} close={() => set(false)} />
        ))}
    </>
  );
}

/** 历史只读当时的身份，按版本前后翻看不检查磁盘、不触发构建。 */
function EditionHistory({
  space,
  latest,
  close,
}: {
  space: string;
  latest: number;
  close: () => void;
}) {
  const [v, choose] = useState(latest),
    [view, display] = useState<DeliveryEdition>(),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    display(undefined);
    fail("");
    void call({ op: "deliveryRead", id: space, version: v }).then(
      (x) => {
        if (live && x) display(x);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [space, v]);
  return (
    <Sheet
      title="交付版本"
      close={close}
      wide
      foot={
        <>
          <button
            className="btn"
            disabled={v <= 1}
            onClick={() => choose(v - 1)}
          >
            上一版
          </button>
          <span>
            v{v} / {latest}
          </span>
          <button
            className="btn"
            disabled={v >= latest}
            onClick={() => choose(v + 1)}
          >
            下一版
          </button>
          <span className="flex" />
          <button className="btn" onClick={close}>
            关闭清单
          </button>
        </>
      }
    >
      {error ? (
        <p className="warn" role="alert">
          {error}
        </p>
      ) : view && view.version === v ? (
        <>
          <EditionCheck key={view.version} data={view} />
          <EditionView data={view} />
        </>
      ) : (
        <PageLoading label="正在读取清单" />
      )}
    </Sheet>
  );
}

/** 只在明确打开编辑器时收集选项。不同工作区之间不携带选择。 */
function EditionEditor({
  source,
  close,
}: {
  source: Source;
  close: () => void;
}) {
  const [catalog, show] = useState<Catalog>(),
    [space, select] = useState(source.space ?? ""),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    void Promise.all([
      call({ op: "workIndex" }),
      call({ op: "chatList" }),
      call({ op: "demandIndex" }),
      call({ op: "state" }),
    ]).then(
      ([index, chats, boards, state]) => {
        if (!live) return;
        const spaces = index.spaces.filter(
          (s) =>
            (!source.space || s.id === source.space) &&
            (!source.thread || s.threads.includes(source.thread)) &&
            s.roots.length,
        );
        if (spaces.length === 1) select(spaces[0].id);
        show({
          spaces,
          repos: index.repos,
          threads: chats.threads,
          boards,
          mrs: candidates(
            { members: spaces.flatMap((s) => s.members) },
            state.checklist ?? [],
          ),
        });
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [source.space, source.thread]);
  const current = catalog?.spaces.find((s) => s.id === space);
  if (!current || !catalog)
    return (
      <Sheet title="固定交付版本" close={close}>
        {error ? (
          <p role="alert" className="warn">
            {error}
          </p>
        ) : !catalog ? (
          <PageLoading label="正在读取已关联的来源" />
        ) : !catalog.spaces.length ? (
          <p>
            请先在「研发工作区 → 需求工作区」关联本机仓库
            {source.thread ? "和这条对话" : ""}。工作树须在「多仓库」登记。
          </p>
        ) : (
          <div className="dev-detail">
            <h3>选择需求工作区</h3>
            {catalog.spaces.map((s) => (
              <button className="btn" key={s.id} onClick={() => select(s.id)}>
                #{s.number} · {s.name}
              </button>
            ))}
          </div>
        )}
      </Sheet>
    );
  return (
    <EditionForm
      key={current.id}
      catalog={catalog}
      current={current}
      source={source}
      close={close}
    />
  );
}

/** 每个检出独立选取。只有预览仍一致时才建立新版本，不写仓库。 */
function EditionForm({
  catalog,
  current,
  source,
  close,
}: {
  catalog: Catalog;
  current: SpaceRecord;
  source: Source;
  close: () => void;
}) {
  const [selected, set] = useState<DeliveryChoice[]>([]),
    [preview, display] = useState<DeliveryEdition>(),
    [saved, finish] = useState(false),
    [busy, working] = useState(false),
    [error, fail] = useState("");
  const repos = catalog.repos.filter((r) => current.roots.includes(r.id));
  const [builds, loadBuilds] = useState<DeliveryBuild[]>([]);
  useEffect(() => {
    let live = true;
    if (current.runs.length)
      void call({ op: "deliveryBuilds", id: current.id }).then(
        (rows) => {
          if (live) loadBuilds(rows);
        },
        (e) => {
          if (live) fail(reason(e));
        },
      );
    return () => {
      live = false;
    };
  }, [current]);
  /** 在预览与保存之间重新计算工作树版本，任何变动都需回到上一步。 */
  async function submit() {
    if (busy || saved) return;
    fail("");
    working(true);
    try {
      const choices = selected.map((x) => ({
        ...x,
        base: x.base?.trim() || undefined,
      }));
      if (source.thread && !choices.some((x) => x.thread === source.thread))
        throw Error("请在对应工作树选择当前对话");
      if (
        source.demand &&
        !choices.some(
          (x) =>
            x.demand?.canvas === source.demand?.canvas &&
            x.demand?.node === source.demand?.node,
        )
      )
        throw Error("请在对应工作树选择当前节点");
      if (choices.some((x) => !x.target.trim() || (x.demand && !x.demand.node)))
        throw Error("请填写目标分支并完成节点选择");
      if (
        choices.some(
          (x) => x.base && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(x.base),
        )
      )
        throw Error("基线请填写完整的小写提交编号或留空");
      const id = current.id;
      if (preview) {
        const item = await call({
          op: "deliveryFreeze",
          id,
          choices,
          key: preview.key,
        });
        display(item);
        finish(true);
      } else display(await call({ op: "deliveryPreview", id, choices }));
    } catch (e) {
      fail(reason(e));
      display(undefined);
    } finally {
      working(false);
    }
  }
  return (
    <Sheet
      key={saved ? "saved" : preview ? "preview" : "edit"}
      title={
        saved ? "已固定交付版本" : preview ? "确认交付版本" : "固定交付版本"
      }
      wide
      close={() => {
        if (!busy) close();
      }}
      dirty={!saved && !!selected.length}
      foot={(requestClose) => (
        <>
          <button className="btn" disabled={busy} onClick={requestClose}>
            {saved ? "完成" : "取消"}
          </button>
          <span className="flex" />
          {!!preview && !saved && (
            <button
              className="btn"
              disabled={busy}
              onClick={() => display(undefined)}
            >
              调整范围
            </button>
          )}
          {!saved && (
            <button
              className="btn primary"
              disabled={!selected.length || busy}
              onClick={() => void submit()}
            >
              {busy ? "正在核对…" : preview ? "确认固定" : "预览版本"}
            </button>
          )}
        </>
      )}
    >
      <section className="dev-detail edition-list">
        {error && (
          <p
            className="warn"
            role="alert"
            ref={(el) => el?.scrollIntoView({ block: "nearest" })}
          >
            {error}
          </p>
        )}
        {preview ? (
          <EditionView data={preview} preview={!saved} />
        ) : (
          <>
            <div>
              <h3>
                #{current.number} · {current.name}
              </h3>
              <p>
                勾选本次交付的工作树和子模块。只读取本机，未提交内容单列。不会拉取、提交、推送或触发构建。
              </p>
            </div>
            <fieldset disabled={busy}>
              {repos.map((repo) => (
                <Choice
                  key={repo.id}
                  builds={builds}
                  current={current}
                  repo={repo}
                  catalog={catalog}
                  value={selected.find((x) => x.repo === repo.id)}
                  change={(choice) =>
                    set((old) => {
                      const rest = old.filter((x) => x.repo !== repo.id);
                      return choice ? [...rest, choice] : rest;
                    })
                  }
                  source={source}
                />
              ))}
            </fieldset>
            {!repos.length && (
              <p>没有可用的工作树，请先在多仓库登记后重新关联。</p>
            )}
          </>
        )}
      </section>
    </Sheet>
  );
}

/** MR 只决定默认目标分支。会话和需求节点须由本人明确关联，缺失时不做自动匹配。 */
function Choice({
  builds,
  current,
  repo,
  catalog,
  value,
  change,
  source,
}: {
  current: SpaceRecord;
  repo: Repository;
  builds: DeliveryBuild[];
  catalog: Catalog;
  value?: DeliveryChoice;
  change: (x?: DeliveryChoice) => void;
  source: Source;
}) {
  const mrs = catalog.mrs.filter(
    (m) => current.members.includes(m.identity) && !m.missing,
  );
  const chats = catalog.threads.filter(
    (t) => current.threads.includes(t.id) && t.snapshot?.direct && !t.archived,
  );
  const [nodes, show] = useState<{ id: string; name: string }[]>([]),
    [error, fail] = useState("");
  const demand = value?.demand;
  useEffect(() => {
    let live = true;
    show([]);
    fail("");
    if (demand)
      void call({
        op: "deliveryNodes",
        canvas: demand.canvas,
        revision: demand.revision,
      }).then(
        (rows) => {
          if (live) show(rows);
        },
        (e) => {
          if (live) fail(reason(e));
        },
      );
    return () => {
      live = false;
    };
  }, [demand?.canvas, demand?.revision]);
  return (
    <section className="dev-card">
      <label className="edition-check">
        <input
          type="checkbox"
          checked={!!value}
          onChange={(e) =>
            change(
              e.target.checked
                ? {
                    repo: repo.id,
                    target: "",
                    thread: source.thread,
                    demand: source.demand,
                  }
                : undefined,
            )
          }
        />
        <span>
          <b>{repo.name}</b> · {repo.branch}
          <small>{repo.path}</small>
        </span>
      </label>
      {value && (
        <div className="edition-grid">
          <label>
            关联 MR
            <NativeSelect
              value={value.mr ?? ""}
              onChange={(e) => {
                const mr = mrs.find((m) => m.identity === e.target.value);
                change({
                  ...value,
                  mr: mr?.identity,
                  target: mr?.branch || value.target,
                });
              }}
            >
              <option value="">暂未关联</option>
              {mrs.map((m) => (
                <option key={m.identity} value={m.identity}>
                  {m.repo} {m.code} → {m.branch}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label>
            目标分支
            <input
              autoComplete="off"
              placeholder="填写合入目标"
              maxLength={255}
              value={value.target}
              onChange={(e) => change({ ...value, target: e.target.value })}
            />
          </label>
          <label className="edition-full">
            基线提交（可选）
            <input
              value={value.base ?? ""}
              placeholder="完整提交编号，留空优先用本轮起点或本地目标分支"
              maxLength={64}
              onChange={(e) => change({ ...value, base: e.target.value })}
            />
          </label>
          {!!builds.length && (
            <label className="edition-full">
              指定构建
              <NativeSelect
                value={value.build ?? ""}
                onChange={(e) =>
                  change({ ...value, build: e.target.value || undefined })
                }
              >
                <option value="">不指定构建</option>
                {builds.map((b) => (
                  <option value={b.id} key={b.id} disabled={!b.target}>
                    {b.job} #{b.number ?? "未知"} ·{" "}
                    {b.environment ?? "环境未知"} · {b.status} ·{" "}
                    {b.id.slice(0, 8)}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
          {!!chats.length && (
            <label className="edition-full">
              开发对话
              <NativeSelect
                value={value.thread ?? ""}
                onChange={(e) =>
                  change({ ...value, thread: e.target.value || undefined })
                }
              >
                <option value="">不关联对话</option>
                {chats.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title} · {t.id.slice(0, 8)}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
          {!!catalog.boards.length && (
            <label>
              需求画布
              <NativeSelect
                value={demand?.canvas ?? ""}
                onChange={(e) => {
                  const b = catalog.boards.find((x) => x.id === e.target.value);
                  change({
                    ...value,
                    demand: b
                      ? { canvas: b.id, revision: b.revision, node: "" }
                      : undefined,
                  });
                }}
              >
                <option value="">不关联节点</option>
                {catalog.boards.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.goal.slice(0, 48)} · r{b.revision}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
          {demand && (
            <label>
              需求节点
              <NativeSelect
                value={demand.node}
                onChange={(e) =>
                  change({
                    ...value,
                    demand: { ...demand, node: e.target.value },
                  })
                }
              >
                <option value="">请选择节点</option>
                {nodes.map((n) => (
                  <option value={n.id} key={n.id}>
                    {n.name} · {n.id.slice(0, 8)}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
          {error && <p className="warn edition-full">{error}</p>}
        </div>
      )}
    </section>
  );
}

/** 每个父子关系分别显示已提交指针、索引与实际子仓提交，不能用某个短编号替代其他两者。 */
function TreeView({ tree, all }: { tree: DeliveryTree; all: DeliveryTree[] }) {
  return (
    <article className="dev-card" aria-label={tree.name}>
      <h3>
        {tree.name} · {tree.branch} → {tree.target}
      </h3>
      <p>
        交付提交 <code>{tree.head}</code>
      </p>
      <p>
        基线 · {tree.baseSource} <code>{tree.base}</code>
      </p>
      {tree.mr ? (
        <p>
          MR · {tree.mr.repo} {tree.mr.code} → {tree.mr.target || "未知"}{" "}
          {tree.mr.draft && " · 草稿"}
          <br />
          <code>{tree.mr.sha || "同步版本未知"}</code>
        </p>
      ) : (
        <small>未关联 MR</small>
      )}
      {tree.build && (
        <p>
          指定构建 · {tree.build.job} #{tree.build.number ?? "未知"} ·{" "}
          {tree.build.status}
          <small>{tree.build.sha ?? "固定时实际版本未知"}</small>
        </p>
      )}
      {tree.chat && (
        <p>
          开发对话 {tree.chat.thread.slice(0, 8)} · 轮次{" "}
          {tree.chat.turn.slice(0, 8)} · 确认改动 {tree.chat.confirmed} 项
          <small>
            轮次起点 {tree.chat.base}。文件事件不证明已进入交付提交。
          </small>
        </p>
      )}
      {tree.demand && (
        <p>
          画布 {tree.demand.canvas.slice(0, 8)} r{tree.demand.revision} · 节点{" "}
          {tree.demand.node.slice(0, 8)} r{tree.demand.nodeRevision}
        </p>
      )}
      {tree.links.map((l, i) => {
        const child = all.find((x) => x.id === l.child);
        return (
          <div className="edition-module" key={i}>
            <b>子模块 · {l.path}</b>
            <small>父仓提交中的指针 {l.head ?? "无"}</small>
            <small>父仓索引 {l.conflict ? "冲突" : (l.index ?? "无")}</small>
            <small>子仓当前提交 {child?.head ?? "本次未选择"}</small>
          </div>
        );
      })}
      {tree.count ? (
        <details>
          <summary>
            未提交 {tree.count} 项 · 不计入交付提交
            {tree.conflicts && " · 有冲突"}
          </summary>
          {tree.dirty.map((d, i) => (
            <small key={i}>
              {d.staged && "暂存 " + d.staged + " "}
              {d.working && "工作树 " + d.working + " "}
              {d.path}
            </small>
          ))}
          {tree.count > tree.dirty.length && (
            <small>只列出前 {tree.dirty.length} 项。</small>
          )}
        </details>
      ) : (
        <small>未提交 0 项</small>
      )}
      <details>
        <summary>工作树 {tree.tree.slice(0, 10)} · 核对来源</summary>
        <small>公共仓库 {tree.common}</small>
        <small>工作树 {tree.tree}</small>
        <small>本机登记 {tree.id}</small>
        <small>当时的本地目标 {tree.targetLocal ?? "未找到"}</small>
        {tree.demand && (
          <small>
            画布 {tree.demand.canvas} · 节点 {tree.demand.node}
          </small>
        )}
        {tree.chat && (
          <small>
            对话 {tree.chat.thread} · 轮次 {tree.chat.turn}
          </small>
        )}
      </details>
    </article>
  );
}

/** 预览与读回共用完整端点展示，明确签收和本机版本的边界。 */
function EditionView({
  data,
  preview,
}: {
  data: DeliveryEdition;
  preview?: boolean;
}) {
  return (
    <div className="dev-detail edition-list">
      <div>
        <h3>
          #{data.story.number} · 清单 v{data.version} · {data.trees.length}{" "}
          个工作树
        </h3>
        <small>
          需求修订 {data.story.revision.slice(0, 12)} ·{" "}
          {label(data.story.updated)} · {preview ? "预览" : "固定于"}{" "}
          {label(data.time)}
        </small>
        <p>
          {preview
            ? "确认后仅在本机保存版本和差异摘要。"
            : "这里显示固定时的记录，切换分支不会改写历史。"}{" "}
          版本记录不代表审核、构建或签收已通过。
        </p>
      </div>
      {data.trees.map((tree) => (
        <TreeView key={tree.id} tree={tree} all={data.trees} />
      ))}
    </div>
  );
}
