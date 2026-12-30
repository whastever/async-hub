import { useEffect, useState } from "react";
import {
  BookOpen,
  RefreshCw,
  FolderPlus,
  FolderOpen,
  Link2,
  ShieldCheck,
} from "lucide-react";
import type {
  KnowledgeReplies,
  KnowledgeSource,
  ChatResources,
  ChatReplies,
  ChatRequest,
} from "@orbit/protocol";
import { Badge, NativeSelect, Sheet } from "../shared/components";
import { SearchInput } from "../shared/search-input";
import { ProjectResources } from "../development/project-folders";
import { Memories } from "../skills/knowledge";
import { SemanticControl } from "../skills/semantic";
import { PageLoading } from "../shared/loading";
import { ManagementTabs } from "../shared/management-tabs";
import "../development/project-management.css";
const { call } = window.hub;
const tabs = ["源文件夹", "知识目录", "引用与权限", "存储位置"] as const;

/** 跨项目管理知识来源元数据；只有选择原生目录才新建或修复授权。 */
function KnowledgeResources() {
  const [info, show] = useState<KnowledgeReplies["knowledgeIndex"]>();
  const [attempt, reload] = useState(0),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const [project, select] = useState(""),
    [query, search] = useState(""),
    [status, filter] = useState("all");
  const [revoking, revoke] = useState<KnowledgeSource>(),
    [orphaned, chooseOrphan] = useState("");
  useEffect(() => {
    let live = true;
    fail("");
    void call({ op: "knowledgeIndex" }).then(
      (x) => {
        if (live) show(x);
      },
      (e) => {
        if (live) fail(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  /** 原生选择器取消不改变授权；重绑只能在同一项目下。 */
  async function bind(source?: KnowledgeSource) {
    if (busy) return;
    wait(true);
    fail("");
    try {
      const target = source?.project ?? project;
      if (!target) throw Error("请先选择资料项目");
      const result = await call({
        op: "knowledgeBind",
        project: target,
        replace: source
          ? { id: source.id, revision: source.revision }
          : undefined,
      });
      if (result) reload((n) => n + 1);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  /** 撤销只释放授权和登记，保留磁盘原件及已发送副本。 */
  async function confirmRevoke() {
    if (!revoking || busy) return;
    wait(true);
    fail("");
    try {
      await call({
        op: "knowledgeRevoke",
        id: revoking.id,
        revision: revoking.revision,
      });
      revoke(undefined);
      reload((n) => n + 1);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  /** 失效记忆不重新归入其他同名项目，仅供查看或删除。 */
  async function run(fn: () => Promise<void>) {
    fail("");
    try {
      await fn();
    } catch (e) {
      fail((e as Error).message);
    }
  }
  const names = new Map(
    info?.projects.map((p) => [p.key, p.kind + " · " + p.name]),
  );
  const term = query.trim().toLowerCase();
  const rows =
    info?.sources
      .filter(
        (s) =>
          (!project || s.project === project) &&
          (status === "all" || (status === "active" ? s.active : !s.active)) &&
          [
            s.name,
            names.get(s.project) ?? "已移除项目",
            s.active ? "已授权" : "待修复",
          ].some((x) => x.toLowerCase().includes(term)),
      )
      .sort(
        (a, b) =>
          Number(a.active) - Number(b.active) ||
          a.name.localeCompare(b.name, "zh-CN"),
      ) ?? [];
  return (
    <div className="project-resources">
      <div className="management-heading">
        <div>
          <h3>知识目录 {info && "· " + info.sources.length + " 个"}</h3>
          <p>
            查看归属和授权，可选用本机语义检索。授权随引擎退出失效，需本人重新选择目录。
          </p>
        </div>
        <button
          className="btn"
          disabled={busy}
          onClick={() => reload((n) => n + 1)}
        >
          <RefreshCw size={14} />
          重新检查
        </button>
      </div>
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      <div className="project-resource-actions management-filter">
        <NativeSelect
          aria-label="知识资料项目"
          value={project}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">全部项目</option>
          {info?.projects.map((p) => (
            <option key={p.key} value={p.key}>
              {p.kind} · {p.name} · {p.key.slice(0, 6)}
            </option>
          ))}
        </NativeSelect>
        <button
          className="btn primary"
          disabled={!project || busy}
          onClick={() => void bind()}
        >
          <FolderPlus size={15} />
          授权知识目录
        </button>
      </div>
      <div className="project-resource-actions management-filter">
        <SearchInput
          type="search"
          aria-label="搜索知识目录"
          placeholder="搜索项目、目录名或状态"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <NativeSelect
          aria-label="知识授权状态"
          value={status}
          onChange={(e) => filter(e.target.value)}
        >
          <option value="all">全部状态</option>
          <option value="active">已授权</option>
          <option value="missing">待修复</option>
        </NativeSelect>
      </div>
      {!info && !error ? (
        <PageLoading variant="section" label="正在核对知识目录" />
      ) : !rows.length ? (
        <p className="note">暂无符合条件的知识目录。</p>
      ) : (
        rows.map((s) => (
          <div className="management-row" key={s.id}>
            <BookOpen size={17} />
            <div>
              <b>{s.name}</b>
              <small>
                {names.get(s.project) ?? "已移除项目 · 仅供清理"} · v
                {s.revision} · {new Date(s.updated).toLocaleDateString("zh-CN")}
              </small>
            </div>
            <Badge tone={s.active ? "green" : "orange"}>
              {s.active ? "已授权" : "待修复"}
            </Badge>
            <SemanticControl source={s} refresh={()=>reload(n=>n+1)} />
            {names.has(s.project) && (
              <button
                className="btn"
                disabled={busy}
                onClick={() => void bind(s)}
              >
                修复目录
              </button>
            )}
            <button className="btn" disabled={busy} onClick={() => revoke(s)}>
              撤销目录
            </button>
          </div>
        ))
      )}
      {!!info?.orphaned.length && (
        <section className="orphaned-memories">
          <h3>失效项目记忆</h3>
          <p>项目已删除或来源失效，不再允许引用。选择原作用域可核对或清理。</p>
          <NativeSelect
            aria-label="失效记忆范围"
            value={orphaned}
            onChange={(e) => chooseOrphan(e.target.value)}
          >
            <option value="">选择失效范围</option>
            {info.orphaned.map((x) => (
              <option key={x} value={x}>
                已失效 · {x.slice(0, 12)}
              </option>
            ))}
          </NativeSelect>
          {orphaned && info.orphaned.includes(orphaned) && (
            <div className="review-pane">
              <Memories
                key={orphaned}
                scope={orphaned}
                orphaned
                clear={() => {}}
                run={run}
                refresh={async () => reload((n) => n + 1)}
              />
            </div>
          )}
        </section>
      )}
      {info?.blocked.map((b) => (
        <div className="management-row" key={b.id}>
          <div>
            <b>清理失败的记忆</b>
            <small>内容已禁用。{b.id.slice(0, 8)}</small>
          </div>
          <button
            className="btn"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await call({
                  op: "memoryChange",
                  id: b.id,
                  revision: b.revision,
                  action: "删除",
                });
                reload((n) => n + 1);
              })
            }
          >
            重试删除
          </button>
        </div>
      ))}
      {revoking && (
        <Sheet
          center
          title="撤销知识目录？"
          close={() => {
            if (!busy) revoke(undefined);
          }}
          foot={
            <>
              <button
                className="btn"
                disabled={busy}
                onClick={() => revoke(undefined)}
              >
                取消
              </button>
              <button
                className="btn danger"
                disabled={busy}
                onClick={() => void confirmRevoke()}
              >
                确认撤销
              </button>
            </>
          }
        >
          <p>
            将撤销「{revoking.name}
            」的本机知识授权。依赖的引用需要重新选择；不会删除磁盘原文件或已发送的副本。
          </p>
          {error && (
            <p role="alert" className="danger">
              {error}
            </p>
          )}
        </Sheet>
      )}
    </div>
  );
}
/** 引用记录与可用供应商只读展示，修改模型权限跳转原设置。 */
function References({ openModels }: { openModels: () => void }) {
  const [info, show] = useState<ChatResources>(),
    [attempt, reload] = useState(0),
    [error, fail] = useState("");
  const [query, search] = useState(""),
    [status, filter] = useState("all"),
    [count, more] = useState(60);
  useEffect(() => {
    let live = true;
    fail("");
    show(undefined);
    void call({ op: "chatResourceIndex" }).then(
      (x) => {
        if (live) show(x);
      },
      (e) => {
        if (live) fail(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  const term = query.trim().toLowerCase();
  const rows =
    info?.references.filter(
      (x) =>
        (status === "all" || x.status === status) &&
        [x.title, x.project ?? "无项目", x.name, x.kind, x.reason].some((y) =>
          y.toLowerCase().includes(term),
        ),
    ) ?? [];
  return (
    <div className="project-resources">
      <div className="management-heading">
        <div>
          <h3>已知引用关系</h3>
          <p>
            已发送副本保留。本清单不读取磁盘正文，选择或重发时再次校验权限及版本。
          </p>
        </div>
        <button className="btn" onClick={() => reload((n) => n + 1)}>
          <RefreshCw size={14} />
          重新检查
        </button>
      </div>
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      <div className="project-resource-actions management-filter">
        <SearchInput
          type="search"
          aria-label="搜索资源引用"
          placeholder="搜索项目、会话、引用名称或原因"
          value={query}
          onChange={(e) => {
            search(e.target.value);
            more(60);
          }}
        />
        <NativeSelect
          aria-label="引用状态"
          value={status}
          onChange={(e) => {
            filter(e.target.value);
            more(60);
          }}
        >
          <option value="all">全部状态</option>
          <option>需重新选择</option>
          <option>发送前校验</option>
          <option>可重新选择</option>
        </NativeSelect>
      </div>
      {!info && !error ? (
        <PageLoading variant="section" label="正在检查引用" />
      ) : !rows.length ? (
        <p className="note">暂无符合条件的引用</p>
      ) : (
        <>
          <p>{rows.length} 条引用关系</p>
          {rows.slice(0, count).map((r, i) => (
            <div
              className="management-row reference-row"
              key={r.thread + "-" + i}
            >
              <Link2 size={16} />
              <div>
                <b>{r.name}</b>
                <small>
                  {r.project ?? "无项目"} / {r.title} · {r.kind} · 历史引用{" "}
                  {r.uses} 次
                </small>
                <small>{r.reason}</small>
              </div>
              <Badge
                tone={
                  r.status === "需重新选择"
                    ? "orange"
                    : r.status === "可重新选择"
                      ? "green"
                      : ""
                }
              >
                {r.status}
              </Badge>
            </div>
          ))}
          {rows.length > count && (
            <button className="btn" onClick={() => more((n) => n + 60)}>
              显示更多
            </button>
          )}
        </>
      )}
      <div className="management-heading permissions-heading">
        <div>
          <h3>模型项目权限</h3>
          <p>即使供应商允许项目资料，模型也不能主动访问本地目录。</p>
        </div>
        <button className="btn" onClick={openModels}>
          <ShieldCheck size={15} />
          模型与集成
        </button>
      </div>
      {info?.providers.map((p) => (
        <div className="management-row" key={p.id}>
          <div>
            <b>{p.name}</b>
            <small>{p.reason}</small>
          </div>
          <Badge tone={p.allowed ? "green" : "orange"}>
            {p.allowed ? "可用于项目" : "不可用于项目"}
          </Badge>
        </div>
      ))}
      {info && !info.providers.length && (
        <p className="note">未配置模型供应商</p>
      )}
    </div>
  );
}
/** 路径由引擎返回。选择和打开目录仅交给主进程，不接受手输路径。 */
export function StorageLocation({ changed }: { changed?: () => void }) {
  const [info, show] = useState<ChatReplies["chatStorage"]>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  useEffect(() => {
    if (busy) return;
    let active = true;
    let timer: number | undefined;
    /** 重建完成后停止查询，切换页签或再次选择时丢弃旧回执。 */
    async function refresh() {
      try {
        const value = await call({ op: "chatStorage", action: "read" });
        if (!active) return;
        show(value);
        if (value.pending) timer = window.setTimeout(refresh, 600);
      } catch (e) {
        if (active) fail((e as Error).message);
      }
    }
    void refresh();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [busy]);

  /** 取消选择时沿用之前的路径，磁盘失败时允许直接恢复默认位置。 */
  async function run(action: Extract<ChatRequest, { op: "chatStorage" }>["action"]) {
    wait(true);
    fail("");
    try {
      show(await call({ op: "chatStorage", action }));
      if (action !== "open") changed?.();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }

  return (
    <section className="project-resources" aria-label="聊天副本存储位置">
      <div className="management-heading">
        <div>
          <h3>聊天副本</h3>
          <p>所有模型的 JSONL 记录、附件和图片共用此位置。数据库和 Codex 登录目录保持不变。</p>
        </div>
      </div>
      {info ? (
        <>
          <div className="management-row">
            <FolderOpen size={18} />
            <div>
              <b>{info.custom ? "自定义目录" : "默认目录"}</b>
              <small className="storage-path">{info.path}</small>
            </div>
            <button className="btn" disabled={busy || !info.available} onClick={() => run("open")}>
              打开目录
            </button>
            <button className="btn primary" disabled={busy} onClick={() => run("pick")}>
              更改位置
            </button>
          </div>
          {info.custom && (
            <div className="management-row">
              <div>
                <b>默认目录</b>
                <small className="storage-path">{info.defaultPath}</small>
              </div>
              <button className="btn" disabled={busy} onClick={() => run("reset")}>
                恢复默认
              </button>
            </div>
          )}
          <p className="note">更改位置后，Orbit 会在所选文件夹内创建 Orbit Sessions，逐个重建副本，成功后清理旧位置的对应文件。请选择仅自己可访问的目录。</p>
          {!!info.pending && <p role="status" className="note">正在更新，还有 {info.pending} 个对话待处理。</p>}
          {(!info.available || !!info.failed || (!info.pending && !!info.cleanup)) && (
            <div role="alert" className="management-row">
              <div className="danger">
                {!info.available ? "目录不可用，请检查连接或重新选择位置。" :
                  info.failed ? "部分副本写入失败，请检查磁盘空间和权限。" :
                  "旧位置有副本未清理，请接回原磁盘后重新检查。"}
              </div>
              <button className="btn" disabled={busy} onClick={() => run("retry")}>重新检查</button>
            </div>
          )}
        </>
      ) : !error && <PageLoading label="读取存储位置" variant="section" />}
      {error && <p className="danger" role="alert">{error}</p>}
    </section>
  );
}

/** 全局资源页与项目页复用同一个目录编辑器和引擎记录，不复制授权。 */
export function ResourceCenter({ openModels }: { openModels: () => void }) {
  const [tab, choose] = useState<(typeof tabs)[number]>("源文件夹");
  return (
    <div className="resource-center">
      <ManagementTabs
        items={tabs}
        selected={tab}
        choose={choose}
        label="资源管理页签"
      />
      <div role="tabpanel" aria-label={tab}>
        {tab === "源文件夹" ? (
          <ProjectResources />
        ) : tab === "知识目录" ? (
          <KnowledgeResources />
        ) : tab === "存储位置" ? (
          <StorageLocation />
        ) : (
          <References openModels={openModels} />
        )}
      </div>
    </div>
  );
}
