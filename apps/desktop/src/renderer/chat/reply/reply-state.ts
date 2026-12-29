import { createContext, useContext, useState } from "react";

// 每条回复独立保存显式操作。流式分段切回全文解析时，源码位置不受组件层级变化影响。
export const ReplyState = createContext<Map<string, boolean | string> | null>(
  null,
);
export const Source = createContext({ text: "", offset: 0, streaming: false });

/** 只记录阅读偏好，重新打开会话时复位，不保存回复和路径。 */
export function useBlockState<T extends string | boolean>(
  position: number,
  name: string,
  initial: T,
) {
  const values = useContext(ReplyState);
  const { offset } = useContext(Source);
  const key = name + ":" + (position + offset);
  const [value, set] = useState<T>(
    () => (values?.get(key) as T | undefined) ?? initial,
  );
  return [
    value,
    (next: T) => {
      values?.set(key, next);
      set(next);
    },
  ] as const;
}
