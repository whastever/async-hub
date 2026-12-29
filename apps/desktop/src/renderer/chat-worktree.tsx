import { useEffect, useState } from "react";
import {
  branchIssue,
  type ChatReplies,
} from "../../../../packages/protocol/src";

/** 工作树由引擎枚举和校验。页面只能选择登记编号，不能指定检出或删除路径。 */
export function WorktreePicker({
  projectId,
  folderId,
  value,
  choose,
  setup,
  setSetup,
  active,
  busy,
  setBusy,
  blocked,
}: {
  projectId: string;
  folderId: string;
  value: string;
  choose: (id: string) => void;
  setup: string;
  setSetup: (v: string) => void;
  active?: string;
  busy: boolean;
  setBusy: (v: boolean) => void;
  blocked: boolean;
}) {
  const [state, setState] = useState<ChatReplies["chatWorktrees"]>();
  const [suffix, name] = useState("");
  const branchError = suffix ? branchIssue((state?.prefix ?? "") + suffix) : "";
  const blockedRule =
    state?.rule === "从不创建" ||
    (state?.rule === "仅有本地改动时允许" && !state.dirty);
  const [branch, setBranch] = useState("");
  const [error, fail] = useState("");
  const [revision, refresh] = useState(0);
  const selected = state?.items.find((item) => item.id === value);
  const target = { projectId, folderId };
  useEffect(() => {
    let live = true;
    setState(undefined);
    fail("");
    window.hub
      .call({ op: "chatWorktrees", projectId, folderId })
      .then((data) => {
        if (!live) return;
        setState(data);
        if (!data.branches.includes(branch)) setBranch("");
        if (
          value &&
          !data.items.some((item) => item.id === value && !item.error)
        )
          choose("");
      })
      .catch((e) => {
        if (live) {
          choose("");
          fail(e.message);
        }
      });
    return () => {
      live = false;
    };
  }, [projectId, folderId, revision]);
  /** 创建和清理均须经过系统确认，取消不改变当前授权。 */
  async function manage(kind: "create" | "remove" | "open") {
    fail("");
    setBusy(true);
    try {
      if (kind === "open") {
        await window.hub.call({
          op: "chatWorktreeOpen",
          ...target,
          worktree: value,
        });
        return;
      }
      const id = await window.hub.call({
        op: "chatWorktree",
        ...target,
        action:
          kind === "create"
            ? { kind, branch: branch || undefined, suffix: suffix || undefined }
            : { kind, worktree: value },
      });
      if (!id) return;
      choose(kind === "create" ? id : "");
      if (kind === "create") {
        name("");
        try {
          const excess = await window.hub.call({
            op: "treeExcess",
            created: id,
          });
          for (const candidate of excess) {
            const done = await window.hub.call({
              op: "chatWorktree",
              projectId: candidate.projectId,
              folderId: candidate.folderId,
              action: {
                kind: "remove",
                excess: true,
                worktree: candidate.worktree,
              },
            });
            if (!done) break;
          }
        } catch {
          fail("已创建新目录。超出上限的目录未全部清理，请到设置逐项检查。");
        }
      }
      refresh((n) => n + 1);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="chat-worktrees">
      {state && (
        <select
          aria-label="起始分支"
          className="input"
          value={branch}
          disabled={busy || blocked}
          onChange={(e) => setBranch(e.target.value)}
        >
          <option value="">当前 HEAD · {state.head.slice(0, 8)}</option>
          {state.branches.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
      )}
      {state && (
        <>
          <small>
            创建规则 · {state.rule} ·{" "}
            {state.dirty ? "来源工作区有本地改动" : "未检测到本地改动"}
          </small>
          <input
            aria-label="新建工作树分支名称"
            placeholder="分支名（可选），留空使用分离 HEAD"
            disabled={busy || blocked}
            className="input"
            value={suffix}
            onChange={(e) => name(e.target.value)}
            maxLength={150}
          />
          {suffix && (
            <small>
              {branchError ||
                "将新建本地分支 · " + (state.prefix ?? "") + suffix}
            </small>
          )}
        </>
      )}
      <div className="chat-access-modes">
        <button
          className="btn"
          disabled={blocked || busy || !state || blockedRule || !!branchError}
          onClick={() => void manage("create")}
        >
          新建工作树
        </button>
        <button
          className="link"
          disabled={busy}
          onClick={() => refresh((n) => n + 1)}
        >
          刷新
        </button>
      </div>
      {state?.items.map((item) => (
        <label key={item.id}>
          <input
            type="radio"
            name="chat-worktree"
            checked={item.id === value}
            disabled={busy || !!item.error}
            onChange={() => choose(item.id)}
          />
          <span>
            {item.id.slice(0, 8)} ·{" "}
            {item.error ??
              "基准 " + item.base.slice(0, 8) + " → " + item.head?.slice(0, 8)}
            <small>{item.path}</small>
          </span>
        </label>
      ))}
      {!state && !error && <small>正在读取 Git 工作树…</small>}
      {error && <p role="alert">{error}</p>}
      {selected && !selected.error && (
        <>
          <div className="chat-access-modes">
            <button
              className="btn"
              disabled={busy}
              onClick={() => void manage("open")}
            >
              打开目录
            </button>
            <button
              className="btn"
              disabled={busy || active === value}
              onClick={() => void manage("remove")}
            >
              清理工作树
            </button>
          </div>
          {active === value && <small>清理前请先撤销此工作树授权。</small>}
          <details>
            <summary>查看变更（最多 100 项）</summary>
            <pre>{selected.changes?.join("\n") || "暂无变更"}</pre>
          </details>
          <input
            className="input"
            aria-label="初始化命令"
            placeholder="可选 · 初始化命令，例如 sh scripts/setup.sh"
            value={setup}
            maxLength={400}
            onChange={(e) => setSetup(e.target.value)}
            disabled={busy || blocked}
          />
          <small>
            在工作树内离线执行一次，限时 90
            秒。缓存和临时文件请写入工作树，不要输入密钥。失败可重试或留空跳过。
          </small>
        </>
      )}
    </div>
  );
}
