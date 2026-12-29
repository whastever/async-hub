import { useContext, useState, type PointerEvent } from "react";
import { DesktopPrefs } from "./desktop-preferences";
import { ChevronLeft } from "lucide-react";
import {
  approvalLabels,
  type DirectApproval,
} from "../../../../packages/protocol/src";

// 顺序只用于轨道吸附，前两档的沙箱范围相同。
const levels = ["user", "auto_review", "full"] as const;
const hints = {
  user: "可修改工作区，额外权限由你批准",
  auto_review: "Codex 评审，可批准沙箱外操作",
  full: "读写电脑文件和联网无需审批",
};

/** 按滑块中心可移动的范围取最近一档，两端留出滑块半径。 */
function nearestStop(event: PointerEvent<HTMLDivElement>, stops: readonly DirectApproval[]) {
  const rail = event.currentTarget.getBoundingClientRect();
  const fraction =
    (event.clientX - rail.left - rail.height / 2) / (rail.width - rail.height);
  return stops[
    Math.round(Math.max(0, Math.min(1, fraction)) * (stops.length - 1))
  ];
}

/** 鼠标和键盘可以预览档位，实际选择始终由原审批流程确认。 */
export function ApprovalPicker({
  host,
  value,
  disabled,
  blocked,
  back,
  choose,
}: {
  host: string;
  value: DirectApproval;
  disabled: boolean;
  blocked: string;
  back?: () => void;
  choose: (next: DirectApproval) => void;
}) {
  const [focused, setFocused] = useState<DirectApproval>();
  const [drag, setDrag] = useState<DirectApproval>();
  const prefs = useContext(DesktopPrefs);
  const allowFull = prefs.showFullAccess !== false;
  const stops = allowFull ? levels : levels.slice(0, 2);
  const locked = disabled || !!blocked;
  // 隐藏入口时仍如实显示当前已授予的完全访问，不能把偏好变更当作降权。
  const hover = drag ?? focused;
  const preview = !locked && hover && stops.includes(hover) ? hover : value;

  return (
    <div className="chat-approval-picker" data-preview={preview} data-full={allowFull}>
      <div className="chat-approval-heading">
        {back && (
          <button aria-label="返回开发设置" onClick={back}>
            <ChevronLeft size={16} />
          </button>
        )}
        <strong>{approvalLabels[preview]}</strong>
        <span>{hints[preview]}</span>
      </div>
      <div
        className="chat-approval-rail"
        aria-hidden="true"
        data-locked={locked}
        onPointerDown={(e) => {
          if (locked || !e.isPrimary || e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag(nearestStop(e, stops));
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            setDrag(nearestStop(e, stops));
        }}
        onLostPointerCapture={() => setDrag(undefined)}
        onPointerUp={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          setDrag(undefined);
          // 拖出浮层后松手视为取消，避免误选完全访问。
          const box = e.currentTarget.parentElement!.getBoundingClientRect();
          if (
            !locked &&
            e.clientX >= box.left &&
            e.clientX <= box.right &&
            e.clientY >= box.top &&
            e.clientY <= box.bottom
          )
            choose(nearestStop(e, stops));
        }}
      >
        <div />
      </div>
      <div
        role="menu"
        aria-label="审批方式"
        aria-orientation="horizontal"
        className="chat-approval-stops"
      >
        {stops.map((item) => (
          <button
            key={item}
            role="menuitemradio"
            aria-label={approvalLabels[item]}
            aria-description={hints[item]}
            aria-checked={value === item}
            disabled={locked}
            data-preview={preview === item}
            onFocus={() => setFocused(item)}
            onBlur={() => setFocused(undefined)}
            onClick={() => choose(item)}
          >
            {item === "full" ? "完全访问" : approvalLabels[item]}
          </button>
        ))}
      </div>
      {/* 仅有两档可选时焦点会落在第一档，保留独立提示，避免把焦点预览误认成当前授权。 */}
      {!allowFull && value === "full" && (
        <p className="chat-full-warning" role="status">
          当前档位仍为完全访问。隐藏选项不会撤销权限。
        </p>
      )}
      {prefs.showCustomPermissions?.[host] && (
        <details className="chat-permission-details">
          <summary>自定义权限</summary>
          <p>当前档位 · {approvalLabels[value]}</p>
          <p>{hints[value]}。可在「当前配置」预览文件和网络规则。此处只查看，不会扩展授权。</p>
        </details>
      )}
      {blocked && <p role="alert">{blocked}</p>}
    </div>
  );
}
