import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { GitCompareArrows, RefreshCw } from "lucide-react";
import type {
  DevelopmentList,
  DevelopmentChange,
  DevelopmentDetail,
  DevelopmentFile,
} from "../../../../packages/protocol/src";
import { Sheet } from "./components";
import { developmentLines } from "./development-lines";
import "./development-diff.css";

type Target = {
  id: string;
  version: string;
  revision: number;
  projectId: string;
};

/** 只对已授权的已保存版本显示。会话、授权或版本切换会卸载整个弹窗。 */
export function DevelopmentDiff({
  target,
  folder,
  disabled,
}: {
  target: Target;
  folder: string;
  disabled: boolean;
}) {
  const [opened, open] = useState(false);
  return (
    <>
      <button
        className="link chat-project-diff-open"
        disabled={disabled}
        onClick={() => open(true)}
      >
        <GitCompareArrows size={14} />
        查看差异
      </button>
      {opened &&
        !disabled &&
        createPortal(
          <Review {...{ target, folder }} close={() => open(false)} />,
          document.body,
        )}
    </>
  );
}

/** 每次打开或手动刷新都重新比对原项目，不使用会话记录中的历史状态。 */
function Review({
  target,
  folder,
  close,
}: {
  target: Target;
  folder: string;
  close: () => void;
}) {
  const [list, show] = useState<DevelopmentList>(),
    [error, fail] = useState(""),
    [refresh, reload] = useState(0);
  const { id, version, revision, projectId } = target;
  useEffect(() => {
    let active = true;
    show(undefined);
    fail("");
    void window.hub
      .call({ op: "chatDevelopmentDiff", id, version, revision, projectId })
      .then((data) => {
        if (active && data.kind === "list") show(data);
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [id, version, revision, projectId, refresh]);
  return (
    <Sheet title="开发差异" wide center close={close}>
      <div className="chat-project-diff">
        <div className="chat-project-diff-head">
          <div>
            <strong>
              {folder} · v{revision}
            </strong>
            <p>
              仅查看已保存的文件变更，不写回原项目。
              {list &&
                "核对时间 " + new Date(list.checked).toLocaleTimeString()}
            </p>
          </div>
          <button
            className="btn"
            onClick={() => reload((n) => n + 1)}
            disabled={!list && !error}
          >
            <RefreshCw size={14} />
            刷新差异
          </button>
        </div>
        {error ? (
          <p role="alert">{error}</p>
        ) : !list ? (
          <p role="status">正在核对基准、开发副本和原件…</p>
        ) : !list.changes.length ? (
          <p role="status">开发副本与初始基准没有文件内容差异。</p>
        ) : (
          <Changes key={list.scan} {...{ list, target }} />
        )}
      </div>
    </Sheet>
  );
}

const filters = ["全部", "冲突", "待核实", "待审阅", "已一致"] as const;
const batch = 80;
/** 以文件为单位筛选。关联改名两端仍分别显示各自与当前原件的差异。 */
function Changes({ list, target }: { list: DevelopmentList; target: Target }) {
  const [state, filter] = useState<string>("全部"),
    [query, search] = useState(""),
    [selected, select] = useState<number>(),
    [limit, more] = useState(batch);
  const counts = useMemo(
    () =>
      filters.map((label) =>
        label === "全部"
          ? list.changes.length
          : list.changes.filter((c) => c.state === label).length,
      ),
    [list],
  );
  const visible = useMemo(
    () =>
      list.changes.filter(
        (c) =>
          (state === "全部" || state === c.state) &&
          c.path.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    [list, state, query],
  );
  const current = visible.find((c) => c.index === selected) ?? visible[0];
  /** 跳转到筛选结果外的关联文件时，同时恢复其列表位置。 */
  function follow(peer: number) {
    filter("全部");
    search("");
    select(peer);
    more(batch);
  }
  const items = visible.slice(0, limit);
  if (current && !items.includes(current)) items.unshift(current);
  return (
    <>
      <div className="chat-project-diff-filters">
        <input
          type="search"
          placeholder="搜索文件路径"
          aria-label="搜索文件路径"
          value={query}
          onChange={(e) => {
            search(e.target.value);
            more(batch);
            select(undefined);
          }}
        />
        {filters.map((label, i) => (
          <button
            key={label}
            aria-pressed={state === label}
            onClick={() => {
              filter(label);
              more(batch);
              select(undefined);
            }}
          >
            {label} {counts[i]}
          </button>
        ))}
      </div>
      {!current ? (
        <p role="status">没有匹配的文件。</p>
      ) : (
        <div className="chat-project-diff-columns">
          <nav aria-label="变更文件">
            {items.map((c) => (
              <button
                key={c.index}
                aria-current={c === current}
                onClick={() => select(c.index)}
              >
                <bdi>{c.path}</bdi>
                <small>
                  {c.kind}
                  {c.peer !== undefined ? " · 可能改名" : ""} ·{" "}
                  <strong data-state={c.state}>{c.state}</strong>
                </small>
              </button>
            ))}
            {limit < visible.length && (
              <button className="link" onClick={() => more((n) => n + batch)}>
                显示更多文件
              </button>
            )}
          </nav>
          <FileView
            key={current.index}
            {...{ list, target, follow }}
            change={current}
          />
        </div>
      )}
    </>
  );
}

/** 详情必须重新校验清单序号和文件身份。切换时丢弃迟到结果。 */
function FileView({
  list,
  target,
  change,
  follow,
}: {
  list: DevelopmentList;
  target: Target;
  change: DevelopmentChange;
  follow: (index: number) => void;
}) {
  const [result, show] = useState<DevelopmentDetail>(),
    [error, fail] = useState(""),
    [original, compare] = useState(false);
  const { id, version, revision, projectId } = target;
  const { index, peer } = change;
  useEffect(() => {
    let active = true;
    void window.hub
      .call({
        op: "chatDevelopmentDiff",
        id,
        version,
        revision,
        projectId,
        detail: { scan: list.scan, index },
      })
      .then((data) => {
        if (active && data.kind === "detail") show(data);
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [id, version, revision, projectId, index, list.scan]);
  return (
    <section aria-label="文件差异">
      <strong>
        <bdi>{change.path}</bdi>
      </strong>
      {peer !== undefined && (
        <button className="link" onClick={() => follow(peer)}>
          同内容，可能改名 · 查看{change.kind === "新增" ? "原" : "新"}路径{" "}
          <bdi>{list.changes[peer].path}</bdi>
        </button>
      )}
      {change.state === "冲突" && (
        <p className="chat-project-diff-warning">
          原件与基准、副本均不同，请核对外部改动。
        </p>
      )}
      {change.issue && (
        <p className="chat-project-diff-warning">
          {change.issue}，无法核实原件。
        </p>
      )}
      <div className="chat-project-diff-tabs">
        <button aria-pressed={!original} onClick={() => compare(false)}>
          初始基准 → 副本
        </button>
        <button
          aria-pressed={original}
          disabled={!!change.issue}
          onClick={() => compare(true)}
        >
          当前原件 → 副本
        </button>
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !result ? (
        <p role="status">正在读取文件…</p>
      ) : result.issue && !result.baseline && !result.saved ? (
        <p>路径无法安全定位，未展开正文。</p>
      ) : (
        <Compare
          key={String(original)}
          before={original ? result.original : result.baseline}
          after={result.saved}
        />
      )}
    </section>
  );
}

/** 文件缺失和空文件必须分别说明，即便两者都没有可呈现的行。 */
function size(file?: DevelopmentFile) {
  return !file
    ? "不存在"
    : file.size === 0
      ? "空文件"
      : file.size.toLocaleString() + " 字节";
}

/** 单侧被安全规则拦截时不渲染另一侧正文，避免将无法比较误解为全部新增。 */
function Compare({
  before,
  after,
}: {
  before?: DevelopmentFile;
  after?: DevelopmentFile;
}) {
  const reason = before?.reason ?? after?.reason;
  return (
    <>
      <small>
        {size(before)} → {size(after)}
      </small>
      {reason ? (
        <p>{reason}</p>
      ) : before?.text === after?.text ? (
        <p>两侧内容一致。</p>
      ) : !before?.size && !after?.size ? (
        <p>{after ? "新增空文件" : "删除空文件"}</p>
      ) : (
        <Lines before={before?.text ?? ""} after={after?.text ?? ""} />
      )}
    </>
  );
}

// 每页控制 DOM 规模，默认呈现变更及前后三行，必要时展开完整上下文。
const pageSize = 240;
/** 同时提供行号、正负符号与颜色，明确显示行尾差异。 */
function Lines({ before, after }: { before: string; after: string }) {
  const [full, expand] = useState(false),
    [page, move] = useState(0);
  const diff = useMemo(() => developmentLines(before, after), [before, after]);
  const lines = useMemo(
    () =>
      full
        ? diff.rows
        : diff.rows.filter((_, i, all) => {
            for (
              let k = Math.max(0, i - 3);
              k <= Math.min(i + 3, all.length - 1);
              k++
            )
              if (!all[k].left || !all[k].right) return true;
            return false;
          }),
    [full, diff],
  );
  const pages = Math.ceil(lines.length / pageSize);
  return (
    <>
      <div className="chat-project-diff-actions">
        <strong>
          +{diff.added} / −{diff.removed}
        </strong>
        {lines.length < diff.rows.length || full ? (
          <button
            className="link"
            onClick={() => {
              expand(!full);
              move(0);
            }}
          >
            {full ? "仅看变更" : "完整上下文"}
          </button>
        ) : null}
        {pages > 1 && (
          <>
            <button
              className="link"
              disabled={!page}
              onClick={() => move(page - 1)}
            >
              上一页
            </button>
            {page + 1}/{pages}
            <button
              className="link"
              disabled={page + 1 >= pages}
              onClick={() => move(page + 1)}
            >
              下一页
            </button>
          </>
        )}
      </div>
      {diff.coarse && <small>变更范围较大，中间区间按整段替换展示。</small>}
      <div
        className="chat-project-diff-code"
        key={page + ":" + full}
        tabIndex={0}
        aria-label="逐行对比"
      >
        {lines.slice(page * pageSize, (page + 1) * pageSize).map((r, i) => {
          const sign = !r.left ? "+" : !r.right ? "−" : " ";
          const prev = lines[page * pageSize + i - 1];
          return (
            <div
              key={i}
              data-sign={sign}
              className={
                r.left && prev?.left && r.left > prev.left + 1 ? "gap" : ""
              }
            >
              <i>{r.left}</i>
              <i>{r.right}</i>
              <b>{sign}</b>
              <code>
                {r.text.replace(/\r?\n$/, "").replaceAll("\r", "␍")}
                {r.text.endsWith("\r\n") ? (
                  <em> CRLF</em>
                ) : !r.text.endsWith("\n") ? (
                  <em> 无末行换行</em>
                ) : null}
              </code>
            </div>
          );
        })}
      </div>
    </>
  );
}
