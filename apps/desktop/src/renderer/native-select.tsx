import type { ComponentPropsWithoutRef } from "react";
import { ChevronDown } from "lucide-react";

/** 共用箭头和内边距，保留原生选项、分组和键盘交互。 */
export function NativeSelect({
  className = "",
  ...props
}: ComponentPropsWithoutRef<"select">) {
  return (
    <span className={"select " + className}>
      <select {...props} />
      <ChevronDown size={14} aria-hidden="true" />
    </span>
  );
}
