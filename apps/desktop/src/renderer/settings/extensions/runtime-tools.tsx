import { useEffect, useState } from "react";
import type {
  RuntimeCommand,
  InstalledRuntime,
} from "@orbit/protocol/settings/host-settings";
import { Option, Sheet } from "../../shared/components";
import { Group } from "../preference-controls";
/** 以已安装的本机解释器作为 Orbit 工具来源。登记、检查和本次运行分别发起。 */
export function RuntimeTools({ host, name }: { host: string; name: string }) {
  const [items, list] = useState<InstalledRuntime[]>([]),
    [show, open] = useState(false),
    [msg, report] = useState(""),
    [code, edit] = useState(""),
    [busy, wait] = useState(false);
  /** 成功后读取所选主机的登记结果，取消或异常不丢旧数据。 */
  async function perform(action: RuntimeCommand["action"]) {
    wait(true);
    report("");
    try {
      const v = await window.hub.call({ op: "workspaceRuntime", host, action });
      list(v.items);
      report(
        v.output ?? (action.kind === "inspect" ? "检查完成" : "已更新本机登记"),
      );
    } catch (e) {
      report((e as Error).message);
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    void perform({ kind: "inspect" });
  }, [host]);
  return (
    <Group
      title="工作空间工具"
      note="按主机使用本机已有的 Node.js 和 Python。只在 Orbit 内登记，不修改系统环境。"
    >
      <Option
        title={name}
        hint={
          items
            .map((v) => v.version + (v.valid ? " · 已启用" : " · 需修复"))
            .join(" / ") || "尚未登记本机工具"
        }
      >
        <button
          className="btn"
          disabled={busy}
          onClick={() => {
            open(true);
            void perform({ kind: "inspect" });
          }}
        >
          工具诊断
        </button>
      </Option>
      {show && (
        <Sheet
          center
          title="工作空间工具诊断"
          close={() => {
            open(false);
            edit("");
          }}
        >
          <p>
            {name} ·
            选择可信解释器，核对路径后执行版本检查。取消重装或检查失败会保留上次登记。
          </p>
          {(["Node.js", "Python"] as const).map((runtime) => {
            const v = items.find((i) => i.runtime === runtime);
            return (
              <Option
                key={runtime}
                title={runtime}
                hint={
                  v
                    ? v.version +
                      " · " +
                      v.path +
                      (v.valid ? " · 可用" : " · 已变化或失效")
                    : "未登记或缺少解释器"
                }
              >
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => void perform({ kind: "install", runtime })}
                >
                  {v ? "重新安装" : "登记"} {runtime}
                </button>
                {v && (
                  <button
                    className="link"
                    disabled={busy}
                    onClick={() => void perform({ kind: "disable", runtime })}
                  >
                    停用 {runtime}
                  </button>
                )}
              </Option>
            );
          })}
          <button
            className="btn"
            disabled={busy}
            onClick={() => void perform({ kind: "inspect" })}
          >
            重新检查工具
          </button>
          {items.some((i) => i.valid) && (
            <div>
              <input
                className="input"
                aria-label="单行脚本"
                value={code}
                placeholder="以本机权限运行，可能读写文件或访问网络。"
                maxLength={1000}
                onChange={(e) => edit(e.target.value)}
              />
              {items
                .filter((i) => i.valid)
                .map((i) => (
                  <button
                    className="btn"
                    key={i.runtime}
                    disabled={!code.trim() || busy}
                    onClick={() =>
                      void perform({
                        kind: "run",
                        runtime: i.runtime,
                        stamp: i.stamp,
                        code,
                      })
                    }
                  >
                    使用 {i.runtime} 运行…
                  </button>
                ))}
            </div>
          )}
          {busy ? (
            <p role="status">正在检查…</p>
          ) : (
            <pre className="pref-text" role="status">
              {msg}
            </pre>
          )}
        </Sheet>
      )}
    </Group>
  );
}
