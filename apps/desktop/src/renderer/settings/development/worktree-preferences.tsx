import { useEffect, useState } from "react";
import {
  draftChoices,
  type ChatReplies,
  type FolderProject,
  type ManagedTree,
  type TreePolicy,
  type TreeRule,
  type TreeScripts,
} from "@orbit/protocol";
import { NativeSelect, Option, Toggle } from "../../shared/components";
import {
  Flag,
  Group,
  Pick,
  ScopeCheck,
  usePreset,
} from "../preference-controls";
import { previewPath } from "../extensions/connection-preview";
import { EnvironmentScripts } from "./environment-scripts";

type Chats = ChatReplies["chatList"];

/** 只在 Worktrees 页请求环境、目录和置顶元数据。读取失败时不把保护状态推断为否。 */
export function useTreeScope(enabled: boolean, revision: number) {
  const [info, set] = useState<{
      projects: FolderProject[];
      list: Chats;
      policy: TreePolicy;
    }>(),
    [error, fail] = useState(false);
  const [retry, reload] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    set(undefined);
    fail(false);
    void Promise.all([
      window.hub.call({ op: "chatFolders" }),
      window.hub.call({ op: "chatList" }),
      window.hub.call({ op: "treePolicy", action: { kind: "read" } }),
    ]).then(
      ([projects, list, policy]) => {
        if (live) set({ projects, list, policy });
      },
      () => {
        if (live) fail(true);
      },
    );
    return () => {
      live = false;
    };
  }, [enabled, revision, retry]);
  return { info, error, refresh: () => reload(retry + 1) };
}

/** 新建关联工作树的无授权聊天，仍需在项目对话中单独审批。 */
export function TreeChat({
  item,
  list,
  openChat,
}: {
  item: ManagedTree;
  list?: Chats;
  openChat: (id: string) => void;
}) {
  const [ack, check] = useState(false),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const [confirm, ask] = useState(false);
  const pinned = item.chats.filter((c) =>
    list?.threads.some((t) => t.id === c.id && t.pinned),
  );
  const active = item.chats.some((c) => list?.running.includes(c.id));
  return (
    <>
      <p className="preference-hint">
        {!list
          ? "置顶状态未知"
          : pinned.length
            ? "置顶聊天 · " + pinned.map((t) => t.title).join("、")
            : "无已知置顶聊天"}{" "}
        ·{" "}
        {active
          ? "有运行中的会话"
          : item.chats.length
            ? "存在关联聊天"
            : "无已知关联"}
        。清理需重新检查保护条件。
      </p>
      <button
        className="btn"
        disabled={!item.target || !item.base}
        onClick={() => {
          ask(true);
          check(false);
          fail("");
        }}
      >
        在此工作树中新建聊天
      </button>
      {confirm && (
        <ScopeCheck
          title="在指定工作树中新建聊天？"
          close={() => ask(false)}
          action="新建聊天"
          reason={error || "进入项目对话后，另行确认开发授权。"}
          confirm={
            ack && !busy
              ? async () => {
                  if (!item.target) return;
                  wait(true);
                  try {
                    openChat(
                      await window.hub.call({
                        op: "treeChat",
                        projectId: item.target.projectId,
                        folderId: item.target.folderId,
                        worktree: item.id,
                      }),
                    );
                    ask(false);
                  } catch (e) {
                    fail((e as Error).message);
                  } finally {
                    wait(false);
                  }
                }
              : undefined
          }
        >
          <p>
            {item.target?.project} · 基准 {item.base?.slice(0, 12)}
          </p>
          <p>目标 · {item.path}</p>
          <label className="preference-check">
            <input
              type="checkbox"
              checked={ack}
              onChange={(e) => check(e.target.checked)}
            />
            已核对目标，不继承关联聊天的授权、未提交更改或草稿。
          </label>
        </ScopeCheck>
      )}
    </>
  );
}

