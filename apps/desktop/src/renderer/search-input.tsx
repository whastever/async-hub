import type { ComponentPropsWithoutRef } from "react";
import { Search } from "lucide-react";

/** 统一列表搜索的图标与输入框，筛选逻辑和可访问名称由各页面提供。 */
export function SearchInput(props: ComponentPropsWithoutRef<"input">) {
  return (
    <div className="find">
      <Search size={15} aria-hidden="true" />
      <input {...props} />
    </div>
  );
}
