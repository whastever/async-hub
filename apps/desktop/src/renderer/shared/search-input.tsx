import type { ComponentPropsWithRef } from "react";
import { Search } from "lucide-react";

/** 复用搜索框样式，透传原生属性和引用，保留页面的聚焦、筛选和键盘交互。 */
export function SearchInput(props: ComponentPropsWithRef<"input">) {
  return (
    <span className="find">
      <Search size={15} pointerEvents="none" aria-hidden="true" />
      <input {...props} />
    </span>
  );
}
