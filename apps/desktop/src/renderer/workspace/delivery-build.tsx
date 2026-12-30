import { useState } from "react";
import {
  mappingKey,
  type BuildPreset,
  type DeliveryEdition,
  type DeliveryCheck,
  type Snapshot,
} from "@orbit/protocol";
import { BuildEditor, type BuildPanel } from "../builds/build-editor";
import { NativeSelect } from "../shared/components";
import { reason } from "../connections/auth";

/** 预设选择、核对和系统确认均由本人操作。已提交的工作树只提供原回执或原任务历史查询。 */
export function DeliveryBuildActions({
  data,
  row,
  presets,
  refresh,
}: {
  data: DeliveryEdition;
  row: DeliveryCheck["rows"][number];
  presets?: string[];
  refresh: () => Promise<void>;
}) {
  const [state, set] = useState<Snapshot>(),
    [error, fail] = useState(""),
    [panel, edit] = useState<BuildPanel>(),
    [choice, choose] = useState(""),
    [busy, block] = useState(false);
  const tree = data.trees.find((t) => t.id === row.id)!;
  const options = state?.buildPresets.filter(
    (p) =>
      !p.needsSetup &&
      presets?.includes(p.id) &&
      state.auths.some(
        (a) => a.id === p.authId && a.user === p.user && a.s === 3,
      ),
  );
  const preset = options?.find((p) => p.id === choice);
  /** 请求预设只读本机状态。无明确编号时只能查原任务历史，绝不按时间替换回执。 */
  async function open(mode: "pick" | "history" | "refresh") {
    block(true);
    fail("");
    try {
      if (mode === "refresh" && row.build?.number) {
        await window.hub.call({ op: "ciRunFeedback", id: row.build.id });
        await refresh();
      } else {
        const snapshot = await window.hub.call({ op: "state" });
        set(snapshot);
        if (mode === "history" && row.query)
          edit({ target: row.query, mode: "history" });
      }
    } catch (e) {
      fail(reason(e));
    } finally {
      block(false);
    }
  }
  /** 只传与当前预设匹配的服务引用，清单标识与表单分开，绝不把本机路径传到 Jenkins。 */
  function prepare(p: BuildPreset) {
    const { authId, user, job } = p;
    edit({
      target: { authId, user, job },
      preset: p,
      mode: "run",
      delivery: {
        space: data.space,
        version: data.version,
        repo: row.id,
        key: data.key,
      },
      deliveryLabel:
        "清单 v" + data.version + " · " + row.name + " · 计划提交 " + tree.head,
    });
  }
  return (
    <>
      {row.query && row.build && (
        <div className="edition-finding">
          <small>
            {row.build.job} · 队列 {row.build.queue ?? "未知"} · 构建 #
            {row.build.number ?? "未知"} · {row.build.environment ?? "环境未知"}{" "}
            · {row.build.status}
          </small>
          {row.build.status === "提交未确认" && (
            <p className="warn">
              提交回执不明，请先核对任务历史。历史结果不会自动绑定或重新提交。
            </p>
          )}
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => void open(row.build?.number ? "refresh" : "history")}
          >
            {row.build.number ? "查询原构建" : "查询任务历史"}
          </button>
        </div>
      )}
      {presets && row.canBuild && (
        <div className="edition-finding">
          {!presets.length ? (
            <small>如需手动构建，先在需求工作区关联 Jenkins 预设。</small>
          ) : !state ? (
            <button
              className="link"
              type="button"
              disabled={busy}
              onClick={() => void open("pick")}
            >
              选择构建预设
            </button>
          ) : !options?.length ? (
            <small>原预设或账号不可用，请在构建管理中核对。</small>
          ) : (
            <div className="edition-grid">
              <label>
                构建预设
                <NativeSelect
                  aria-label="构建预设"
                  value={choice}
                  onChange={(e) => choose(e.target.value)}
                >
                  <option value="">请选择</option>
                  {options.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.group} / {p.name} · {p.job.join("/")}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <button
                className="btn"
                type="button"
                disabled={!preset || busy}
                onClick={() => preset && prepare(preset)}
              >
                打开手动构建
              </button>
            </div>
          )}
        </div>
      )}
      {error && (
        <p className="warn" role="alert">
          {error}
        </p>
      )}
      {panel && state && (
        <BuildEditor
          panel={panel}
          groups={[]}
          mapping={state.buildMappings?.find(
            (x) => mappingKey(x) === mappingKey(panel.target),
          )}
          service={
            state.auths.find((a) => a.id === panel.target.authId)?.name ??
            "账号不可用"
          }
          close={() => edit(undefined)}
          done={async () => {
            edit(undefined);
            await refresh();
          }}
        />
      )}
    </>
  );
}
