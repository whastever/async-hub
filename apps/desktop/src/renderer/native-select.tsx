import { Loading } from "./loading";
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
      <select {...props} />
      {loading ? <Loading /> : <ChevronDown size={14} aria-hidden="true" />}
    </span>
  );
}
