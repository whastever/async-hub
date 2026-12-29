import { useEffect, useState, useRef } from "react";
import {
  refOf,
  type CapabilityReplies,
  type PatchBase,type PatchBranch,
  type PatchPreview,
  type PatchLog,
  type PatchCheck,
  type LabStatus,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { reason } from "../connections/auth";

const { call } = window.hub;
/** 本地开发独立于只读评审，工作副本只由本人显式选择和修改。 */
export function Development({ close }: { close: () => void }) {
  const [catalog, list] = useState<CapabilityReplies["capIndex"]>(),
    [lab, status] = useState<LabStatus>();
  const [branches,available]=useState<PatchBranch[]>([]),[pick,branch]=useState(""),[parts,keep]=useState<PatchPreview[]>([]),[verification,verify]=useState("");
  const source=branches.find(x=>x.child===pick);
  const [repo, choose] = useState(""),
    [paths, input] = useState(""),
    [base, freeze] = useState<PatchBase>();
  const [texts, edit] = useState<string[]>([]),
    [selection, select] = useState<string[]>([]),
    [requireTest, requireAuto] = useState(true);
  const [view, preview] = useState<PatchPreview>(),
    [history, logs] = useState<PatchLog[]>([]),
    [check, show] = useState<PatchCheck>();
  const [note, record] = useState(""),
    [error, fail] = useState(""),
    [message, notice] = useState(""),
    [busy, lock] = useState(false),
    pending = useRef(false);
  /** 避免双击重复申请，操作期间不允许编辑本次版本。 */
  async function run(op: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    lock(true);
    fail("");
    notice("");
    try {
      await op();
    } catch (e) {
      fail(reason(e));
    } finally {
      pending.current = false;
      lock(false);
    }
  }
  useEffect(() => {
    void run(async () => {
      available(await call({op:"patchBranches"}));
      list(await call({ op: "capIndex" }));
      status(await call({ op: "labCheck" }));
      logs(await call({ op: "patchHistory" }));
    });
  }, []);
  /** 修改输入时不保留旧预览或手工依据。 */
  function reset() {
    freeze(undefined);
    preview(undefined);
    edit([]);
    select([]);
    show(undefined);
    record("");
  }
  /** 主进程在真正落盘前用不可由页面填写的目标指纹另行确认。 */
  function decide(approve: boolean) {
    if (!view) return;
    void run(async () => {
      const result = await call({
        op: "patchDecide",
        ticket: view.ticket,
        approve,
      });
      reset();
      notice(result.decision + " · 未运行自动测试");
      logs(await call({ op: "patchHistory" }));
      show(await call({ op: "patchCheck", id: result.id }));
    });
  }
  const dirty = !!note || !!base?.files.some((f, i) => texts[i] !== f.text);
  return (
    <Sheet
      title="本地开发"
      center
      wide
      close={() => {
        if (!pending.current) close();
      }}
      dirty={dirty}
    >
      <fieldset
        className="review-pane"
        disabled={busy}
        style={{ minWidth: 0, padding: 0, border: 0 }}
      >
        <strong>1 · 冻结本地文件</strong>
        {!!branches.length&&<label>关联已复核子项<NativeSelect disabled={!!base} value={pick} onChange={e=>branch(e.target.value)}><option value="">独立补丁</option>{branches.map(x=><option key={x.child} value={x.child}>{x.label} · r{x.revision}</option>)}</NativeSelect></label>}
        {!!parts.length&&<article>{parts.map(p=><p key={p.ticket}>{p.paths.join("、")} <button className="link" onClick={()=>keep(parts.filter(x=>x!==p))}>移除</button></p>)}
        <button className="btn" disabled={!!base} onClick={()=>void run(async()=>{preview(await call({op:"patchCombine",tickets:parts.map(x=>x.ticket)}));keep([]);verify("")})}>汇总父级补丁</button></article>}
        <small>
          仅选已登记的 Git
          仓库。每行填写一个已有的普通文本文件，含需要一起核对的锁文件和配置。冻结不会改动原件或暂存区。
        </small>
        <label>
          补丁仓库
          <NativeSelect
            disabled={!!base||!!parts.length}
            value={repo}
            onChange={(e) => {
              choose(e.target.value);
              input("");
            }}
          >
            <option value="">选择已登记仓库</option>
            {catalog?.repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {r.id.slice(0, 8)}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label>
          相对路径
          <textarea
            disabled={!!base}
            value={paths}
            onChange={(e) => input(e.target.value)}
            placeholder="src/index.ts"
          />
        </label>
        {!base ? (
          <button
            className="btn"
            disabled={!repo || !paths.trim()}
            onClick={() =>
              void run(async () => {
                const b = await call({
                  op: "patchFreeze",
                  repo,
                  paths: paths
                    .split("\n")
                    .map((p) => p.trim())
                    .filter(Boolean),
                });
                freeze(b);
                edit(b.files.map((f) => f.text));
                show(undefined);
              })
            }
          >
            冻结输入
          </button>
        ) : (
          <>
            <small>
              {base.head} · {new Date(base.expires).toLocaleTimeString()}{" "}
              前有效。编辑目标正文并勾选要应用的文件。
            </small>
            {base.files.map((f, i) => (
              <section key={f.path}>
                <label>
                  <input
                    type="checkbox"
                    checked={selection.includes(f.path)}
                    onChange={(e) => {
                      preview(undefined);
                      select(
                        e.target.checked
                          ? [...selection, f.path]
                          : selection.filter((p) => p !== f.path),
                      );
                    }}
                  />
                  {f.path} · {f.tracked ? "已跟踪" : "未跟踪"}
                  {f.staged ? " · 有暂存变化" : ""}
                  {f.dirty ? " · 工作树与索引不同" : ""}
                </label>
                <label>
                  目标正文 · {f.path}
                  <textarea
                    spellCheck={false}
                    value={texts[i]}
                    onChange={(e) => {
                      const target = f.text.includes("\r\n")
                        ? e.target.value.replace(/\r?\n/g, "\r\n")
                        : e.target.value;
                      edit(texts.map((x, j) => (i === j ? target : x)));
                      preview(undefined);
                    }}
                  />
                </label>
              </section>
            ))}
            <label>
              <input
                type="checkbox"
                checked={requireTest}
                onChange={(e) => {
                  requireAuto(e.target.checked);
                  preview(undefined);
                }}
              />
              签收必须有自动测试
            </label>
            <div className="review-row">
              <button
                className="btn"
                disabled={!selection.length}
                onClick={() =>
                  void run(async () =>
                    preview(
                      await call({
                        op: "patchPreview",
                        branch:source?{canvas:source.canvas,child:source.child,revision:source.revision}:undefined,
                        base: base.base,
                        requireTest,
                        changes: base.files.flatMap((f, i) =>
                          selection.includes(f.path)
                            ? [{ path: f.path, text: texts[i] }]
                            : [],
                        ),
                      }),
                    ),
                  )
                }
              >
                预览补丁
              </button>
              <button className="btn" onClick={reset}>
                放弃副本
              </button>
            </div>
          </>
        )}
        {view && (
          <section>
            <strong>2 · 逐文件核对</strong>
            <p>
              {view.project} · 目标 {view.target}
            </p>
            <pre>{view.diff}</pre>
            {view.link.parts&&<article>
            <p>{view.branch?"仅子项副本，不能直接应用":"父级组合，必须按完整差异重新验证"} · {view.requireTest?"必需隔离测试尚未通过":"仅人工核对"}</p>
            {view.link.parts.map(p=><small key={p.child}>子项 {p.child.slice(0,8)} · r{p.revision} · {p.paths.join("、")} </small>)}
            {!view.checked?<><input placeholder="本次差异的核实依据" value={verification} onChange={e=>verify(e.target.value)}/><button className="btn" disabled={verification.trim().length<4} onClick={()=>void run(async()=>{preview(await call({op:"patchVerify",ticket:view.ticket,note:verification}));verify("")})}>核对本次选择</button></>:view.branch?<button className="btn" onClick={()=>{keep([...parts.filter(p=>p.link.artifact!==view.link.artifact),view]);reset();branch("")}}>保留子项副本</button>:<small>已记录组合人工核对</small>}
            </article>}
            <div className="review-row">
              <button
                className="btn"
                onClick={() =>
                  void run(async () => {
                    if (await call({ op: "patchExport", ticket: view.ticket }))
                      notice("补丁已另存");
                  })
                }
              >
                导出补丁
              </button>
              <button className="btn" onClick={() => decide(false)}>
                拒绝应用
              </button>
              <button
                className="btn primary"
                disabled={!view.canWrite}
                onClick={() => decide(true)}
              >
                确认应用到工作树
              </button>
            </div>
            {!view.link.parts&&!view.canWrite && <p>未加载安全写入模块，只能导出补丁。</p>}
          </section>
        )}
        {message && <p role="status">{message}</p>}
        {error && <p role="alert">{error}</p>}
        {lab && (
          <section>
            <strong>隔离测试 · {lab.enabled ? "已启用" : "未开放"}</strong>
            <p>
              {lab.host} · {lab.backend}
            </p>
            <p>{lab.reasons.join("。")}</p>
            <small>
              当前未签发运行许可，未启动实例。补丁许可不授予命令执行权限。
            </small>
            <div className="review-row">
              <button
                className="btn"
                onClick={() =>
                  void run(async () => status(await call({ op: "labCheck" })))
                }
              >
                重新检查环境
              </button>
              <button
                className="btn"
                onClick={() =>
                  void run(async () =>
                    status(
                      await call({
                        op: "labRequest",
                        entry: { kind: "test", id: "node-test" },
                        origin: "工具",
                      }),
                    ),
                  )
                }
              >
                检查注册测试
              </button>
              {catalog?.skills
                .filter((s) => s.level === 4 && !s.disabled)
                .map((s) => (
                  <button
                    className="btn"
                    key={s.id + s.version}
                    onClick={() =>
                      void run(async () =>
                        status(
                          await call({
                            op: "labRequest",
                            entry: { kind: "skill", ref: refOf(s) },
                            origin: "S4",
                          }),
                        ),
                      )
                    }
                  >
                    检查 S4 · {s.name} v{s.version}
                  </button>
                ))}
            </div>
          </section>
        )}
        {check && (
          <section>
            <strong>
              {check.log.decision} · {check.verdict}
            </strong>
            <p>
              成果 {check.log.link.artifact} · v{check.log.link.revision} · 尝试{" "}
              {check.log.link.attempt}
            </p>
            {check.log.reason && <p role="alert">{check.log.reason}</p>}
            {check.log.files.map((f) => (
              <p key={f.path}>
                {f.path} · {f.state}{" "}
                {f.residue && "请人工核对同目录 " + f.residue + ".old / .new"}
              </p>
            ))}
            {check.log.manual && <p>本人记录 · {check.log.manual.note}</p>}
            {check.current && (
              <>
                <label>
                  人工验证依据
                  <textarea
                    value={note}
                    maxLength={400}
                    onChange={(e) => record(e.target.value)}
                  />
                </label>
                <button
                  className="btn"
                  disabled={note.trim().length < 4}
                  onClick={() =>
                    void run(async () => {
                      show(
                        await call({
                          op: "patchEvidence",
                          id: check.log.id,
                          note,
                        }),
                      );
                      record("");
                    })
                  }
                >
                  记录人工依据
                </button>
              </>
            )}
          </section>
        )}
        <strong>补丁历史 · 点击重新核实版本</strong>
        {history.map((h) => (
          <button
            key={h.id}
            className="review-item"
            onClick={() =>
              void run(async () => {
                show(await call({ op: "patchCheck", id: h.id }));
                record("");
              })
            }
          >
            {new Date(h.stamp).toLocaleString()} · {h.decision} ·{" "}
            {h.files.map((f) => f.path).join("、")} · {h.target.slice(0, 10)}
          </button>
        ))}
      </fieldset>
    </Sheet>
  );
}
