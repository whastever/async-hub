import { useEffect, useRef, useState } from "react";
import { Database, RefreshCw } from "lucide-react";
import { NativeSelect, Sheet } from "../shared/components";
import { SearchInput } from "../shared/search-input";
import { reason } from "../connections/auth";
import type {
  KnowledgeSource,
  EmbeddingModel,
  KnowledgeReplies,
  RetrievalReport,
  Passage,
} from "@orbit/protocol";
import "./semantic.css";
const { call } = window.hub;
type Run = (fn: () => Promise<void>) => Promise<void>;

/** 来源和路径先于排名。切换查询立即废弃上一页，语义检索只能由用户主动触发。 */
export function Finder({
  project,
  items,
  run,
  pick,
  label,
  fixed,
}: {
  project: string;
  items: KnowledgeSource[];
  run?: Run;
  pick?: (p: Passage) => void;
  label?: string;
  fixed?: string;
}) {
  const [query, set] = useState(""),
    [source, choose] = useState(fixed ?? ""),
    [path, filter] = useState(""),
    [offset, page] = useState(0);
  const [mode, select] = useState<RetrievalReport["mode"]>("全文");
  const [data, show] = useState<KnowledgeReplies["knowledgeSearch"]>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const version = useRef(0);
  useEffect(
    () => () => {
      version.current++;
    },
    [],
  );
  /** 清除搜索框或切换条件后旧请求完成也不能重现其他来源的资料。 */
  function clear() {
    version.current++;
    show(undefined);
    fail("");
    wait(false);
  }
  /** 任务分配沿用自己的操作锁，资源管理抽屉仅锁住当前查询。 */
  function search(n: number) {
    if (busy) return;
    const current = ++version.current;
    show(undefined);
    fail("");
    wait(true);
    /** 只允许当前项目和检索条件对应的分页结果更新抽屉。 */
    const fetchPage = async () => {
      try {
        const result = await call({
          op: "knowledgeSearch",
          project,
          query,
          source: source || undefined,
          path,
          offset: n,
          mode,
        });
        if (version.current === current) {
          show(result);
          page(n);
        }
      } catch (e) {
        if (version.current === current) fail(reason(e));
      } finally {
        if (version.current === current) wait(false);
      }
    };
    if (run) void run(fetchPage);
    else void fetchPage();
  }
  const r = data?.report;
  return (
    <section className="kb-finder">
      <div className="kb-fields" onChange={clear}>
        {!fixed && (
          <NativeSelect
            aria-label="知识来源筛选"
            value={source}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">全部授权来源</option>
            {items.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} · {s.id.slice(0, 6)}
                {s.vector ? " · 有索引" : ""}
              </option>
            ))}
          </NativeSelect>
        )}
        <SearchInput
          aria-label="相对路径筛选"
          placeholder="相对路径"
          maxLength={160}
          value={path}
          onChange={(e) => filter(e.target.value)}
        />
        <NativeSelect
          aria-label="检索方式"
          value={mode}
          onChange={(e) => select(e.target.value as RetrievalReport["mode"])}
        >
          <option>全文</option>
          <option>混合</option>
          <option>语义</option>
        </NativeSelect>
      </div>
      <div className="kb-fields" onChange={clear}>
        <SearchInput
          aria-label="知识全文"
          placeholder={mode === "全文" ? "正文或文件名" : "输入问题，查找原文"}
          value={query}
          maxLength={160}
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.key === "Enter") {
              e.preventDefault();
              search(0);
            }
          }}
        />
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => search(0)}
        >
          {busy ? "检索中…" : "检索资料"}
        </button>
      </div>
      {mode !== "全文" && (
        <small>
          仅将问题交给当前范围已建索引的本机模型。语义最多列出 12
          个相近片段，请核对原文。模型不可用时回到全文。
        </small>
      )}
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          <div role="status" className="kb-report">
            <span>
              {r?.mode === "全文" ? "命中" : "列出"} {data.total} 个片段
              {r && " · " + r.mode + " · " + r.ms + " ms"}
            </span>
            {r && mode !== "全文" && (
              <small>
                全文 {r.lexical} · 语义 {r.semantic} · 向量覆盖 {r.indexed}{" "}
                个片段
              </small>
            )}
          </div>
          {r?.note && <p role="alert">{r.note}</p>}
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
              {pick && (
                <button type="button" className="btn" onClick={() => pick(p)}>
                  {label}
                </button>
              )}
            </details>
          ))}
          {offset > 0 && (
            <button
              type="button"
              className="btn"
              onClick={() => search(offset - 40)}
            >
              上一页
            </button>
          )}
          {offset + 40 < data.total && (
            <button
              type="button"
              className="btn"
              onClick={() => search(offset + 40)}
            >
              下一页
            </button>
          )}
        </>
      )}
    </section>
  );
}

