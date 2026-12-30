import { Loading, PageLoading } from "../shared/loading";
import { CiInspect } from "../workspace/inspectors";
import { usePagination } from "../shared/pagination";
import { useEffect, useState } from "react";
import { ExternalLink, GitBranch, Play, Save } from "lucide-react";
import {
  Field,
  Sheet,
  KV,
  Badge,
  NativeSelect,
  SearchSelect,
} from "../shared/components";
import { reason } from "../connections/auth";
import {
  detectEnvironment,
  environments,
  type EnvironmentMapping,
  validBuildValue,
  label,
  type BuildPreset,
  type BuildRequest,
  type BuildFeedback,
  type BuildInputs,
  type BuildRun,
  type BuildTarget,
  type JobDetails,
  type RemoteBuild,
} from "@orbit/protocol";

const { call } = window.hub;

/** 只根据已知业务字段组合提供中文说明和风险提示，构建能力由引擎按类型判断。 */
function parameterDisplay(keys: string[]) {
  const branch =
    keys.includes("choice_project") && keys.includes("choice_branch");
  // 远端源分支字段沿用原拼写。
  const merge = branch && keys.includes("taregt_version");
  const create =
    branch &&
    keys.includes("choice_version_type") &&
    keys.includes("allow_developers_push_merge");
  const names = new Map<string, string>();
  if (merge || create) {
    names.set("choice_project", "项目");
    names.set("choice_branch", merge ? "合入目标" : "基准分支");
  }
  if (merge) names.set("taregt_version", "源分支");
  if (create) {
    names.set("choice_version_type", "版本升级类型");
    names.set("allow_developers_push_merge", "允许开发者推送和合并");
  }
  /** 权限选项在填写、核对和历史中保持一致，不改变发给 Jenkins 的原值。 */
  function displayValue(key: string, value: string) {
    if (create && key === "allow_developers_push_merge") {
      if (value === "true") return "允许";
      if (value === "false") return "不允许";
    }
    return value;
  }
  return { merge, create, names, displayValue };
}

export type BuildPanel = {
  target: BuildTarget;
  preset?: BuildPreset;
  mode: "run" | "save" | "history";
  delivery?: Extract<BuildRequest, { op: "ciSubmit" }>["delivery"];
  deliveryLabel?: string;
};
/** 只传递经过校验的服务引用与任务路径，外部链接一律由引擎生成。 */
export function OpenJob({
  target,
  number,
}: {
  target: BuildTarget;
  number?: number;
}) {
  const [error, setError] = useState("");
  return (
    <>
      <button
        type="button"
        className="link"
        title="在 Jenkins 中打开"
        onClick={() =>
          void call({ op: "ciOpen", ...target, number }).catch((e) =>
            setError(reason(e)),
          )
        }
      >
        Jenkins <ExternalLink size={13} />
      </button>
      {error && <span className="danger">{error}</span>}
    </>
  );
}
/** 将耗时展示为秒或分秒，保留排队阶段的空值。 */
export function elapsed(ms?: number) {
  if (ms === undefined) return "";
  const s = Math.round(ms / 1000);
  return (s >= 60 ? Math.floor(s / 60) + " 分 " : "") + (s % 60) + " 秒";
}
/** 根据远端与本机的状态统一展示结果。 */
export function Status({ value }: { value: string }) {
  const tone =
    value === "成功"
      ? "green"
      : /失败|未确认|终止|拒绝|不稳定/.test(value)
        ? "orange"
        : value.endsWith("中")
          ? "blue"
          : "";
  return <Badge tone={tone}>{value}</Badge>;
}
/** 同一份 Jenkins 回填用于历史列表和详情，缺省编号由引擎去重。 */
export function Feedback({ data }: { data?: BuildFeedback }) {
  if (!data?.description && !data?.displayName) return null;
  const text = [data.displayName, data.description].filter(Boolean).join(" · ");
  return (
    <div className="ci-feedback" title={text}>
      {text}
    </div>
  );
}

