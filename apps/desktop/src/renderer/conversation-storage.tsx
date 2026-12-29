import { storageEstimate } from "./storage-estimate";
import { useEffect, useState } from "react";
import {
  assetSize,
  type ChatReplies,
  type ChatThread,
  type DiskReport,
  type InventoryEntry,
} from "../../../../packages/protocol/src";
import { NativeSelect, Option } from "./components";
import { Group, ScopeCheck } from "./preference-controls";

type Chats = ChatReplies["chatList"];

/** 主库与附件明细已包含在上级，不能作为额外体积相加。 */
export function StorageTotal({ report }: { report: DiskReport }) {
  const { bytes, partial } = storageEstimate(report);
  return (
    <>
      <Option
        title="此设备总占用"
        hint="主库与日志、同机保护副本、聊天副本、独立聊天目录和工作树的逻辑字节。排除重复目录、跨目录重复硬链接、附件子项和备份回执。"
      >
        <strong>
          {partial
            ? bytes
              ? "至少 " + assetSize(bytes)
              : "暂时无法统计"
            : assetSize(bytes)}
        </strong>
      </Option>
      {!!report.standalone?.length && (
        <details>
          <summary>独立聊天目录 · {report.standalone.length} 处</summary>
          {report.standalone.map(({ path, usage }) => (
            <p key={path}>
              {path} ·{" "}
              {usage
                ? (usage.incomplete ? "至少 " : "") + assetSize(usage.bytes)
                : "目录不可用，未计入"}
            </p>
          ))}
        </details>
      )}
    </>
  );
}

/** 将本机逻辑数据与受管副本分列，未发布的字节不推算为零。 */
function inventoryLabel(items: InventoryEntry[]) {
  const published = items.filter((i) => i.mirror !== undefined);
  return (
    "主库 " +
    assetSize(items.reduce((n, i) => n + i.bytes, 0)) +
    " · 已发布 " +
    published.length +
    " 条 " +
    assetSize(published.reduce((n, i) => n + i.mirror!, 0)) +
    " · 待首次发布 " +
    items.filter((i) => i.publication === "待首次发布").length +
    " 条 · 待更新 " +
    items.filter((i) => i.publication === "待更新").length +
    " 条 · 清单异常 " +
    items.filter((i) => i.publication === "清单异常").length +
    " 条"
  );
}

/** 保留每条聊天的独立范围。分支不是子智能体，附件引用数不代表磁盘文件数。 */
function ItemDetails({
  item,
  list,
  usage,
}: {
  item: ChatThread;
  list: Chats;
  usage?: InventoryEntry;
}) {
  const meta = list.meta.find((m) => m.id === item.id);
  const count = list.threads.filter((t) => t.parentId === item.id).length;
  return (
    <details>
      <summary>{item.title}</summary>
      <p>
        {item.archived ? "已归档" : "未归档"} · 更新于{" "}
        {new Date(item.updated).toLocaleString()} ·
        {usage
          ? "主库逻辑数据 " +
            assetSize(usage.bytes) +
            " · " +
            (usage.standalone ? "独立目录" : "受管副本") +
            " · " +
            usage.publication +
            (usage.mirror === undefined
              ? usage.previousMirror === undefined
                ? ""
                : " · 上次发布 " + assetSize(usage.previousMirror)
              : " " + assetSize(usage.mirror))
          : "用量待核对"}
      </p>
      <p>
        附件 {meta?.attachments ?? "未知"} · 直接分支 {count} ·{" "}
        {usage?.agent ? "智能编排或子智能体关联" : "未发现子智能体关联"}
        {item.parentId ? " · 本身为分支" : ""}
      </p>
      {usage && (
        <>
          <p>
            消息 {usage.turns} 轮 · 附件 {usage.attachments} 个 · 主库附件记录{" "}
            {assetSize(usage.attachmentBytes)} · 附件副本{" "}
            {usage.mirror === undefined
              ? "待核对"
              : assetSize(usage.attachmentMirror)}
          </p>
          <p>
            生成图 {usage.generated} 张 · 过程图 {usage.previews} 张 ·
            主库图像编码 {assetSize(usage.sourceImageBytes)} · 已发布图片{" "}
            {usage.mirror === undefined
              ? "待核对"
              : usage.images + " 张 " + assetSize(usage.visualBytes)}{" "}
            · 图表源码 {usage.diagrams} 份 {assetSize(usage.diagramBytes)}
          </p>
          <p>
            关联子智能体 {usage.children.length} 条
            {usage.workflow ? " · 编排步骤" : ""}
            {usage.parent
              ? " · 父会话 " +
                (list.threads.find((t) => t.id === usage.parent)?.title ??
                  "已失效")
              : usage.parentMissing
                ? " · 无法唯一定位父会话"
                : ""}
          </p>
          {!!usage.children.length && (
            <p>
              子会话单独计量 ·{" "}
              {usage.children
                .map(
                  (id) =>
                    list.threads.find((t) => t.id === id)?.title ?? "已失效",
                )
                .join("、")}
            </p>
          )}
        </>
      )}
    </details>
  );
}

