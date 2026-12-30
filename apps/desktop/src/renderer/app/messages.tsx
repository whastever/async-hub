import { usePagination, useRowFocus } from "../shared/pagination";
import { useState } from "react";
import { InboxExcerpts, InboxHistory } from "./inbox-excerpts";
import { AtSign, CheckCheck, MessageCircle } from "lucide-react";
import { Badge, Seg } from "../shared/components";
import { label, type Snapshot } from "@orbit/protocol";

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
  const [picks, select] = useState<string[]>([]);
  const [dialog, show] = useState<{ selected: string[]; existing: boolean }>();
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
  const selected = picks.filter((id) => dwsMessages.some((m) => m.id === id));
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
                ? "在「设置 → 认证管理」中开启私聊或 @我"
                : !online
                  ? "等待钉钉连接"
                  : "暂无" + ["新消息", "私聊消息", "@我的消息"][kind]}
          </b>
          <p>启动时静默恢复未读，运行期间自动补查漏收的消息。</p>
        </div>
      )}
      {!!listening.length && (
        <details className="inbox-history">
          <summary>
            手动补查历史
            {listening.some((a) =>
              ["存在缺口", "暂时失败", "待授权"].includes(
                state.dwsHistory?.[a.id]?.state ?? "",
              ),
            )
              ? " · 有未完成查询"
              : ""}
          </summary>
          <p>
            只查已开启的范围。截止时间留空表示现在。历史预览不计入未读，不提醒、不转发。
          </p>
          {listening.map((a) => (
            <InboxHistory key={a.id} auth={a} state={state} />
          ))}
        </details>
      )}
      {!!dwsMessages.length && (
        <div className="inbox-actions">
          <span>
            {selected.length
              ? "已选 " + selected.length + " 条"
              : "勾选消息摘录到需求"}
          </span>
          {selected.length > 0 && (
            <button className="link muted" onClick={() => select([])}>
              清空选择
            </button>
          )}
          <button
            disabled={!selected.length}
            className="link"
            onClick={() => show({ selected, existing: false })}
          >
            建立需求草稿
          </button>
          <button
            disabled={!selected.length}
            className="link"
            onClick={() => show({ selected, existing: true })}
          >
            补充到已有节点
          </button>
        </div>
      )}
      {messages.bar}
      {dialog && (
        <InboxExcerpts
          {...dialog}
          state={state}
          close={(saved) => {
            show(undefined);
            if (saved) select([]);
          }}
        />
      )}
      {messages.slice(rows).map((m) => (
        <div className="inbox-item" key={m.id}>
          <input
            type="checkbox"
            checked={selected.includes(m.id)}
            aria-label={"选择消息 " + m.sender + " · " + label(m.time)}
            title={
              m.nonText
                ? "非文字消息"
                : m.unverified
                  ? "缺少消息或会话身份"
                  : selected.length >= 20
                    ? "每次最多选 20 条"
                    : "勾选后可摘录到需求"
            }
            disabled={
              m.nonText ||
              m.unverified ||
              (!selected.includes(m.id) && selected.length >= 20)
            }
            onChange={(e) =>
              select(
                e.target.checked
                  ? [...selected, m.id]
                  : selected.filter((id) => id !== m.id),
              )
            }
          />
          <button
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
                {m.truncated && <Badge>截断预览</Badge>}
                {m.historical && <Badge>历史补查</Badge>}
              </span>
              <span className="inbox-preview">{m.preview}</span>
              <span className="meta">
                {accounts.get(m.authId)?.name} · {label(m.time)} ·{" "}
                {m.read ? "已读" : "未读"}
              </span>
            </span>
          </button>
        </div>
      ))}
    </section>
  );
}
