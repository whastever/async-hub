import { usePagination, useRowFocus } from "./pagination";
import { useState } from "react";
import { AtSign, CheckCheck, MessageCircle } from "lucide-react";
import { Badge, Seg } from "./components";
import { label, type Snapshot } from "../../../../packages/protocol/src";

/** 显示本次会话的预览，钉钉整段已读后跟随更新，手动操作不回写。 */
export function Messages({
  state,
  focus,
  manage,
  read,
}: {
  state: Snapshot;
  focus?: string;
  manage: () => void;
  read: (id?: string, ids?: string[]) => void;
}) {
  const [kind, filter] = useState(0);
  const { dwsAuths, dwsStatus, dwsMessages } = state;
  const accounts = new Map(dwsAuths.map((a) => [a.id, a]));
  const rows = dwsMessages.filter(
    (m) => !kind || m.kind === (kind === 1 ? "direct" : "mention"),
  );
  const target = focus ? dwsMessages.findIndex((m) => m.id === focus) : -1;
  const messages = usePagination(rows.length, kind, target);
  useRowFocus(target >= 0 ? "message-" + focus : undefined);
  const listening = dwsAuths.filter((a) => dwsStatus[a.id]);
  const online = listening.filter((a) => dwsStatus[a.id] === "监听中").length;
  return (
    <section aria-label="钉钉消息">
      <div className="between bar">
        <Seg list={["全部", "私聊", "@我"]} v={kind} set={filter} />
        <button
          className="link"
          disabled={!rows.some((m) => !m.read)}
          onClick={() =>
            read(
              undefined,
              rows.filter((m) => !m.read).map((m) => m.id),
            )
          }
        >
          <CheckCheck size={15} />
          {kind ? "当前分类已读" : "全部已读"}（
          {rows.filter((m) => !m.read).length}）
        </button>
        {!!kind && (
          <button
            className="link muted"
            disabled={!dwsMessages.some((m) => !m.read)}
            onClick={() =>
              read(
                undefined,
                dwsMessages.filter((m) => !m.read).map((m) => m.id),
              )
            }
          >
            全部分类已读（{dwsMessages.filter((m) => !m.read).length}）
          </button>
        )}
      </div>
      <div className="between inbox-summary">
        <span title="启动和重连时恢复未读，约每 30 秒补查。整段会话已读后同步到 Orbit，在这里点已读不会修改钉钉。">
          {listening.length
            ? online +
              " / " +
              listening.length +
              " 个账号监听中 · 自动同步未读和已读"
            : "私聊和 @我"}
        </span>
        <button className="link" onClick={manage}>
          {dwsAuths.length ? "接收设置" : "添加钉钉服务"}
        </button>
      </div>
      {listening
        .filter((a) => state.dwsReadFailures?.includes(a.id))
        .map((a) => (
          <div className="inbox-state" key={a.id} role="status">
            {a.name} · 消息同步未完成，已保留现有消息，稍后自动重试
          </div>
        ))}
      {listening
        .filter((a) => dwsStatus[a.id] !== "监听中")
        .map((a) => (
          <div className="inbox-state" key={a.id}>
            {a.name} · {dwsStatus[a.id]}
          </div>
        ))}
      {!rows.length && (
        <div className="empty">
          <MessageCircle size={30} />
          <b>
            {!dwsAuths.length
              ? "添加本机 DWS 账号后可接收消息"
              : !listening.length
                ? "在「设置 → 服务管理」中开启私聊或 @我"
                : !online
                  ? "等待钉钉连接"
                  : "暂无" + ["新消息", "私聊消息", "@我的消息"][kind]}
          </b>
          <p>启动时静默恢复未读，运行期间自动补查漏收的消息。</p>
        </div>
      )}
      {messages.bar}
      {messages.slice(rows).map((m) => (
        <button
          key={m.id}
          id={"message-" + m.id}
          className={"pending-row inbox-row" + (m.read ? "" : " fresh")}
          aria-label={
            m.sender + " · " + m.source + (m.read ? " · 已读" : " · 标为已读")
          }
          onClick={() => !m.read && read(m.id)}
        >
          <span className="tile">
            {m.kind === "direct" ? (
              <MessageCircle size={18} />
            ) : (
              <AtSign size={18} />
            )}
          </span>
          <span className="flex">
            <span className="rowtitle">
              <b>{m.sender}</b> <Badge>{m.source}</Badge>
            </span>
            <span className="inbox-preview">{m.preview}</span>
            <span className="meta">
              {accounts.get(m.authId)?.name} · {label(m.time)} ·{" "}
              {m.read ? "已读" : "未读"}
            </span>
          </span>
        </button>
      ))}
    </section>
  );
}
