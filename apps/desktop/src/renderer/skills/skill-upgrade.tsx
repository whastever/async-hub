import { useState, useEffect } from "react";
import {
  refOf,
  type FlowSkill,
  type SkillImpact,
  type UpgradeItem,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { reason } from "../connections/auth";

/** 旧说明先显示实际引用，升级角色与计划都须单独勾选，不能在保存技能时自动改动。 */
export function UpgradeSheet({
  versions,
  version,
  viewOnly = false,
  close,
}: {
  versions: FlowSkill[];
  version: number;
  viewOnly?: boolean;
  close: () => void;
}) {
  const [v, choose] = useState(version),
    [view, set] = useState<SkillImpact>(),
    [roles, select] = useState<string[]>([]),
    [plans, pick] = useState<string[]>([]);
  const [error, fail] = useState(""),
    [busy, lock] = useState(false),
    [success, done] = useState("");
  const id = versions[0].id;
  useEffect(() => {
    let live = true;
    set(undefined);
    fail("");
    window.hub
      .call({ op: "flowSkillImpact", source: { id, version: v } })
      .then((x) => {
        if (live) set(x);
      })
      .catch((e) => {
        if (live) fail(reason(e));
      });
    return () => {
      live = false;
    };
  }, [id, v]);
  const required = (x: UpgradeItem) =>
    x.requires.filter((k) => !roles.includes(k));
  const missing = view?.plans.some(
    (x) => plans.includes(x.id) && required(x).length,
  );
  const active =
    !!view &&
    view.source.version === v &&
    view.source.version !== view.target.version &&
    !viewOnly &&
    !success;
  const count = roles.length + plans.length;
  /** 最新引用清单已有变化时保留用户选择与提示，拒绝自动改绑。 */
  async function save() {
    if (!view || busy || !active || !count || missing) return;
    lock(true);
    try {
      const saved = await window.hub.call({
        op: "flowSkillUpgrade",
        source: refOf(view.source),
        fingerprint: view.fingerprint,
        roles,
        plans,
      });
      fail("");
      done(
        "已另存 " +
          saved.roles +
          " 个角色和 " +
          saved.plans +
          " 份计划。没有启动运行。",
      );
    } catch (e) {
      fail(reason(e));
    } finally {
      lock(false);
    }
  }
  /** 复用同一清单表示明示升级对象和因依赖冲突只能查看的对象。 */
  function list(
    items: UpgradeItem[],
    ids: string[],
    update: (x: string[]) => void,
  ) {
    return items.map((x) => (
      <label key={x.id} className="skill-target">
        {active && (
          <input
            type="checkbox"
            aria-label={x.title + " v" + x.version}
            checked={ids.includes(x.id)}
            disabled={busy || !!x.error}
            onChange={(e) =>
              update(
                e.target.checked
                  ? [...ids, x.id]
                  : ids.filter((i) => i !== x.id),
              )
            }
          />
        )}
        <span>
          <b>
            {x.title} v{x.version}
          </b>{" "}
          · {x.id.slice(0, 8)}
          {x.paths.map((path, i) => (
            <small key={i}>{path}</small>
          ))}
          {active && x.error ? (
            <small className="skill-warning">{x.error}</small>
          ) : (
            active &&
            x.requires.length > 0 && (
              <small className={required(x).length ? "skill-warning" : ""}>
                需要同步选择角色　
                {x.requires
                  .map(
                    (id) => view?.roles.find((r) => r.id === id)?.title ?? id,
                  )
                  .join("、")}
              </small>
            )
          )}
        </span>
      </label>
    ));
  }
  return (
    <Sheet
      center
      wide
      dirty={!!count && !success}
      title={"引用与升级 · " + versions[0].name}
      close={() => {
        if (!busy) close();
      }}
      foot={
        success ? (
          <button className="btn primary" onClick={close}>
            完成
          </button>
        ) : active ? (
          <>
            <span>
              {roles.length} 个角色 · {plans.length} 份计划
            </span>
            <button
              className="btn primary"
              disabled={!count || busy || missing}
              onClick={save}
            >
              确认升级并另存新版
            </button>
          </>
        ) : undefined
      }
    >
      <div className="skill-impact">
        {error && <p role="alert">{error}</p>}
        {success ? (
          <p role="status">{success}</p>
        ) : (
          <>
            <label>
              查看引用的版本
              <NativeSelect
                aria-label="查看引用的版本"
                value={v}
                disabled={busy || !!count}
                onChange={(e) => choose(Number(e.target.value))}
              >
                {versions.map((x) => (
                  <option key={x.version} value={x.version}>
                    v{x.version} · {x.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
            {view && (
              <>
                <p>
                  {active
                    ? "将直接使用 v" +
                      v +
                      " 的选中项更新到 v" +
                      view.target.version +
                      "。只新增版本，后续运行需重新预览和授权。"
                    : viewOnly
                      ? "编辑说明只会新增版本。保存后回到技能详情选择要升级的对象。"
                      : "当前是最新版本。选择旧版可预览升级。"}
                </p>
                <p>
                  列出当前角色、最新计划和上级引用。旧计划和原运行保持原快照。停用会影响所有版本。
                </p>
                {view.source.version !== view.target.version && (
                  <section className="pref-text" aria-label="版本影响">
                    <h3>版本影响</h3>
                    <p>
                      {view.comparison.before} → {view.comparison.after} ·{" "}
                      {view.comparison.textChanged ? "说明有变化" : "说明未变"}
                    </p>
                    <p>
                      新增适用工具 · {view.comparison.added.join("、") || "无"}
                      　移除 · {view.comparison.removed.join("、") || "无"}
                    </p>
                    <p>
                      目标前置（含间接引用） ·{" "}
                      {view.comparison.dependencies.join("、") || "无"}
                    </p>
                    <p>
                      新增前置 · {view.comparison.addedNeeds.join("、") || "无"}
                      　移除 · {view.comparison.removedNeeds.join("、") || "无"}
                    </p>
                    {view.comparison.errors.map((e) => (
                      <p key={e} role="alert">
                        {e}
                      </p>
                    ))}
                  </section>
                )}
                <h3>智能体 · {view.roles.length}</h3>
                {list(view.roles, roles, select)}
                <h3>计划 · {view.plans.length}</h3>
                {list(view.plans, plans, pick)}
                <h3>上级技能与子流程 · {view.mentions.length}</h3>
                {view.mentions.map((s, i) => (
                  <small key={i}>{s}</small>
                ))}
              </>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
