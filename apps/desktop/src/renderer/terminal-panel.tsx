import { useEffect, useState } from "react";
import type { Repository } from "../../../../packages/protocol/src";
import { NativeSelect, Sheet } from "./components";
/** 只有本人输入的本次命令进入原生确认，不接收快捷键事件传来的命令或工作目录。 */
export function TerminalPanel() {
  const [visible, open] = useState(false),
    [repos, set] = useState<Repository[]>([]),
    [repo, select] = useState(""),
    [command, edit] = useState(""),
    [result, display] = useState(""),
    [running, wait] = useState(false);
  useEffect(() => {
    /** 原有快捷键和设置页共享入口。 */
    function toggle() {
      open((v) => !v);
    }
    window.addEventListener("orbit:open-terminal", toggle);
    return () => window.removeEventListener("orbit:open-terminal", toggle);
  }, []);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    void window.hub.call({ op: "workIndex" }).then(
      (v) => {
        if (live) set(v.repos);
      },
      () => {
        if (live) set([]);
      },
    );
    return () => {
      live = false;
    };
  }, [visible]);
  if (!visible) return null;
  return (
    <Sheet
      center
      title="集成终端"
      close={() => {
        open(false);
        edit("");
        display("");
      }}
    >
      <p>
        每条命令独立执行，最长等待 30
        秒。命令可以访问本机和网络，执行前请核对命令与目录。
      </p>
      <NativeSelect
        aria-label="运行目录"
        value={repo}
        disabled={running}
        onChange={(e) => select(e.target.value)}
      >
        <option value="">临时目录</option>
        {repos.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name} · {r.path}
          </option>
        ))}
      </NativeSelect>
      <input
        aria-label="终端命令"
        className="input"
        maxLength={1000}
        spellCheck={false}
        disabled={running}
        value={command}
        onChange={(e) => edit(e.target.value)}
      />
      <button
        className="btn"
        disabled={running || !command.trim()}
        onClick={async () => {
          wait(true);
          display("");
          try {
            display(
              await window.hub.call({
                op: "terminalRun",
                command,
                repo: repo || undefined,
              }),
            );
            edit("");
          } catch (e) {
            display((e as Error).message);
          } finally {
            wait(false);
          }
        }}
      >
        {running ? "等待命令结果…" : "核对并执行"}
      </button>
      {result && (
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          {result}
        </pre>
      )}
    </Sheet>
  );
}