/** 将运行、排队与选中集合分别列出，以编号和摘要锁定选择，最终执行仍经系统确认。 */
export function ChatImpact({
  title,
  list,
  items,
  close,
  archive = false,
  done,
}: {
  title: string;
  list: Chats;
  items: ChatThread[];
  close: () => void;
  archive?: boolean;
  done: (message: string) => void;
}) {
  const pending = new Set([
    ...list.running,
    ...list.meta.filter((m) => m.queued).map((m) => m.id),
  ]);
  const available = items.filter((t) => !pending.has(t.id));
  const selected = new Set(available.map((t) => t.id));
  const branches = list.threads.filter(
    (t) => t.parentId && selected.has(t.parentId) && !selected.has(t.id),
  );
  const [limit, more] = useState(20);
  const [inventory, load] = useState<Map<string, InventoryEntry>>();
  const [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [ack, check] = useState(false);
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "chatInventory" }).then(
      (data) => {
        if (live) load(new Map(data.items.map((i) => [i.id, i])));
      },
      () => {
        if (live) fail("无法核对记录，请关闭后刷新。");
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const valid =
    inventory &&
    available.every((t) => {
      const row = inventory.get(t.id);
      return (
        row &&
        row.title === t.title &&
        row.updated === t.updated &&
        row.archived === t.archived
      );
    });
  /** 主进程会另行确认，只有真实执行后才刷新父视图和计数。 */
  async function apply() {
    if (!inventory || !valid || busy || !ack) return;
    wait(true);
    try {
      const result = await window.hub.call({
        op: "chatBatch",
        archive,
        selected: available.map((t) => ({
          id: t.id,
          stamp: inventory.get(t.id)!.stamp,
        })),
      });
      if (result.cancelled) {
        check(false);
        return;
      }
      const reasons = result.skipped
        .slice(0, 6)
        .map(
          (s) =>
            (available.find((t) => t.id === s.id)?.title ?? s.id) +
            " · " +
            s.reason,
        );
      done(
        "已" +
          (archive ? "归档" : "删除") +
          " " +
          result.done +
          " 条 · 跳过 " +
          (result.skipped.length + items.length - available.length) +
          " 条 " +
          reasons.join("、"),
      );
      close();
    } catch {
      fail("处理失败，请关闭后刷新列表核对状态。");
    } finally {
      wait(false);
    }
  }
  return (
    <ScopeCheck
      title={title}
      close={() => {
        if (!busy) close();
      }}
      action={archive ? "确认归档" : "永久删除"}
      reason={
        error || (!valid && inventory ? "数据已变化，请关闭并刷新列表。" : "")
      }
      confirm={
        valid && ack && available.length && !busy
          ? () => void apply()
          : undefined
      }
    >
      <p>
        本机 · 已选 {items.length} 条 · 可处理 {available.length} 条 ·
        跳过运行中或排队 {items.length - available.length} 条
      </p>
      <p>
        {archive
          ? "归档后仍保留聊天与附件。"
          : "永久删除不可撤销，可能移除聊天、转录及关联附件副本。不删除用户原文件或远端记录。"}
      </p>
      <p>
        未选中的直接分支 {branches.length}{" "}
        条，不自动纳入。未选中的智能编排记录和其他聊天的副本保留。
      </p>
      {available.slice(0, limit).map((t) => (
        <ItemDetails
          key={t.id}
          item={t}
          list={list}
          usage={inventory?.get(t.id)}
        />
      ))}
      {available.length > limit && (
        <button className="link" onClick={() => more(limit + 20)}>
          查看更多聊天
        </button>
      )}
      <label className="preference-check">
        <input
          type="checkbox"
          checked={ack}
          onChange={(e) => check(e.target.checked)}
          disabled={!valid || !!error || busy || !available.length}
        />
        {archive
          ? "已核对范围，归档后清除置顶并撤销当前授权"
          : "已核对范围，确认永久删除。受管副本在同步时清除，离线副本或备份可能保留"}
      </label>
    </ScopeCheck>
  );
}

/** 全部范围以当前读取的本机聊天为准，归档入口排除已经归档的记录。 */
export function LocalChatActions({
  list,
  refresh,
}: {
  list: Chats;
  refresh: (message: string) => void;
}) {
  const [action, ask] = useState("");
  const archive = action === "归档全部本机聊天";
  return (
    <>
      {["归档全部本机聊天", "删除全部本机聊天"].map((name, i) => (
        <Option
          key={name}
          title={name}
          hint={i ? "含已归档记录 · 需二次确认" : "已归档记录不重复处理"}
        >
          <button
            className={i ? "btn preference-danger" : "btn"}
            aria-label={name}
            onClick={() => ask(name)}
          >
            {i ? "全部删除" : "全部归档"}
          </button>
        </Option>
      ))}
      {action && (
        <ChatImpact
          title={action + "？"}
          archive={archive}
          list={list}
          items={list.threads.filter((t) => !archive || !t.archived)}
          close={() => ask("")}
          done={refresh}
        />
      )}
    </>
  );
}

/** 聊天清理范围与旧附件清理分开，最后更新时间统一按本次扫描时刻计算。 */
export function ConversationStorage({ at }: { at: number }) {
  const [inventory, load] = useState<ChatReplies["chatInventory"]>();
  const [notice, say] = useState("");
  const [list, set] = useState<Chats>(),
    [error, fail] = useState(false),
    [rev, reload] = useState(0);
  const [days, age] = useState(30),
    [archive, scope] = useState(false),
    [limit, more] = useState(10);
  const [open, view] = useState(false),
    [checking, ask] = useState(false);
  useEffect(() => {
    let live = true;
    void Promise.all([
      window.hub.call({ op: "chatList" }),
      window.hub.call({ op: "chatInventory" }),
    ]).then(
      ([v, rows]) => {
        if (live) {
          set(v);
          load(rows);
        }
      },
      () => {
        if (live) fail(true);
      },
    );
    return () => {
      live = false;
    };
  }, [rev]);
  if (!list || !inventory)
    return error ? (
      <button
        className="link"
        onClick={() => {
          fail(false);
          reload(rev + 1);
        }}
      >
        重试读取聊天明细
      </button>
    ) : (
      <p>读取聊天明细中…</p>
    );
  const usage = new Map(inventory.items.map((i) => [i.id, i]));
  const agents = inventory.items.filter((i) => i.agent);
  const archived = list.threads.filter((t) => t.archived);
  const agentThreads = list.threads.filter((t) => usage.get(t.id)?.agent);
  const unknownParents = agents.filter((i) => i.parentMissing);
  const pictures = inventory.items.filter(
    (i) => i.generated || i.previews || i.diagrams || i.images,
  );
  const pictureThreads = list.threads.filter((t) => {
    const i = usage.get(t.id);
    return i && (i.generated || i.previews || i.diagrams || i.images);
  });
  const taskBytes = inventory.tasks.reduce((n, t) => n + t.bytes, 0);
  const old = (archive ? archived : list.threads)
    .filter((t) => t.updated < at - days * 86400000)
    .sort((a, b) => a.updated - b.updated);
  return (
    <>
      <Group
        title="聊天存储空间明细"
        note="主库按逻辑字节，副本按上次发布清单。分类可能重叠，已计入设备占用，不重复累加。"
      >
        <p>{inventoryLabel(inventory.items)}</p>
        <details>
          <summary>
            子智能体 · {agents.length + inventory.tasks.length} 条
          </summary>
          <p>
            仅统计编排步骤实际关联及导入时明确关联的子会话，独立计入。普通聊天分支不计作子智能体。
          </p>
          <p>
            子会话 {agentThreads.length} 条 · {inventoryLabel(agents)}
          </p>
          {agentThreads.slice(0, limit).map((t) => (
            <ItemDetails
              key={t.id}
              item={t}
              list={list}
              usage={usage.get(t.id)}
            />
          ))}
          <p>
            本机智能体子任务 {inventory.tasks.length} 个 · 主库{" "}
            {assetSize(taskBytes)}
            。包含任务修订、尝试、事件、产物和调度记录的序列化内容。父任务本身不计入。
          </p>
          {inventory.tasks.slice(0, limit).map((t) => (
            <p key={t.id}>
              任务 {t.id.slice(0, 8)} · 父任务 {t.parent.slice(0, 8)}
              {t.missingParent ? "（已失效）" : ""} · 尝试 {t.attempts} 次 ·{" "}
              {assetSize(t.bytes)}
            </p>
          ))}
          {Math.max(agentThreads.length, inventory.tasks.length) > limit && (
            <button className="link" onClick={() => more(limit + 10)}>
              更多子智能体明细
            </button>
          )}
        </details>
        <details>
          <summary>已归档聊天 · {archived.length} 条</summary>
          <p>
            {inventoryLabel(inventory.items.filter((i) => i.archived))}·
            归档不会释放附件空间。
          </p>
          {archived.slice(0, limit).map((t) => (
            <ItemDetails
              key={t.id}
              item={t}
              list={list}
              usage={usage.get(t.id)}
            />
          ))}
          {archived.length > limit && (
            <button className="link" onClick={() => more(limit + 10)}>
              更多归档明细
            </button>
          )}
        </details>
        <details>
          <summary>未分类聊天记录 · {inventory.unknown} 条</summary>
          <p>
            无法关联的消息 {assetSize(inventory.unknownBytes)}
            ，不会自动清理。待同步清除的副本 {inventory.pending}{" "}
            条。独立聊天仍是已知聊天。
          </p>
          <p>
            旧目录待清理副本 {inventory.oldRoots} 条 · 编排已失效会话{" "}
            {inventory.missingSteps} 条 · 无法定位父级的子会话{" "}
            {unknownParents.length} 条 · 缺父级的子任务{" "}
            {inventory.tasks.filter((t) => t.missingParent).length}{" "}
            个。关联异常单列，不重复计入。
          </p>
          {unknownParents.slice(0, limit).map((i) => (
            <p key={i.id}>
              {i.title} · {assetSize(i.bytes)}
            </p>
          ))}
          {unknownParents.length > limit && (
            <button className="link" onClick={() => more(limit + 10)}>
              更多关联异常
            </button>
          )}
        </details>
        <details>
          <summary>
            可视化内容 ·{" "}
            {pictures.reduce((n, i) => n + i.generated + i.previews, 0)} 张
          </summary>
          <p>
            生成和过程图副本{" "}
            {assetSize(inventory.items.reduce((n, i) => n + i.visualBytes, 0))}
            ，排除引用附件和原文件。待同步或未知{" "}
            {inventory.items.filter((i) => i.mirror === undefined).length}{" "}
            条会话。
          </p>
          <p>
            主库生成图 {pictures.reduce((n, i) => n + i.generated, 0)} 张 ·
            过程图 {pictures.reduce((n, i) => n + i.previews, 0)} 张 · 编码占用{" "}
            {assetSize(pictures.reduce((n, i) => n + i.sourceImageBytes, 0))}
            。副本按实际去重文件统计。
          </p>
          <p>
            回复中的 SVG 和 Mermaid 源码{" "}
            {pictures.reduce((n, i) => n + i.diagrams, 0)} 份，合计{" "}
            {assetSize(pictures.reduce((n, i) => n + i.diagramBytes, 0))}
            。只计完整围栏文本，不统计渲染缓存。
          </p>
          {pictureThreads.slice(0, limit).map((t) => (
            <ItemDetails
              key={t.id}
              item={t}
              list={list}
              usage={usage.get(t.id)}
            />
          ))}
          {pictureThreads.length > limit && (
            <button className="link" onClick={() => more(limit + 10)}>
              更多可视化明细
            </button>
          )}
        </details>
      </Group>
      <Group
        title="清理旧聊天"

        note="按最后更新时间预览完整聊天。旧附件另在「预览清理」中管理。"
      >
        {notice && <p role="status">{notice}</p>}
        <div className="pref-toolbar">
          <NativeSelect
            aria-label="旧聊天范围"
            value={archive ? "archived" : "all"}
            onChange={(e) => {
              scope(e.target.value === "archived");
              more(10);
            }}
          >
            <option value="all">全部聊天</option>
            <option value="archived">仅归档</option>
          </NativeSelect>
          <NativeSelect
            aria-label="旧聊天时长"
            value={days}
            onChange={(e) => {
              age(+e.target.value);
              more(10);
            }}
          >
            {[7, 30, 90, 180, 365].map((n) => (
              <option key={n} value={n}>
                {n} 天前
              </option>
            ))}
          </NativeSelect>
          <button
            className="btn"
            aria-expanded={open}
            onClick={() => view(!open)}
          >
            查看旧聊天 · {old.length}
          </button>
        </div>
        {open && (
          <>
            {!old.length ? (
              <p>没有符合范围的聊天。</p>
            ) : (
              <p>{inventoryLabel(old.flatMap((t) => usage.get(t.id) ?? []))}</p>
            )}
            {old.slice(0, limit).map((t) => (
              <ItemDetails
                key={t.id}
                item={t}
                list={list}
                usage={usage.get(t.id)}
              />
            ))}
            {old.length > limit && (
              <button className="link" onClick={() => more(limit + 10)}>
                加载更多旧聊天
              </button>
            )}
            <button
              className="btn preference-danger"
              disabled={!old.length}
              onClick={() => ask(true)}
            >
              删除完整旧聊天
            </button>
          </>
        )}
        {checking && (
          <ChatImpact
            title="删除完整旧聊天？"
            list={list}
            items={old}
            close={() => ask(false)}
            done={(message) => {
              say(message);
              reload((n) => n + 1);
            }}
          />
        )}
      </Group>
    </>
  );
}