/** 显示提交时的实际参数，区分无参任务、旧记录缺失和远端回填。 */
export function RunDrawer({
  outside,
  presets,
  run,
  service,
  close,
}: {
  outside: boolean;
  presets: BuildPreset[];
  run: BuildRun;
  service?: string;
  close: () => void;
}) {
  const { authId, user, job, id, number, feedback } = run;
  const [inputs, setInputs] = useState<BuildInputs | null>();
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [busy, setBusy] = useState(false);
  const [rev, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    setInputs(undefined);
    // 通过待办查看窗口外的摘要时，不自动读取远端参数。
    if (outside && !rev) return;
    void call({ op: "ciRunInputs", id })
      .then((result) => {
        if (active) setInputs(result);
      })
      .catch((e) => {
        if (active) setError(reason(e));
      });
    return () => {
      active = false;
    };
  }, [id, rev, outside]);
  /** 允许补查构建结束后才写入的描述，不重发构建。 */
  async function refresh() {
    setBusy(true);
    setRefreshError("");
    try {
      await call({ op: "ciRunFeedback", id });
    } catch (e) {
      setRefreshError(reason(e));
    } finally {
      setBusy(false);
    }
  }
  const { names, displayValue } = parameterDisplay(
    Object.keys(inputs?.values ?? {}),
  );
  return (
    <Sheet title="构建详情" close={close}>
      <div className="ci-target">
        <div className="between">
          <b>
            {job.join(" / ")}
            {number ? " #" + number : ""}
          </b>
          <Status value={run.status} />
        </div>
        <p>
          {service ?? "原账号不可用"} · {user}
        </p>
        <Feedback data={feedback} />
      </div>
      {run.warning && <div className="warn">{run.warning}</div>}
      <div className="between">
        <h3>构建参数</h3>
        {inputs && <Badge>{inputs.source}</Badge>}
      </div>
      {error ? (
        <div className="warn" role="alert">
          {error}
          <button className="link" onClick={() => retry(rev + 1)}>
            重试
          </button>
        </div>
      ) : outside && !rev ? (
        <p>
          已超出历史窗口，保留本机摘要。
          <button className="link" disabled={!service} onClick={() => retry(1)}>
            按原账号查询参数
          </button>
        </p>
      ) : inputs === undefined ? (
        <PageLoading variant="section" label="正在读取构建参数" />
      ) : inputs === null ? (
        <p>本机未留存参数，暂无可展示的 Jenkins 参数。</p>
      ) : Object.keys(inputs.values).length ? (
        <div className="ci-inputs">
          <KV
            data={Object.entries(inputs.values).map(([k, v]) => [
              names.get(k) ?? k,
              displayValue(k, v),
            ])}
          />
          {inputs.source === "Jenkins 回填" && (
            <p>仅展示 Jenkins 返回的普通参数，可能包含默认值。</p>
          )}
        </div>
      ) : (
        <p>本次未传递构建参数。</p>
      )}
      <div className="between">
        <h3>构建信息</h3>
        {service && <OpenJob target={{ authId, user, job }} number={number} />}
      </div>
      <KV
        data={[
          [
            "本机提交",
            new Date(run.time).toLocaleString("zh-CN", { hour12: false }),
          ],
          [
            "提交环境",
            run.environment
              ? run.environment + " · " + run.environmentReason
              : "原记录未保存",
          ],
          ["队列编号", run.queue ?? "—"],
          ["构建编号", number ? "#" + number : "—"],
          ["Jenkins 触发人", feedback?.actor ?? "—"],
          [
            "Jenkins 时间",
            feedback?.time
              ? new Date(feedback.time).toLocaleString("zh-CN", {
                  hour12: false,
                })
              : "—",
          ],
          ["构建耗时", elapsed(run.duration) || "—"],
        ]}
      />
      {service && number && run.status !== "构建中" && (
        <button className="link" disabled={busy} onClick={() => void refresh()}>
          {busy ? <Loading>正在读取…</Loading> : "刷新 Jenkins 回填"}
        </button>
      )}
      <CiInspect run={run} presets={presets} inputs={inputs} />
      {refreshError && (
        <div role="alert" className="warn">
          {refreshError}
        </div>
      )}
    </Sheet>
  );
}
/** 远程历史只读，打开指定构建不重新执行。 */
function History({
  target,
  rows,
}: {
  target: BuildTarget;
  rows: RemoteBuild[];
}) {
  const history = usePagination(rows.length, JSON.stringify(target));
  return rows.length ? (
    <div>
      {history.bar}
      {history.slice(rows).map((b) => (
        <div className="ci-history" key={b.number}>
          <div className="line">
            <b>#{b.number}</b>
            <Status value={b.status} />
            <span className="flex" />
            <OpenJob target={target} number={b.number} />
          </div>
          <p>
            {label(b.time)} · {b.actor || "触发人未知"} · {elapsed(b.duration)}
          </p>
          <Feedback data={b} />
        </div>
      ))}
    </div>
  ) : (
    <p>暂无构建记录</p>
  );
}
/** 独立草稿用于临时构建；仅点击保存才持久化预设。 */
export function BuildEditor({
  panel,
  mapping,
  groups,
  service,
  close,
  done,
}: {
  panel: BuildPanel;
  mapping?: EnvironmentMapping;
  groups: string[];
  service: string;
  close: () => void;
  done: (runId?: string) => Promise<void>;
}) {
  const { target, preset } = panel;
  const initialName = preset?.name ?? target.job.at(-1) ?? "";
  const initialGroup = preset?.group ?? "";
  const [mode, setMode] = useState(preset?.needsSetup ? "save" : panel.mode),
    [copy, setCopy] = useState(false);
  const [spec, setSpec] = useState<JobDetails>(),
    [rows, setRows] = useState<RemoteBuild[]>();
  const [values, change] = useState<Record<string, string>>(
      preset?.values ?? {},
    ),
    [name, setName] = useState(initialName),
    [group, setGroup] = useState(initialGroup);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [rev, reload] = useState(0);
  const [review, setReview] = useState(false),
    [confirmed, confirm] = useState(false);
  const {
    prod,
    name: environment,
    reason: source,
  } = detectEnvironment(target.job, values, mapping);
  const [config, configure] = useState<EnvironmentMapping>();
  useEffect(() => confirm(false), [source]);
  const { merge, create, names, displayValue } = parameterDisplay(
    spec?.fields.map((f) => f.name) ?? [],
  );
  const saving = mode === "save",
    history = mode === "history";
  // Jenkins 异步加载的空字段和预设回填都属于初始值。切换核对、另存页面时仍沿用同一份草稿。
  const dirty =
    name !== initialName ||
    group !== initialGroup ||
    Object.entries(values).some(
      ([key, value]) => value !== (preset?.values[key] ?? ""),
    );
  useEffect(() => {
    let active = true;
    setError("");
    setSpec(undefined);
    setRows(undefined);
    const load =
      panel.mode === "history"
        ? call({ op: "ciHistory", ...target }).then((r) => {
            if (active) setRows(r);
          })
        : call({ op: "ciDetails", ...target }).then((d) => {
            if (active) {
              setSpec(d);
              change((old) =>
                Object.fromEntries(
                  d.fields.map((f) => [f.name, old[f.name] ?? ""]),
                ),
              );
            }
          });
    void load.catch((e) => {
      if (active) setError(reason(e));
    });
    return () => {
      active = false;
    };
  }, [panel, rev, target]);
  const ready =
    !!spec &&
    !spec.blocked &&
    spec.fields.every((f) => validBuildValue(f, values[f.name]));
  /** 保存前由引擎重新核验选项；每次手动提交都有单独的防重编号。 */
  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      if (saving) {
        await call({
          op: "ciSave",
          id: copy ? undefined : preset?.id,
          data: { ...target, values, name, group },
        });
        await done();
      } else if (review) {
        const result = await call({
          op: "ciSubmit",
          ...target,
          id: crypto.randomUUID(),
          presetId: preset?.id,
          delivery: panel.delivery,
          production: prod && confirmed,
          values,
        });
        if (result) await done(result.id);
      }
    } catch (e) {
      setError(reason(e));
      setReview(false);
      confirm(false);
    } finally {
      setBusy(false);
    }
  }
  /** 撤回本次核对，保留临时参数。 */
  function back() {
    setReview(false);
    confirm(false);
    setError("");
  }
  const title = history
    ? "最近 30 次构建"
    : saving
      ? copy
        ? "另存为预设"
        : preset
          ? "编辑预设"
          : "保存为预设"
      : review
        ? "核对构建"
        : "手动构建";
  return (
    <Sheet
      title={title}
      dirty={!busy && dirty}
      close={() => {
        if (!busy) close();
      }}
      foot={(requestClose) =>
        !history && (
          <>
            <button
              className="btn"
              disabled={busy}
              onClick={
                review
                  ? back
                  : saving && !preset?.needsSetup && panel.mode === "run"
                    ? () => setMode("run")
                    : requestClose
              }
            >
              {review || (saving && !preset?.needsSetup && panel.mode === "run")
                ? "返回"
                : "取消"}
            </button>
            {!panel.delivery && !saving && !review && spec && !spec.blocked && (
              <button
                className="btn"
                disabled={busy || !ready}
                onClick={() => {
                  setMode("save");
                  setCopy(!!preset);
                  setError("");
                }}
              >
                <Save size={14} />
                {preset ? "另存为预设" : "保存为预设"}
              </button>
            )}
            {saving && preset && !copy && (
              <button
                className="btn"
                disabled={busy}
                onClick={() => {
                  setCopy(true);
                  setName(name + " 副本");
                }}
              >
                另存为
              </button>
            )}
            <button
              className="btn primary"
              disabled={
                busy ||
                !ready ||
                (saving && (!name.trim() || !group.trim())) ||
                (review && prod && !confirmed)
              }
              onClick={() => {
                if (saving || review) void submit();
                else {
                  setReview(true);
                  setError("");
                }
              }}
            >
              {!busy && !saving && <Play size={14} />}
              {busy
                ? <Loading>正在核验…</Loading>
                : saving
                  ? "保存预设"
                  : review
                    ? "提交构建"
                    : "核对构建"}
            </button>
          </>
        )
      }
    >
      <div className="ci-target">
        <div className="between">
          <b>
            {service} · {target.user}
          </b>
          <OpenJob target={target} />
        </div>
        <p>{target.job.join(" / ")}</p>
        {panel.deliveryLabel && (
          <p className="note" style={{ overflowWrap: "anywhere" }}>
            {panel.deliveryLabel}。请核对参数，实际版本以 Jenkins 回执为准。
          </p>
        )}
        <div
          className={
            prod || environment === "其他" || source.includes("冲突")
              ? "warn"
              : "note"
          }
        >
          {environment} · {source}
          {!review && !history && (
            <button
              className="link"
              onClick={() =>
                configure(
                  mapping ?? {
                    authId: target.authId,
                    user: target.user,
                    job: target.job,
                    defaultEnv: "其他",
                    params: [],
                  },
                )
              }
            >
              环境映射
            </button>
          )}
        </div>
        {config && (
          <MappingEditor initial={config} close={() => configure(undefined)} />
        )}

        {preset && (
          <small>
            {preset.group} / {preset.name}
          </small>
        )}
      </div>
      {error && (
        <div role="alert" className="warn">
          {error}
          <button className="link" onClick={() => reload(rev + 1)}>
            重新读取
          </button>
        </div>
      )}
      {!rows && !spec && !error && <PageLoading label="正在读取 Jenkins" />}
      {rows && <History target={target} rows={rows} />}
      {spec?.blocked && <div className="warn">{spec.blocked}</div>}
      {(merge || create || spec?.usesDefaultPassword) && (
        <div className="warn">
          {spec?.usesDefaultPassword &&
            "密码由 Jenkins 使用默认值，Orbit 不保存或提交密码。"}
          {create &&
            "构建将按所选版本类型创建并推送分支，请核对基准分支和开发者推送、合并权限。"}
          {merge &&
            "构建会合并并推送到所选目标，成功后可能移除源分支的精确保护规则。"}
          {merge &&
            spec?.fields.some(
              (f) =>
                f.name === "choice_branch" && f.options.includes("master/main"),
            ) &&
            "master/main 优先使用 master。"}
        </div>
      )}
      {spec &&
        !spec.blocked &&
        (review ? (
          <>
            <KV
              data={spec.fields.map((f) => [
                names.get(f.name) ?? f.name,
                displayValue(f.name, values[f.name]),
              ])}
            />
            {!spec.fields.length && <p>此任务无需填写参数。</p>}
            {prod ? (
              <div className="ci-prod">
                <b>可能影响生产环境</b>
                <label>
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => confirm(e.target.checked)}
                  />
                  我已核对生产任务和参数，继续确认
                </label>
              </div>
            ) : (
              <p>下一步将打开系统确认框，确认后向 Jenkins 提交一次构建。</p>
            )}
          </>
        ) : (
          <fieldset disabled={busy}>
            {saving && (
              <>
                <Field title="需求 / 场景分组">
                  <SearchSelect
                    label="需求 / 场景分组"
                    options={groups}
                    allowCustom
                    placeholder="输入新分组，或选择已有分组"
                    value={group}
                    maxLength={100}
                    onChange={setGroup}
                  />
                </Field>
                <Field title="预设名称">
                  <input
                    aria-label="预设名称"
                    value={name}
                    maxLength={100}
                    onChange={(e) => setName(e.target.value)}
                  />
                </Field>
              </>
            )}
            {!saving && preset && (
              <p>本次修改只用于当前构建，原预设保持不变。</p>
            )}
            {!spec.fields.length && <p>此任务无需填写参数。</p>}
            {spec.fields.map((f) => {
              const v = values[f.name] ?? "";
              const stale = !!v && !!f.options.length && !validBuildValue(f, v);
              const title = names.get(f.name) ?? f.name;
              /** 只更新本次草稿，保留其他工程的选择。 */
              const update = (val: string) =>
                change({ ...values, [f.name]: val });
              return (
                <Field
                  key={f.name}
                  title={
                    <span className="line">
                      {f.kind === "Git" && <GitBranch size={14} />}
                      {title}
                      <small className="muted">
                        {f.kind === "Git"
                          ? f.options.length + " 个候选"
                          : f.kind}
                      </small>
                    </span>
                  }
                >
                  {f.kind === "Git" ? (
                    <SearchSelect
                      label={f.name}
                      options={f.options}
                      value={v}
                      placeholder="搜索或选择分支、标签"
                      onChange={update}
                    />
                  ) : f.kind === "多选" ? (
                    <div className="ci-choices" role="group" aria-label={title}>
                      {f.options.map((o) => (
                        <label key={o}>
                          <input
                            type="checkbox"
                            checked={v.split(",").includes(o)}
                            onChange={(e) =>
                              update(
                                f.options
                                  .filter((item) =>
                                    item === o
                                      ? e.target.checked
                                      : v.split(",").includes(item),
                                  )
                                  .join(","),
                              )
                            }
                          />
                          {o}
                        </label>
                      ))}
                    </div>
                  ) : f.options.length ? (
                    <NativeSelect
                      aria-label={title}
                      value={v}
                      onChange={(e) => update(e.target.value)}
                    >
                      <option value="">请选择</option>
                      {f.options.map((o) => (
                        <option key={o} value={o}>
                          {displayValue(f.name, o)}
                        </option>
                      ))}
                    </NativeSelect>
                  ) : (
                    <input
                      aria-label={title}
                      value={v}
                      placeholder={
                        merge && f.name === "taregt_version"
                          ? "例如 release/v1.12.4，支持 origin/ 前缀"
                          : "请输入参数，勿填写密钥"
                      }
                      onChange={(e) => update(e.target.value)}
                    />
                  )}
                  {stale && (
                    <small className="danger">不在当前候选中，请重新选择</small>
                  )}
                </Field>
              );
            })}
          </fieldset>
        ))}
    </Sheet>
  );
}

