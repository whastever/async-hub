import type { ComponentProps } from "react";
import { ArrowUp, Square } from "lucide-react";
import { Icon } from "./components";
import "./chat.css";

/** 普通消息与画布讨论共用键盘规则，输入法和候选菜单优先消费按键。 */
export function MessageInput({
  submit,
  stop,
  onKeyDown,
  ...props
}: ComponentProps<"textarea"> & { submit: () => void; stop?: () => void }) {
  return (
    <textarea
      rows={2}
      {...props}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return;
        onKeyDown?.(e);
        if (e.defaultPrevented) return;
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          submit();
        } else if (e.key === "Escape" && stop) {
          e.preventDefault();
          stop();
        }
      }}
    />
  );
}

/** 生成期间同一个位置只显示停止操作，避免重复发送。 */
export function SendControl({
  send,
  stop,
  disabled,
  onMouseDown,
}: {
  send: () => void;
  stop?: () => void;
  disabled: boolean;
  onMouseDown?: ComponentProps<"button">["onMouseDown"];
}) {
  return stop ? (
    <Icon
      cls="chat-send stop"
      i={Square}
      label="停止生成"
      size={13}
      onClick={stop}
    />
  ) : (
    <Icon
      cls="chat-send"
      i={ArrowUp}
      label="发送消息"
      size={19}
      disabled={disabled}
      onMouseDown={onMouseDown}
      onClick={send}
    />
  );
}
