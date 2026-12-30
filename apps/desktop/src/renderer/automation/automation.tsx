import { useServiceLogs } from "./service-logs";
import { HookSettings } from "../settings/status-settings";
import type { PreferenceProps } from "../settings/desktop-preferences";
import { TraceButton } from "./notice-trail";
import {ExecutionButton} from "./notice-execution";
import { useEffect, useState } from "react";
import {
  accelerator,
  label,
  ruleKinds,
  initialRule,
  asInput,
  type RuleInput,
  type Replies,
  type ServiceSpec,
  type ServiceStatus,
  type SourceRef,
} from "@orbit/protocol";
import { Sheet, NativeSelect } from "../shared/components";
import { RuleEditor, descriptions } from "./rule-editor";
import type { DevProps } from "../workspace/work-data";
import { reason } from "../connections/auth";
const { call } = window.hub;
/** 只从已登记根目录选取已存在脚本，运行时再由主进程进行原生确认。 */
function ServiceEditor({
  props,
  initial,
  close,
}: {
  props: DevProps;
  initial: ServiceSpec;
  close: () => void;
}) {
  const [x, set] = useState(initial),
    [names, list] = useState<Replies["serviceScripts"]>([]),
    [error, fail] = useState("");
  useEffect(() => {
    if (!x.repo) return;
    let alive = true;
    list([]);
    fail("");
    void call({ op: "serviceScripts", id: x.repo }).then(
      (rows) => {
        if (alive) list(rows);
      },
      (e) => {
        if (alive) fail(reason(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [x.repo]);
  const script = names.find((n) => n.name === x.script);
  return (
    <Sheet
      title="本地服务配置"
      close={close}
      dirty={x !== initial}
      foot={
        <button
          className="btn primary"
          disabled={!script || !x.port}
          onClick={() =>
            call({ op: "serviceSave", data: x }).then(close, (e) =>
              fail(reason(e)),
            )
          }
        >
          保存配置
        </button>
      }
    >
      <div className="desk-form dev-form">
        <label>
          工作目录
          <NativeSelect
            value={x.repo}
            onChange={(e) => set({ ...x, repo: e.target.value, script: "" })}
          >
            <option value="">请选择已登记仓库</option>
            {props.data.repos.map((r) => (
              <option value={r.id} key={r.id}>
                {r.path}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label>
          包管理器
          <NativeSelect
            value={x.manager}
            onChange={(e) =>
              set({ ...x, manager: e.target.value as ServiceSpec["manager"] })
            }
          >
            {["pnpm", "npm", "yarn"].map((name) => (
              <option key={name}>{name}</option>
            ))}
          </NativeSelect>
        </label>
        <label>
          项目脚本
          <NativeSelect
            value={x.script}
            onChange={(e) => set({ ...x, script: e.target.value })}
          >
            <option value="">选择 package.json 脚本</option>
            {names.map((n) => (
              <option key={n.name}>{n.name}</option>
            ))}
          </NativeSelect>
        </label>
        <label>
          期望端口
          <input
            type="number"
            min={1}
            max={65535}
            value={x.port}
            onChange={(e) => set({ ...x, port: Number(e.target.value) })}
          />
        </label>
        <p>
          端口通过 PORT
          变量传入。项目可能使用自己的端口设置，运行中仅代表进程启动，请查看日志核对监听地址。
        </p>
        <pre>{script?.command}</pre>
        {error && <div className="warn">{error}</div>}
      </div>
    </Sheet>
  );
}
/** 规则、系统快捷键与服务进程分开管理，规则不能启动命令。 */
export function AutomationPage(props: DevProps & { changePrefs: PreferenceProps["change"] }) {
  const { state, go, follow, act } = props;
  const [data, set] = useState<Replies["ruleIndex"]>({
      rules: [],
      logs: [],
      services: [],
    }),
    [error, fail] = useState(""),
    [tab, select] = useState(props.target ? "执行记录" : "自动化规则");
  const [key, shortcut] = useState("关闭"),
    [editing, edit] = useState<RuleInput>(),
    [service, configure] = useState<ServiceSpec>(),
    [removing, remove] = useState<{ id: string; isRule: boolean }>();
  const [status, update] = useState<ServiceStatus[]>([]);
  const logs = useServiceLogs(tab === "本地服务" ? status : []);
  useEffect(() => {
    let alive = true;
    void Promise.all([
      call({ op: "ruleIndex" }),
      call({ op: "shortcutGet" }),
    ]).then(
      ([data, value]) => {
        if (alive) {
          set(data);
          shortcut(value.key);
          if (value.error) fail(value.error);
        }
      },
      (e) => fail(reason(e)),
    );
    return () => {
      alive = false;
    };
  }, [state]);
  useEffect(() => {
    if (tab !== "本地服务") return;
    let live = true;
    let timer: number;
    /** 前一次读取完毕再刷新，旧响应不能覆盖重启后的新实例。 */
    async function load() {
      try {
        const current = await call({ op: "serviceStatus" });
        if (live) update(current);
      } catch (e) {
        if (live) fail(reason(e));
      } finally {
        if (live) timer = window.setTimeout(load, 2000);
      }
    }
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [tab, state]);
  /** 只跳转到现有业务视图，定位不会执行或补发。 */
  function visit(source: SourceRef) {
    if (source.kind === "原单") {
      if (state.checklist?.some((x) => x.identity === source.id))
        follow(source.id);
      else fail("该记录已不在当前清单");
    } else if (source.kind === "构建") go(6, undefined, source.id);
    else if (source.kind === "需求") go(7, undefined, source.id);
    else if (source.kind === "草稿") go(10, undefined, source.id);
  }
  return (
    <div className="dev-page">
      <div className="desk-actions">
        {["自动化规则", "执行记录", "钩子", "系统快捷键", "本地服务"].map((t) => (
          <button
            key={t}
            className={"btn " + (t === tab ? "primary" : "")}
            onClick={() => {
              select(t);
              fail("");
            }}
          >
            {t}
          </button>
        ))}
      </div>
      {tab === "钩子" && (
        <section className="dev-card">
          <HookSettings prefs={state.prefs} change={props.changePrefs} />
        </section>
      )}
      {state.prefs.pause && tab !== "钩子" && (
        <p className="warn">
          全局调度已暂停。模拟可用，规则不会执行或积压通知。
        </p>
      )}
      {tab === "自动化规则" && (
        <>
          <section className="dev-card">
            <h3>从模板新建</h3>
            <p className="note">先选择范围并模拟命中，再决定是否启用。</p>
            <div className="dev-pair">
              {ruleKinds.map((kind) => (
                <button
                  key={kind}
                  className="dev-row dev-click"
                  onClick={() => edit(initialRule(kind, crypto.randomUUID()))}
                >
                  <span>
                    <b>{kind}</b>
                    <small>{descriptions[kind]}</small>
                  </span>
                </button>
              ))}
            </div>
          </section>
          <section className="dev-card">
            <h3>我的规则 · {data.rules.length}</h3>
            {data.rules.map((r) => (
              <div className="dev-row" key={r.id}>
                <span>
                  <b>
                    {r.name}　{r.enabled ? "已启用" : "已暂停"}
                  </b>
                  <small>
                    {r.kind} · {r.draft?(r.draft.canvas?"画布建议":"待开始任务")+" · v"+r.draft.version:r.notify ? "本机提醒" : "记录"}{" "}
                    {r.relay
                      ? " · 机器人 " + r.relay.botId + " → " + r.relay.owner
                      : " · 不外发"}{" "}
                    · {label(r.since)}
                  </small>
                </span>
                <TraceButton by="rule" id={r.id} />
                <button className="btn" onClick={() => edit(asInput(r))}>
                  {r.enabled ? "修改与预览" : "预览与启用"}
                </button>
                {r.enabled && (
                  <button
                    className="link"
                    onClick={() =>
                      act(() => call({ op: "ruleDisable", id: r.id }))
                    }
                  >
                    暂停
                  </button>
                )}
                <button
                  className="link"
                  onClick={() => remove({ id: r.id, isRule: true })}
                >
                  删除
                </button>
              </div>
            ))}
            {!data.rules.length && (
              <p className="note">没有已保存规则，现有基础通知保持原设置。</p>
            )}
          </section>
        </>
      )}
      {tab === "执行记录" && (
        <section className="dev-card">
          <h3>最近执行 · {data.logs.length}</h3>
          {data.logs.length === 0 && <p className="note">暂无规则执行记录</p>}
          {[...data.logs]
            .sort(
              (a, b) =>
                Number(b.id === props.target) - Number(a.id === props.target),
            )
            .map((x) => (
              <div className="dev-row" key={x.id}>
                <span>
                  <b>
                    {x.name} · {x.result}
                  </b>
                  <small>
                    {label(x.time)} · {x.why}
                  </small>
                  {x.stage && <small>{x.stage}</small>}
                </span>
                <ExecutionButton id={x.id}/>
                <TraceButton
                  by={x.event ? "event" : "rule"}
                  id={x.event ?? x.rule}
                />
                {x.where && (
                  <button className="link" onClick={() => visit(x.where!)}>
                    {x.where.kind === "构建" ? "日志与分析" : "查看来源"}
                  </button>
                )}
              </div>
            ))}
        </section>
      )}
      {tab === "系统快捷键" && (
        <section className="dev-card">
          <h3>唤起 Orbit 命令面板</h3>
          <p>
            窗口内组合可在「设置 → 键盘快捷键」调整。全局快捷键默认关闭。出现冲突将保留原有组合。
          </p>
          <NativeSelect
            aria-label="系统快捷键"
            value={key}
            onChange={(e) => {
              fail("");
              void call({ op: "shortcutSave", key: e.target.value }).then(
                () => shortcut(e.target.value),
                (e) => fail(reason(e)),
              );
            }}
          >
            {accelerator.options.map((k) => (
              <option value={k} key={k}>
                {k.replace("CommandOrControl", "⌘ / Ctrl")}
              </option>
            ))}
          </NativeSelect>
        </section>
      )}
      {tab === "本地服务" && (
        <section className="dev-card">
          <div className="dev-row">
            <span>
              <b>项目启动</b>
              <small>
                只有本人确认后才运行。日志仅暂存当前进程最近 100
                行，端口为配置期望值。
              </small>
            </span>
            <button className="btn" onClick={() => go(9)}>
              管理仓库
            </button>
            <button
              className="btn primary"
              disabled={!props.data.repos.length}
              onClick={() =>
                configure({
                  id: crypto.randomUUID(),
                  manager: "pnpm",
                  script: "",
                  repo: props.data.repos[0]?.id || "",
                  port: 3000,
                })
              }
            >
              新增服务
            </button>
          </div>
          {data.services.map((x) => {
            const repo = props.data.repos.find((r) => r.id === x.repo),
              live = status.find((s) => s.id === x.id),
              running =
                !!live && ["启动中", "运行中", "停止中"].includes(live.state);
            return (
              <div key={x.id}>
                <div className="dev-row">
                  <span>
                    <b>
                      {x.manager} run {x.script} · {live?.state ?? "未启动"}
                    </b>
                    <small>
                      {repo?.path ?? "请重新关联仓库"} · 端口 {x.port}{" "}
                      {live?.detail}
                    </small>
                  </span>
                  {live && (
                    <button className="link" onClick={() => logs.open(x.id)}>
                      运行日志
                    </button>
                  )}
                  <button
                    className="btn"
                    disabled={(!repo && !running) || live?.state === "停止中"}
                    onClick={() =>
                      act(() =>
                        call({
                          op: running ? "serviceStop" : "serviceStart",
                          id: x.id,
                        }),
                      )
                    }
                  >
                    {running ? "停止实例" : "启动服务"}
                  </button>
                  <button
                    className="link"
                    disabled={!repo}
                    onClick={() =>
                      act(() =>
                        call({ op: "repoOpen", id: x.repo, app: "WebStorm" }),
                      )
                    }
                  >
                    打开 IDE
                  </button>
                  <button
                    className="link"
                    disabled={running}
                    onClick={() => configure(x)}
                  >
                    编辑
                  </button>
                  <button
                    className="link"
                    disabled={running}
                    onClick={() => remove({ id: x.id, isRule: false })}
                  >
                    删除
                  </button>
                </div>
              </div>
            );
          })}
          {logs.panel}
        </section>
      )}
      {error && (
        <div className="warn" role="alert">
          {error}
        </div>
      )}
      {editing && (
        <RuleEditor
          initial={editing}
          props={props}
          close={() => edit(undefined)}
        />
      )}
      {service && (
        <ServiceEditor
          initial={service}
          props={props}
          close={() => configure(undefined)}
        />
      )}
      {removing && (
        <Sheet
          center
          title="移除本机配置"
          close={() => remove(undefined)}
          foot={
            <button
              className="btn danger"
              onClick={() =>
                act(async () => {
                  await call({
                    op: removing.isRule ? "ruleRemove" : "serviceRemove",
                    id: removing.id,
                  });
                  remove(undefined);
                })
              }
            >
              确认删除
            </button>
          }
        >
          保留历史记录，取消未执行的相关动作。
        </Sheet>
      )}
    </div>
  );
}
