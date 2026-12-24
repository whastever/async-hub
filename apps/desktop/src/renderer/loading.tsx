import type { CSSProperties, ReactNode } from "react";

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