/** 管理页和知识中心共用同一授权入口。未打开时不读取模型，也不扫描目录。 */
export function SemanticControl({
  source,
  refresh,
}: {
  source: KnowledgeSource;
  refresh: () => void;
}) {
  const [open, show] = useState(false);
  if (!source.active && !source.vector) return null;
  const label = source.indexing
    ? "正在建索引"
    : source.vector
      ? source.vector.persistent
        ? "本机索引"
        : "临时索引"
      : "语义检索";
  return (
    <>
      <button type="button" className="btn" onClick={() => show(true)}>
        <Database size={14} />
        {label}
      </button>
      {open && (
        <SemanticPanel
          key={source.id + source.revision}
          source={source}
          close={() => show(false)}
          refresh={refresh}
        />
      )}
    </>
  );
}

/** 用户逐目录选定模型和存储期。替换时保留旧版直到服务结果及所有文件均再次校验通过。 */
function SemanticPanel({
  source,
  refresh,
  close,
}: {
  source: KnowledgeSource;
  refresh: () => void;
  close: () => void;
}) {
  const [item, show] = useState(source),
    [models, list] = useState<EmbeddingModel[]>(),
    [id, select] = useState("");
  const [persistent, keep] = useState(false),
    [error, fail] = useState(""),
    [busy, wait] = useState(""),
    [ask, confirm] = useState(false);
  const active = item.active,
    info = item.vector,
    indexing = item.indexing;
  const model = models?.find((m) => m.name === id);
  const building = busy === "生成" || !!indexing;
  const identity = { id: item.id, revision: item.revision };
  useEffect(() => {
    show(source);
  }, [source]);
  useEffect(() => {
    if (!building) return;
    let live = true;
    const timer = setInterval(() => {
      void call({ op: "knowledgeIndex" }).then(
        (view) => {
          if (!live) return;
          const next = view.sources.find(
            (s) => s.id === source.id && s.revision === source.revision,
          );
          if (!next) {
            close();
            return;
          }
          show(next);
        },
        () => {
          if (live) fail("引擎暂时不可用，请重新检查目录");
        },
      );
    }, 600);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [building, source.id, source.revision]);
  /** 读取清单不会加载模型；重新读取后清空旧选择，防止同名模型替换后被直接采用。 */
  async function load() {
    wait("清单");
    fail("");
    select("");
    list(undefined);
    try {
      list(await call({ op: "knowledgeModels" }));
    } catch (e) {
      fail(reason(e));
    } finally {
      wait("");
    }
  }
  /** 确认由主进程完成，构建不中途提交。引擎返回之前允许用户主动停止。 */
  async function build() {
    if (!model || busy || building) return;
    wait("生成");
    fail("");
    try {
      const vector = await call({
        op: "knowledgeBuild",
        ...identity,
        project: item.project,
        model,
        persistent,
        previous: info?.token ?? null,
      });
      show({ ...item, vector, indexing: undefined });
      keep(false);
    } catch (e) {
      fail(reason(e));
    } finally {
      wait("");
      refresh();
    }
  }
  /** 清除只释放向量和模型登记，不改原文、记忆和引用。 */
  async function remove() {
    if (!info || busy) return;
    wait("清除");
    fail("");
    try {
      await call({ op: "knowledgeUnindex", ...identity, token: info.token });
      show({ ...item, vector: undefined });
    } catch (e) {
      fail(reason(e));
    } finally {
      confirm(false);
      wait("");
      refresh();
    }
  }
  return (
    <Sheet title="本机语义检索" close={close}>
      <div className="kb-semantic" onChange={(e) => e.stopPropagation()}>
        <div className="kb-summary">
          <b>
            {item.name} · {item.id.slice(0, 6)} v{item.revision}
          </b>
          {info ? (
            <>
              <span>
                {info.persistent ? "保存在本机" : "本次临时"} · {info.count}{" "}
                个片段 · {info.dimensions} 维 · {(info.bytes / 1024).toFixed(1)}{" "}
                KiB 向量
              </span>
              <small>
                {info.model.name} · {info.model.digest.slice(0, 16)} ·{" "}
                {new Date(info.updated).toLocaleString()}
              </small>
              {ask ? (
                <div className="kb-fields">
                  <span>清除此目录的向量索引？</span>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => confirm(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn danger"
                    disabled={!!busy}
                    onClick={() => void remove()}
                  >
                    确认清除
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="link"
                  disabled={!!busy || building}
                  onClick={() => confirm(true)}
                >
                  清除索引
                </button>
              )}
            </>
          ) : (
            <small>尚未建立索引，仍可按正文和文件名检索。</small>
          )}
        </div>
        {!active ? (
          <p role="alert">目录未授权，修复目录后才能检索。</p>
        ) : (
          <>
            <p>
              只使用 127.0.0.1 的
              Ollama。建索引会将此目录中的可用脱敏片段交给所选本机模型。只在信任该服务时继续。
            </p>
            {building ? (
              <div className="kb-summary" role="status">
                <b>
                  {indexing?.total
                    ? "已生成 " +
                      indexing.done +
                      " / " +
                      indexing.total +
                      " 个片段"
                    : "等待确认或正在核对资料…"}
                </b>
                <progress
                  aria-label="索引进度"
                  max={indexing?.total || 1}
                  value={indexing?.total ? indexing.done : undefined}
                />
                <small>关闭抽屉后仍继续构建，停止不会替换原索引。</small>
                <button
                  type="button"
                  className="btn"
                  disabled={!indexing}
                  onClick={() =>
                    void call({ op: "knowledgeCancel", ...identity }).catch(
                      (e) => fail(reason(e)),
                    )
                  }
                >
                  停止建立
                </button>
              </div>
            ) : (
              <>
                <div className="kb-fields">
                  <button
                    type="button"
                    className="btn"
                    disabled={!!busy}
                    onClick={() => void load()}
                  >
                    <RefreshCw size={14} />
                    {busy === "清单" ? "正在检查…" : "检查本机模型"}
                  </button>
                  {!!models?.length && (
                    <NativeSelect
                      aria-label="本机嵌入模型"
                      value={id}
                      onChange={(e) => select(e.target.value)}
                    >
                      <option value="">选择嵌入模型</option>
                      {models.map((m) => (
                        <option value={m.name} key={m.name}>
                          {m.name} · {m.digest.slice(0, 12)}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                </div>
                {models && !models.length && (
                  <p role="alert">
                    没有可核实的本机嵌入模型，请先在 Ollama 安装。
                  </p>
                )}
                {model && (
                  <>
                    <small>当前选择 · {model.digest}</small>
                    {model.name === info?.model.name &&
                      model.digest !== info.model.digest && (
                        <p role="alert">同名模型已更换，请核对摘要后重建。</p>
                      )}
                    <label>
                      <input
                        type="checkbox"
                        checked={persistent}
                        onChange={(e) => keep(e.target.checked)}
                      />{" "}
                      保存在本机数据库，重启后仍需重新授权目录
                    </label>
                    <small>
                      默认仅本次使用。向量可能包含语义信息，成功后会替换原索引。
                    </small>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!!busy || ask}
                      onClick={() => void build()}
                    >
                      {info ? "重建" : "建立"}
                      {persistent ? "本机" : "临时"}索引
                    </button>
                  </>
                )}
              </>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
        {active && !building && (
          <>
            <b>核对原文</b>
            <Finder
              key={info?.token ?? "none"}
              fixed={item.id}
              items={[item]}
              project={item.project}
            />
          </>
        )}
      </div>
    </Sheet>
  );
}