/** 自动清理在创建后筛选，任何选项都不能绕过系统确认、占用检查或删除前重新预查。 */
function CleanupPreview({
  trees,
  list,
  policy,
}: {
  trees: ManagedTree[];
  list?: Chats;
  policy?: TreePolicy;
}) {
  const { flag, save } = usePreset();
  const [ask, confirm] = useState(""),
    [count, input] = useState(String(policy?.keep ?? 10));
  const [notice, say] = useState("");
  const auto = flag("cleanTree"),
    prompt = flag("askDelete", true);
  const valid =
    /^[1-9]\d*$/.test(count) && Number.isSafeInteger(+count) && +count <= 10000;
  const protectedCount = trees.filter(
    (t) => !list || t.blocked || !t.target || !t.usage || t.chats.length,
  ).length;
  return (
    <Group
      title="清理偏好"
      scope="local"
      note="创建新工作树后，根据保留数量筛选旧目录。每个候选都需核对目标并通过系统确认。"
    >
      <Option
        title="自动删除旧工作树"
        hint="按创建先后检查空闲目录，运行中或有关联聊天的目录不会自动删除。"
      >
        <Toggle
          label="自动删除旧工作树"
          on={auto}
          change={(v) =>
            v ? void save("cleanTree", true) : confirm("关闭自动清理预设")
          }
        />
      </Option>
      {auto && (
        <>
          <Option
            title="保留数量上限"
            hint={
              valid
                ? "已登记 " +
                  trees.length +
                  " 个，保护或待核对 " +
                  protectedCount +
                  " 个，超出 " +
                  Math.max(0, trees.length - Number(count)) +
                  " 个。实际可清理数需逐一预查。"
                : "请输入至少为 1 的整数，最多 10000。"
            }
          >
            <input
              aria-label="保留数量上限"
              type="number"
              className="input"
              min={1}
              step={1}
              value={count}
              onChange={(e) => input(e.target.value)}
            />
            <button
              className="btn"
              disabled={!valid}
              onClick={async () => {
                try {
                  const stored = await window.hub.call({
                    op: "treePolicy",
                    action: { kind: "keep", count: +count },
                  });
                  say("已保存上限 " + stored.keep);
                } catch {
                  say("保存失败");
                }
              }}
            >
              保存上限
            </button>
          </Option>
          {notice && <p role="status">{notice}</p>}
        </>
      )}
      <Option
        title="手动删除前询问"
        hint="即便选择不再询问，Orbit 仍保留预查和系统确认。"
      >
        <Toggle
          label="手动删除前询问"
          on={prompt}
          change={(v) =>
            v ? void save("askDelete", true) : confirm("不再询问")
          }
        />
      </Option>
      <details>
        <summary>删除前的恢复快照</summary>
        <p>
          单独确认后，在原仓库 refs/orbit/worktree-snapshots
          下为干净且已有分支保留的提交创建本地引用。清理中断仍会保留，镜像推送可能包含此引用。未提交变更、仅暂存的修改及忽略文件都会阻止删除。恢复前重新核对提交是否仍存在，无法还原本地未提交文件。
        </p>
      </details>
      {ask && (
        <ScopeCheck
          title={ask + "？"}
          close={() => confirm("")}
          action="确认预设"
          confirm={() => {
            void save(ask === "不再询问" ? "askDelete" : "cleanTree", false);
            confirm("");
          }}
        >
          {ask === "不再询问"
            ? "省略清理前的额外提醒，不会跳过手动清理保护。"
            : "停用自动清理偏好后，全部目录仍由你手动管理。"}
        </ScopeCheck>
      )}
    </Group>
  );
}

