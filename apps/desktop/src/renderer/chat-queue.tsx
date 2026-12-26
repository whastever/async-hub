import { Loading } from "./loading";
import { useState } from "react";
import { ArrowDown, ArrowUp, CornerDownRight, Ellipsis, ListEnd, Pencil, Trash2 } from "lucide-react";
import type { ChatReplies, ChatRequest } from "../../../../packages/protocol/src";
import { Icon } from "./components";

type Action = Extract<ChatRequest, { op: "chatQueue" }>["action"];
type Queue = NonNullable<ChatReplies["chatRead"]["queue"]>;

/** 队列独立于正在输入的草稿，编辑时暂停自动发送，避免未保存的内容被提前提交。 */
export function MessageQueue({ id, queue, turnId, recover }: {
  id: string; queue: Queue; turnId?: string; recover?: (item:string)=>Promise<void>;
}) {
  const [more, show] = useState<string>();
  const [edit, setEdit] = useState<{ id: string; text: string; resume: boolean }>();
  const [error, report] = useState("");
  const [busy, wait] = useState(false);
  const locked = busy || !!queue.pending;

  /** 发送稳定的消息编号，列表顺序由引擎确认，失败时保留编辑内容。 */
  async function act(item: string, action: Action, text?: string) {
    wait(true);
    report("");
    try {
      await window.hub.call({ op: "chatQueue", id, item, action, turnId, text });
      show(undefined);
      return true;
    } catch (e) {
      report((e as Error).message);
      return false;
    } finally {
      wait(false);
    }
  }

  /** 只恢复本次编辑主动暂停的队列，停止或失败后必须手动继续。 */
  async function finish(save: boolean) {
    if (!edit || (save && !await act(edit.id, "edit", edit.text))) return;
    setEdit(undefined);
    if (edit.resume && (queue.paused === "队列已暂停" || !queue.paused))
      await act(edit.id, "resume");
  }

  return <section className="chat-queue" aria-label="待发消息">
    {error && <div role="alert">{error}</div>}
    {queue.paused && !edit && <div className="queue-note">
      <span>{queue.paused}</span>
      {!queue.revoked && <button disabled={locked} onClick={() => void act(queue.items[0].id, "resume")}>继续排队</button>}
    </div>}
    {queue.items.map((item, index) => {
      const title = [item.verify && "仅验证", item.text, ...item.files].filter(Boolean).join(" · ");
      if (queue.revoked)
        return (
          <div key={item.id} className="queue-row">
            <ListEnd size={14} />
            <span title={title}>{title}</span>
            <button
              disabled={locked || !recover}
              title={recover ? "不继承原授权" : "请先处理当前草稿"}
              onClick={() => void recover?.(item.id)}
            >
              取回草稿
            </button>
            <Icon
              size={14}
              label="删除排队消息"
              i={Trash2}
              disabled={locked}
              onClick={() => void act(item.id, "remove")}
            />
          </div>
        );
      return edit?.id === item.id ?
        <div key={item.id} className="queue-edit">
          <textarea autoFocus aria-label="编辑排队消息" value={edit.text} maxLength={100000}
            onChange={e => setEdit({ ...edit, text: e.target.value })}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || busy) return;
              if (e.key === "Escape") void finish(false);
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void finish(true); }
            }} />
          <button disabled={busy} onClick={() => void finish(false)}>取消</button>
          <button disabled={busy} onClick={() => void finish(true)}>保存</button>
        </div> :
        <div key={item.id} className="queue-row">
          <ListEnd size={14} />
          <span title={item.model + " · " + title}>{title}</span>
          {more === item.id ? <>
            <Icon size={14} label="编辑" i={Pencil} disabled={locked || !!edit} onClick={async () => {
              if (await act(item.id, "pause")) setEdit({ id: item.id, text: item.text, resume: !queue.paused });
            }}/>
            <Icon size={14} label="上移" i={ArrowUp} disabled={locked || !index}
              onClick={() => void act(item.id, "up")}/>
            <Icon size={14} label="下移" i={ArrowDown} disabled={locked || index === queue.items.length - 1}
              onClick={() => void act(item.id, "down")}/>
          </> : <>
            {item.steerable && <button disabled={locked || !!edit} onClick={() => void act(item.id, "steer")}>
              {queue.pending === item.id ? <Loading>引导中…</Loading> : <><CornerDownRight size={14}/>引导</>}
            </button>}
            <Icon size={14} label="删除排队消息" i={Trash2} disabled={locked || !!edit}
              onClick={() => void act(item.id, "remove")}/>
          </>}
          <Icon size={16} label="更多操作" i={Ellipsis} disabled={locked || !!edit}
            aria-expanded={more === item.id} onClick={() => show(more === item.id ? undefined : item.id)}/>
        </div>;
    })}
  </section>;
}
