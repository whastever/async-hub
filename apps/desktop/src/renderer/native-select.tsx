import { PageLoading } from "./loading";
import type { ComponentPropsWithoutRef } from "react";
import { ChevronDown } from "lucide-react";

/** 共用箭头和内边距，保留原生选项、分组和键盘交互。 */
export function NativeSelect({
  className = "",
  loading = false,
  ...props
}: ComponentPropsWithoutRef<"select"> & { loading?: boolean }) {
  return (
    <span className={"select " + className}>
      <select aria-busy={loading || undefined} {...props} />
      {loading ? (
        <PageLoading variant="inline" label={"正在读取" + (props["aria-label"] ?? "选项")} />
      ) : (
        <ChevronDown size={14} aria-hidden="true" />
      )}
    </span>
  );
}