/** 以目录身份区分同名仓库，已失效的目录保留可见状态并禁止修改。 */
export function WorktreePreferences({
  trees,
  scope,
}: {
  trees: ManagedTree[];
  scope: ReturnType<typeof useTreeScope>;
}) {
  const { choice, flag } = usePreset();
  const [scripts, remember] = useState<Record<string, TreeScripts>>({});
  const [root, write] = useState(""),
    [paths, change] = useState<Record<string, string>>({}),
    [query, search] = useState(""),
    [active, select] = useState("");
  const [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [target, ask] = useState("");
  useEffect(() => {
    if (scope.info) {
      write(scope.info.policy.home ?? "");
      change(scope.info.policy.rules);
    }
  }, [scope.info]);
  const rows =
    scope.info?.projects.flatMap((p) =>
      p.folders.map((f) => ({
        ...f,
        projectId: p.id,
        project: p.name,
        key: p.id + ":" + f.id,
      })),
    ) ?? [];
  const shown = rows.filter((f) =>
    (f.name + " " + f.project + " " + f.path)
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const folder = shown.find((r) => r.key === active) ?? shown[0];
  const absolute = !root || previewPath(root);
  const selection = rows.find((r) => r.key === target);
  /** 自定义目录由系统选择器最终确认。 */
  async function saveRoot() {
    wait(true);
    try {
      const result = await window.hub.call({
        op: "treePolicy",
        action: { kind: "home", home: root },
      });
      write(result.home ?? "");
      fail("已保存，现有工作树位置未变。");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  /** 按目录身份保存单条规则，失败按已确认的上次状态回滚。 */
  async function saveRule(row: (typeof rows)[number], rule: string) {
    const before = paths;
    change({ ...before, [row.key]: rule });
    wait(true);
    try {
      const result = await window.hub.call({
        op: "treePolicy",
        action: {
          kind: "rule",
          projectId: row.projectId,
          folderId: row.id,
          rule: rule ? (rule as TreeRule) : null,
        },
      });
      change(result.rules);
    } catch {
      change(before);
      fail("规则保存失败。");
    } finally {
      wait(false);
    }
  }
  /** 只把经手动选择的根目录回填为预览。 */
  async function browse() {
    wait(true);
    fail("");
    try {
      const result = await window.hub.call({
        op: "previewFolder",
        purpose: "worktrees",
      });
      if (result) write(result);
    } catch {
      fail("目录选择失败，请重试。");
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <Group
        title="创建工作树"
        scope="local"
        note="只影响之后创建的工作树，建立时再次确认目录和 Git 操作。"
      >
        <Option
          title="工作树根目录"
          hint={
            absolute
              ? "留空使用默认位置。已有工作树不会移动。"
              : "请输入绝对路径，不能包含父级跳转。"
          }
        >
          <input
            aria-label="工作树根目录"
            className="input"
            value={root}
            disabled={!scope.info || busy}
            placeholder="默认位置"
            maxLength={1024}
            onChange={(e) => write(e.target.value)}
          />
          <button
            className="btn"
            disabled={!scope.info || busy}
            onClick={() => void browse()}
          >
            选择根目录
          </button>
          <button className="link" disabled={!root} onClick={() => write("")}>
            恢复默认位置
          </button>
          <button
            className="btn"
            disabled={!scope.info || busy || !absolute}
            onClick={() => void saveRoot()}
          >
            保存根目录
          </button>
        </Option>
        {error && <p role="alert">{error}</p>}
        <Flag
          id="fetchTree"
          title="创建前获取远程更新"
          hint={
            flag("fetchTree")
              ? "仅支持指定公共 HTTPS 仓库，确认后先获取 origin 跟踪引用。网络或身份检查失败时停止创建。"
              : "不影响已有引用。"
          }
        />
        <Pick
          id="createTree"
          title="创建工作树的偏好"
          hint="仓库单独设置时优先使用仓库规则。"
        />
      </Group>
      <CleanupPreview
        key={scope.info ? "loaded" : "loading"}
        trees={trees}
        list={scope.info?.list}
        policy={scope.info?.policy}
      />
      <Group
        title="仓库规则"
        note="按真实目录身份保存，创建目录和执行脚本仍需另行授权。"
      >
        {rows.map((row) => (
          <Option
            key={row.key}
            title={row.project + " / " + row.name}
            hint={row.path + (row.available ? "" : " · 目录已失效")}
          >
            <NativeSelect
              disabled={busy || !row.available}
              aria-label={"创建规则 " + row.name}
              value={paths[row.key] ?? ""}
              onChange={(e) => {
                if (e.target.value === "需要时询问") ask(row.key);
                else void saveRule(row, e.target.value);
              }}
            >
              <option value="">使用默认 · {choice("createTree")}</option>
              {draftChoices.createTree.map((rule) => (
                <option key={rule}>{rule}</option>
              ))}
            </NativeSelect>
            <button
              className="link"
              disabled={busy || !paths[row.key]}
              onClick={() => void saveRule(row, "")}
            >
              恢复继承
            </button>
          </Option>
        ))}
        {!rows.length && (
          <p>{scope.info ? "暂无可设置的仓库。" : "尚无可用目录清单。"}</p>
        )}
        <p className="preference-hint">
          始终允许仅针对所选仓库。仅有本地改动时需先检查工作区，失败时保持未判定。从不创建不影响已登记目录。
        </p>
        {selection && (
          <ScopeCheck
            title="需要时询问"
            close={() => ask("")}
            action="使用此规则"
            confirm={() => {
              void saveRule(selection, "需要时询问");
              ask("");
            }}
          >
            来源 · {selection.path}。目标 ·{" "}
            {absolute ? root || "默认位置" : "根目录无效"}
            。如需隔离修改，创建前单独询问。
          </ScopeCheck>
        )}
      </Group>
      <Group title="环境项目">
        <div className="pref-toolbar">
          <input
            type="search"
            aria-label="搜索环境项目"
            className="input"
            value={query}
            placeholder="搜索项目或目录"
            onChange={(e) => search(e.target.value)}
          />
          <NativeSelect
            aria-label="环境项目"
            disabled={!shown.length}
            value={folder?.key ?? ""}
            onChange={(e) => select(e.target.value)}
          >
            {shown.map((f) => (
              <option key={f.key} value={f.key}>
                {f.project} / {f.name}
                {f.available ? "" : " · 不可用"}
              </option>
            ))}
          </NativeSelect>
        </div>
        {scope.error ? (
          <button className="link" onClick={scope.refresh}>
            环境项目加载失败，重试
          </button>
        ) : !folder ? (
          <p>{scope.info ? "没有匹配的项目目录" : "读取中…"}</p>
        ) : (
          <p>
            {folder.path} · {folder.available ? "可用" : "目录失效"}
          </p>
        )}
      </Group>
      {scope.info?.policy.recover
        .filter((c) => c.key === folder?.key)
        .map((c) => (
          <Option
            key={c.id}
            title={c.ref ? "提交恢复快照" : "提交恢复点"}
            hint={new Date(c.time).toLocaleString() + " · " + (c.ref ?? c.head)}
          >
            <button
              className="btn"
              disabled={busy || !folder?.available}
              onClick={async () => {
                if (!folder) return;
                wait(true);
                try {
                  const id = await window.hub.call({
                    op: "chatWorktree",
                    projectId: folder.projectId,
                    folderId: folder.id,
                    action: { kind: "create", restore: c.id },
                  });
                  if (id) fail("已在新的工作树中恢复。请刷新清单。");
                } catch (e) {
                  fail((e as Error).message);
                } finally {
                  wait(false);
                }
              }}
            >
              恢复到新工作树
            </button>
          </Option>
        ))}
      <EnvironmentScripts
        key={folder?.key ?? "empty"}
        saved={
          folder
            ? (scripts[folder.key] ?? scope.info?.policy.scripts[folder.key])
            : undefined
        }
        onSave={(s) => {
          if (folder) remember((prev) => ({ ...prev, [folder.key]: s }));
        }}
        project={folder?.key}
        source={folder?.available ? folder.path : ""}
        trees={trees.filter(
          (t) =>
            folder &&
            t.target?.projectId === folder.projectId &&
            t.target.folderId === folder.id,
        )}
      />
    </>
  );
}