/** 显式配置当前账号与完整任务路径的环境。普通参数只用于比对，禁止录入密钥。 */
function MappingEditor({
  initial,
  close,
}: {
  initial: EnvironmentMapping;
  close: () => void;
}) {
  const [data, set] = useState(initial),
    [error, fail] = useState("");
  /** 保存后由引擎广播，提交阶段会从存储重新判断。 */
  async function save(remove: boolean) {
    try {
      await call({ op: "ciMapping", data: remove ? initial : data, remove });
      close();
    } catch (e) {
      fail(reason(e));
    }
  }
  /** 在映射表中更新一行。 */
  function change(
    index: number,
    fields: Partial<EnvironmentMapping["params"][number]>,
  ) {
    set({
      ...data,
      params: data.params.map((x, i) =>
        i === index ? { ...x, ...fields } : x,
      ),
    });
  }
  return (
    <Sheet
      center
      title="环境映射"
      close={close}
      dirty={data !== initial}
      foot={
        <>
          <button className="btn" onClick={() => save(true)}>
            恢复名称推断
          </button>
          <button className="btn primary" onClick={() => save(false)}>
            保存映射
          </button>
        </>
      }
    >
      <div className="desk-form">
        <p>
          {initial.user} · {initial.job.join("/")}
        </p>
        <label>
          默认环境
          <NativeSelect
            value={data.defaultEnv}
            onChange={(e) =>
              set({
                ...data,
                defaultEnv: e.target.value as EnvironmentMapping["defaultEnv"],
              })
            }
          >
            {environments.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </NativeSelect>
        </label>
        <p>仅填写普通环境参数。命中生产标识时始终增加确认。</p>
        {data.params.map((x, i) => (
          <div className="line" key={i}>
            <input
              aria-label="参数名"
              placeholder="参数名"
              value={x.name}
              onChange={(e) => change(i, { name: e.target.value })}
            />
            <input
              aria-label="参数值"
              placeholder="参数值"
              value={x.value}
              onChange={(e) => change(i, { value: e.target.value })}
            />
            <NativeSelect
              aria-label="目标环境"
              value={x.env}
              onChange={(e) =>
                change(i, { env: e.target.value as typeof x.env })
              }
            >
              {environments.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </NativeSelect>
            <button
              className="link"
              onClick={() =>
                set({ ...data, params: data.params.filter((_, n) => n !== i) })
              }
            >
              移除
            </button>
          </div>
        ))}
        <button
          className="btn"
          onClick={() =>
            set({
              ...data,
              params: [...data.params, { name: "", value: "", env: "PROD" }],
            })
          }
        >
          添加参数条件
        </button>
        {error && <div className="warn">{error}</div>}
      </div>
    </Sheet>
  );
}
