import { useEffect, useState } from "react";
import type { UpdateSchedule } from "@orbit/protocol";

/** 只读主进程缓存的调度状态。进入页面或重载窗口都不发起版本检查。 */
export function useUpdateWatch() {
  const [view, set] = useState<UpdateSchedule>();
  useEffect(() => {
    let revision = 0;
    /** 后发的开关、通道和检查事件优先于旧请求。 */
    function read() {
      const id = ++revision;
      void window.hub.call({ op: "updateSchedule" }).then(
        (data) => {
          if (revision === id) set(data);
        },
        () => {
          if (revision === id)
            set({
              enabled: false,
              running: false,
              unavailable: "无法读取定期检查配置，请重新打开窗口",
            });
        },
      );
    }
    const off = window.hub.listen((e) => {
      if (e.kind === "updateStatus") read();
    });
    read();
    return () => {
      revision++;
      off();
    };
  }, []);
  return view;
}

/** 沿用关于入口标出新版本或问题，不向系统发送更新通知。 */
export function AboutButton({ open }: { open: () => void }) {
  const state = useUpdateWatch();
  const last = state?.enabled && !state.running ? state.last : undefined;
  const notice = last?.issue
    ? "更新检查需要核对"
    : last?.newer
      ? "发现新版本 v" + last.version
      : undefined;
  return (
    <button
      className="avatar"
      title="关于 Orbit"
      aria-label="关于 Orbit"
      aria-description={notice}
      onClick={open}
    >
      A{notice && <i title={notice} data-warning={!!last?.issue} />}
    </button>
  );
}
