import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

/** 图标只负责视觉反馈，保留调用方的操作名称和可读进度文字。 */
export function Loading({
  size = 16,
  children,
  style,
}: {
  size?: number;
  children?: ReactNode;
  style?: CSSProperties;
}) {
  const mark = (
    <span
      aria-hidden="true"
      className="orbit-loading"
      style={{ ...style, width: size, height: size }}
    />
  );
  return children == null ? (
    mark
  ) : (
    <span className="orbit-loading-label">
      {mark}
      {children}
    </span>
  );
}

/** 页面、局部列表和字段共用延迟提示，读屏能区分正在打开的内容。 */
export function PageLoading({
  label,
  variant = "page",
}: {
  label: string;
  variant?: "page" | "section" | "inline";
}) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    // 只延后提示。快速读完时不闪图标，也避免读屏接连播报两次等待。
    const timer = window.setTimeout(() => setVisible(true), 180);
    return () => window.clearTimeout(timer);
  }, []);
  // 先为图标留位，慢读超过阈值时不把弹窗或相邻控件挤开。
  return (
    <span
      className="orbit-page-loading"
      data-variant={variant}
      role={visible ? "status" : undefined}
      aria-label={visible ? label : undefined}
    >
      {visible && (
        <Loading size={variant === "page" ? 48 : variant === "section" ? 32 : 16} />
      )}
    </span>
  );
}
