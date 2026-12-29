import { useEffect, useState } from "react";
import { ArrowUpRight, FolderOpen, GitBranch, RefreshCw } from "lucide-react";
import {
  assetSize,
  type DirectoryUsage,
  type ChatReplies,
  type DiskReport,
  type ManagedTree,
  type Replies,
} from "@orbit/protocol";
import { Badge, Option } from "../../shared/components";
import { PageLoading } from "../../shared/loading";
import { StorageLocation } from "../../data/resource-center";
import { ConversationStorage, StorageTotal } from "../../data/conversation-storage";
import { Cleanup } from "../../data/cleanup";
import type { SettingsSection } from "../settings";
import { TreeChat, useTreeScope, WorktreePreferences } from "../development/worktree-preferences";
import { EnvironmentSettings } from "../development/environment-settings";
import type { PreferenceProps } from "../desktop-preferences";

const { call } = window.hub;
/** 文件体积统计失败、部分完成和空目录分开显示。 */
function usage(value?: DirectoryUsage) {
  if (!value || (value.incomplete && !value.files)) return "未能统计";
  return (value.incomplete ? "至少 " : "") + assetSize(value.bytes);
}

/** 页面只传工作树编号，所有检查、打开目录和清理都在原有权限边界内执行。 */
function Tree({
  item,
  list,
  openChat,
  refresh,
}: {
  item: ManagedTree;
  list?:ChatReplies["chatList"];
  openChat: (id: string) => void;
  refresh: () => void;
}) {
  const [result, show] = useState<Replies["treeCheck"]>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  /** 只读预查不占用正式票据。清理时仍须重新预览和通过系统确认。 */
  async function action(kind: "check" | "open" | "remove") {
    if (!item.target || busy) return;
    const { projectId, folderId } = item.target;
    const target = { projectId, folderId, worktree: item.id };
    wait(true);
    fail("");
    try {
      if (kind === "check") show(await call({ op: "treeCheck", ...target }));
      else if (kind === "open") await call({ op: "chatWorktreeOpen", ...target });
      else if (
        await call({
          op: "chatWorktree",
          projectId,
          folderId,
          action: { kind: "remove", worktree: item.id },
        })
      )
        refresh();
    } catch (e) {
      fail((e as Error).message);
      show(undefined);
    } finally {
      wait(false);
    }
  }
  const blocked = item.blocked || result?.blocked;
  return (
    <section className="pref-detail">
      <div className="between">
        <b>
          <GitBranch size={14} /> {item.target?.project ?? "未关联项目"} · {item.id.slice(0, 8)}
        </b>
        <Badge tone={blocked ? "orange" : result ? "green" : ""}>
          {blocked ? "暂不可清理" : result ? "已通过预查" : "未预查"}
        </Badge>
      </div>
      <p>{item.path}</p>
      {item.target && <small>来源 · {item.target.source}</small>}
      <p>
        基准 {item.base?.slice(0, 12) ?? "未知"} {result && "→ " + result.head.slice(0, 12)} ·{" "}
        {usage(item.usage)}
      </p>
      {item.chats.length ? (
        <div className="pref-toolbar">
          {item.chats.map((c) => (
            <button className="link" key={c.id} onClick={() => openChat(c.id)}>
              {c.title}
              <ArrowUpRight size={14} />
            </button>
          ))}
        </div>
      ) : (
        <p className="note">未关联已保存的对话</p>
      )}
      <TreeChat item={item} list={list} openChat={openChat} />
      {(error || blocked) && (
        <p role="status" className="danger">
          {error || blocked}
        </p>
      )}
      {item.target && (
        <div className="pref-toolbar">
          <button className="btn" disabled={busy || !item.base} onClick={() => void action("open")}>
            <FolderOpen size={15} />
            打开目录
          </button>
          <button
            className="btn"
            disabled={busy || !!item.blocked}
            onClick={() => void action("check")}
          >
            检查清理条件
          </button>
          <button
            className="btn"
            disabled={busy || !!blocked || !result}
            onClick={() => void action("remove")}
          >
            清理工作树
          </button>
        </div>
      )}
    </section>
  );
}
type DiskProps = PreferenceProps & {
  openSection: (section: SettingsSection) => void;
  openChat: (id: string) => void;
  section: SettingsSection;
};
/** 统一读取设备报告，不把已包含在聊天目录中的媒体作为另一份额外占用。 */
export function DiskSettings({ openSection, openChat, section, prefs, change }: DiskProps) {
  const [report, set] = useState<DiskReport>();
  const [error, fail] = useState("");
  const [rev, reload] = useState(0);
  const [cleanup, clean] = useState(false);
  const [query, search] = useState("");
  const inventory = section === "trees";
  const treeScope = useTreeScope(inventory, rev);
  useEffect(() => {
    let live = true;
    set(undefined);
    fail("");
    void call({ op: "diskReport" }).then(
      (v) => {
        if (live) set(v);
      },
      (e) => {
        if (live) fail(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [rev]);
  /** 改变存储位置、清理或重试后重新扫描。 */
  function refresh() {
    reload((n) => n + 1);
  }
  const trees = report?.trees.filter((t) =>
    [t.target?.project, t.path, t.target?.source, ...t.chats.map((c) => c.title)]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const total = report?.trees.reduce((n, item) => n + (item.usage?.bytes ?? 0), 0) ?? 0;
  const partial =
    report?.incomplete || report?.trees.some((item) => !item.usage || item.usage.incomplete);
  const sessions = report?.sessions;
  return (
    <>
      {inventory && <EnvironmentSettings {...{ prefs, change }} />}
      <div className="pref-toolbar">
        {inventory ? (
          <input
            className="input"
            type="search"
            aria-label="搜索工作树"
            placeholder="搜索项目、路径或对话"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        ) : (
          <h3>本机文件占用</h3>
        )}
        <span className="flex" />
        <button className="btn" disabled={!report && !error} onClick={refresh}>
          <RefreshCw size={14} />
          重新统计
        </button>
      </div>
      {error ? (
        <p role="alert" className="danger">
          {error}
        </p>
      ) : !report ? (
        <PageLoading variant="section" label="正在读取本机文件大小" />
      ) : inventory ? (
        <>
          <p className="note">
            已登记和保留的目录共 {report.trees.length}{" "}
            个。清理均需确认。独立工作树创建入口在 macOS 项目对话的直接开发设置中。
          </p>
          {report.incomplete && <p className="danger">部分登记目录不可读，列表可能不完整。</p>}
          {!trees?.length && <p className="note">{query ? "没有匹配项" : "暂无工作树"}</p>}
          {trees?.map((t) => (
            <Tree
              key={t.id}
              item={t}
              list={treeScope.info?.list}
              openChat={openChat}
              refresh={refresh}
            />
          ))}
        </>
      ) : (
        <>
          <StorageTotal report={report} />
          <Option title="上次更新时间" hint="本次文件占用统计完成时间，不代表整盘容量。">
            <time dateTime={new Date(report.scannedAt).toISOString()}>
              {new Date(report.scannedAt).toLocaleString()} ·{" "}
              {partial ||
              !sessions?.usage ||
              sessions.usage.incomplete ||
              report.protection.unknown ||
              report.database.bytes === undefined
                ? "部分数据不可用"
                : "统计完整"}
            </time>
          </Option>
          <Option title="SQLite 主库与预写日志" hint={report.database.path}>
            {report.database.bytes === undefined ? "不可用" : assetSize(report.database.bytes)}
          </Option>
          <Option title="聊天副本" hint={sessions?.path}>
            {usage(sessions?.usage)}
          </Option>
          <Option title="其中的附件与图片" hint="已计入聊天副本，无需重复相加。">
            {sessions?.usage && !sessions.usage.incomplete
              ? assetSize(sessions.usage.media)
              : "未能完整统计"}
          </Option>
          <Option title="同机保护副本" hint={report.protection.count + " 份 · 保存在主库旁"}>
            {report.protection.unknown ? "未能完整统计" : assetSize(report.protection.bytes)}
          </Option>
          <Option
            title="上次加密备份"
            hint={
              report.lastBackup
                ? new Date(report.lastBackup.time).toLocaleString() +
                  " · 按创建回执，不检查文件是否仍在"
                : "暂无成功记录"
            }
          >
            {report.lastBackup ? assetSize(report.lastBackup.bytes) : "—"}
          </Option>
          <Option title="独立工作树" hint={report.trees.length + " 个 · 不计来源仓库"}>
            {partial ? (total ? "至少 " + assetSize(total) : "未能完整统计") : assetSize(total)}
            <button className="btn" onClick={() => openSection("trees")}>
              管理工作树
            </button>
          </Option>
          <p className="note">
            按普通文件逻辑字节统计，忽略符号链接。部分目录不可用或扫描达到上限时仅显示已核对的体积。数据库内含对话和附件记录。
          </p>
          <div className="pref-toolbar">
            <button className="btn" onClick={() => clean(true)}>
              预览清理
            </button>
            <button className="btn" onClick={() => openSection("archive")}>
              已归档的聊天
            </button>
            <button className="link" onClick={() => openSection("data")}>
              管理备份与迁移
            </button>
          </div>
          <ConversationStorage key={report.scannedAt} at={report.scannedAt} />
        </>
      )}
      {inventory && <WorktreePreferences trees={report?.trees ?? []} scope={treeScope} />}
      {!inventory && <StorageLocation changed={refresh} />}
      {cleanup && (
        <Cleanup
          close={() => {
            clean(false);
            refresh();
          }}
        />
      )}
    </>
  );
}
