import { useState } from "react";
import type { ChatReplies } from "@orbit/protocol";
import { NativeSelect, Sheet } from "../../shared/components";
import { developmentLines } from "../../development/development-lines";

type Summary = NonNullable<ChatReplies["chatGitSummary"]>;
/** 按当前直接开发授权读取完整 Git 状态。仅在点选后读取该文件的 HEAD、暂存及当前版本。 */
export function GitReview({
  id,
  version,
  projectId,
}: {
  id: string;
  version: string;
  projectId: string;
}) {
  const [opened, open] = useState(false),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const [scope, select] = useState<"all" | "staged" | "unstaged">("all");
  const [result, set] = useState<Summary>();
  const [filter, search] = useState(""),
    [limit, more] = useState(50);
  /** 重新查询复核授权及工作区，选择失败不沿用前一份正文。 */
  async function read(file?: string) {
    wait(true);
    fail("");
    open(true);
    set((prev) => (prev ? { ...prev, comparison: undefined } : undefined));
    try {
      const data = await window.hub.call({
        op: "chatGitSummary",
        id,
        version,
        projectId,
        review: { file },
      });
      if (!data) throw Error("无可用 Git 仓库");
      set(data);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const rows =
    result?.files.filter(
      (f) =>
        (scope === "all" || f[scope]) &&
        f.path.toLowerCase().includes(filter.toLowerCase()),
    ) ?? [];
  const diff = rows.some((f) => f.path === result?.comparison?.file)
    ? result?.comparison
    : undefined;
  const before = scope === "unstaged" ? diff?.index : diff?.before;
  const after = scope === "staged" ? diff?.index : diff?.after;
  return (
    <>
      <button className="link" disabled={busy} onClick={() => void read()}>
        查看 Git 差异
      </button>
      {opened && (
        <Sheet
          title="Git 差异"
          wide
          center
          close={() => {
            if (!busy) {
              open(false);
              set(undefined);
            }
          }}
        >
          <p>
            当前直接开发目录，包含会话外的更改。未跟踪文件按新增展示。忽略文件和子模块不展开，冲突文件不推断暂存版本。
          </p>
          <p>
            {result?.branch} · {result?.total ?? 0}{" "}
            个变化。选择文件后只在本机查看，每个版本最多 128 KiB。
          </p>
          <NativeSelect
            aria-label="Git 比较范围"
            disabled={busy}
            value={scope}
            onChange={(e) => {
              select(e.target.value as typeof scope);
              more(50);
            }}
          >
            <option value="all">全部变化 · HEAD → 工作区</option>
            <option value="staged">已暂存 · HEAD → 暂存区</option>
            <option value="unstaged">未暂存 · 暂存区 → 工作区</option>
          </NativeSelect>
          <p>当前范围 {rows.length} 个文件</p>
          <input
            className="input"
            type="search"
            aria-label="搜索 Git 差异"
            placeholder="筛选文件"
            value={filter}
            onChange={(e) => {
              more(50);
              search(e.target.value);
            }}
          />
          <div className="pref-toolbar">
            {rows.slice(0, limit).map((f) => (
              <button
                key={f.path}
                className="link"
                disabled={busy}
                onClick={() => void read(f.path)}
              >
                {scope === "all"
                  ? [
                      f.staged && "已暂存 " + f.staged,
                      f.unstaged && "未暂存 " + f.unstaged,
                    ]
                      .filter(Boolean)
                      .join(" / ")
                  : f[scope]}{" "}
                · {f.path}
              </button>
            ))}
            {rows.length > limit && (
              <button className="link" onClick={() => more(limit + 50)}>
                显示更多
              </button>
            )}
          </div>
          {busy && <p role="status">正在读取…</p>}
          {error && <p role="alert">{error}</p>}
          {diff && before && after && (
            <>
              <h3>
                {diff.file} · {diff.head.slice(0, 12)}
              </h3>
              <pre className="pref-text">
                {before.reason ||
                  after.reason ||
                  (before.text === after.text
                    ? "无文本差异，可能仅暂存区、文件属性或存在性有变化。"
                    : developmentLines(before.text ?? "", after.text ?? "")
                        .rows.map(
                          (l) =>
                            (l.left ? (l.right ? "  " : "- ") : "+ ") +
                            l.text.replace(/([^\n])$/, "$1 ↵\n"),
                        )
                        .join(""))}
              </pre>
            </>
          )}
        </Sheet>
      )}
    </>
  );
}
