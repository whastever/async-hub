import { useEffect, useState } from "react";
import {
  importKinds,
  type ImportProfile,
  type ImportState,
} from "../../../../packages/protocol/src";
import { NativeSelect, Option } from "./components";
import { Group } from "./preference-controls";

/** 原生目录清单与手选文件分开授权。选择档案只刷新候选，勾选后仍需系统确认。 */
export function ImportProfiles({
  busy,
  wait,
  profile,
  select,
  update,
}: {
  busy: boolean;
  wait: (x: boolean) => void;
  profile?: ImportProfile;
  select: (v: ImportProfile | undefined) => void;
  update: (v: ImportState) => void;
}) {
  const [profiles, set] = useState<ImportProfile[]>(),
    [checked, pick] = useState<string[]>([]),
    [error, fail] = useState(""),
    [reports, show] = useState<string[]>([]);
  useEffect(
    () => () => {
      void window.hub.call({ op: "dataImport", action: { kind: "clear" } }).catch(() => {});
    },
    [],
  );
  const selected = profile?.files.filter((f) => checked.includes(f.id)) ?? [];
  const total = selected.reduce((sum, f) => sum + f.size, 0);
  /** 不沿用另一档案的文件编号或上次报告。 */
  function change(next?: ImportProfile) {
    pick([]);
    select(next);
    show([]);
    fail("");
  }
  /** 系统选择和确认通过后才列出目录，清空操作只撤销本次识别。 */
  async function scan(clear = false) {
    wait(true);
    try {
      const v = await window.hub.call({
        op: "dataImport",
        action: { kind: clear ? "clear" : "scan" },
      });
      set(v.profiles);
      change(v.profiles?.[0]);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  /** 授权只涵盖清单内主动选择的文件，不将同类别的其他文件自动加入本次读取。 */
  async function pull() {
    if (!profile || !checked.length) return;
    wait(true);
    fail("");
    try {
      const v = await window.hub.call({
        op: "dataImport",
        action: {
          kind: "pull",
          profile: profile.id,
          files: checked,
        },
      });
      update(v);
      show(v.reports);
      pick([]);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <Group
      title="应用与档案"
      note="选择本机导出目录后识别应用和配置档案。确认后聊天进入独立归档，其余内容待核对。与下方同目录同步共用去重记录，不会自动开启同步。"
    >
      <div className="pref-toolbar">
        <button className="btn" disabled={busy} onClick={() => void scan()}>
          识别应用和档案
        </button>
        {profiles && (
          <button className="link" disabled={busy} onClick={() => void scan(true)}>
            清空档案清单
          </button>
        )}
      </div>
      {profiles && !profiles.length && (
        <p role="status">未发现兼容档案。请直接选择应用或档案的独立导出目录。</p>
      )}
      {profile && (
        <>
          <Option
            title="应用和档案"
            hint={"清单 15 分钟内有效，仅按目录和文件名识别，不读取账号。"}
          >
            <NativeSelect
              aria-label="选择应用和档案"
              disabled={busy}
              value={profile.id}
              onChange={(e) => change(profiles?.find((p) => p.id === e.target.value))}
            >
              {profiles?.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.application} · {p.label} （{p.files.length}）
                </option>
              ))}
            </NativeSelect>
          </Option>
          {importKinds.map((kind) => {
            const files = profile.files.filter((f) => f.category === kind);
            if (!files.length) return null;
            const ids = files.filter((f) => !f.issue).map((f) => f.id);
            const all = ids.length > 0 && ids.every((id) => checked.includes(id));
            return (
              <details key={kind}>
                <summary>
                  {kind} · 已选 {ids.filter((id) => checked.includes(id)).length} / {files.length}
                </summary>
                <button
                  className="link"
                  disabled={busy || !ids.length}
                  onClick={() =>
                    pick(
                      all
                        ? checked.filter((id) => !ids.includes(id))
                        : [...new Set([...checked, ...ids])],
                    )
                  }
                >
                  {all ? "取消全选" : "全选可用文件"}
                </button>
                {files.map((f) => (
                  <label key={f.id} className="preference-check">
                    <input
                      type="checkbox"
                      disabled={busy || !!f.issue}
                      checked={checked.includes(f.id)}
                      onChange={(e) =>
                        pick(
                          e.target.checked
                            ? [...checked, f.id]
                            : checked.filter((id) => id !== f.id),
                        )
                      }
                    />
                    {f.name} · {f.issue || f.size + " B"}
                  </label>
                ))}
              </details>
            );
          })}
          {!!selected.length && (
            <p role="status">
              本次读取 {selected.length} 份文件 · {total.toLocaleString()} B
            </p>
          )}
          {total > 16 * 1024 * 1024 && <p role="alert">超过 16 MiB，请分批选择。</p>}
          <button
            className="btn"
            disabled={busy || !selected.length || total > 16 * 1024 * 1024}
            onClick={() => void pull()}
          >
            仅导入所选文件
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {reports.map((line, i) => (
        <p role="status" key={i}>
          {line}
        </p>
      ))}
    </Group>
  );
}
