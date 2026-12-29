import {PreferenceControls} from "./preference-controls";
import { useEffect, useState } from "react";
import { ArrowUpRight, X, Pin } from "lucide-react";
import {
  defaultPolicy,
  noticeAvailable,
  noticeTypes,
  desktopEvents,
  shortcutDefaults,
  type Replies,
  type DesktopEvent,
  type DesktopPulse,
  type Snapshot,
  type HookEntry,
} from "@orbit/protocol";
import { NativeSelect, Option, Toggle } from "../shared/components";
import { keyLabel, type PreferenceProps } from "./desktop-preferences";
import { NoticePolicy } from "../workspace/desk";
import { NotificationSound } from "./voice/sound-settings";
import { CompanionSettings, MiniPet } from "./companion-settings";
import { HookDetails } from "./host/hook-details";

const { call } = window.hub;
type NoticeProps = PreferenceProps & {
  rights?: Replies["permission"];
  services: { state: Snapshot; now: number; show: (kind: "task", id: string) => void };
};

/** 按真实任务和事件类型解释已保存的提醒策略，不发送测试业务消息。 */
export function NotificationSettings({
  prefs,
  change,
  rights,
  services: { state, now, show },
}: NoticeProps) {
  const [hint, info] = useState("");
  const [task, select] = useState("");
  const [event, choose] = useState<(typeof noticeTypes)[number]>(noticeTypes[0]);
  const tasks = state.tasks.filter((t) => !t.arch);
  const item = tasks.find((t) => t.id === task) ?? tasks[0];
  const policy = state.policy ?? defaultPolicy;
  const mode = policy.modes[event] ?? "即时";
  const reason = !prefs.alerts
    ? "系统通知总开关已关闭"
    : ["已拒绝", "不支持"].includes(rights?.permission ?? "")
      ? "系统权限不允许通知"
      : !item?.notify
        ? "当前任务已静音"
        : mode === "静音"
          ? "此类事件已静音"
          : !noticeAvailable(policy, now)
            ? "不在工作时段或处于免打扰时段，提醒顺延"
            : mode === "定时汇总"
              ? "按 " + policy.digest + " 汇总"
              : "允许即时提醒，重复变化仍会合并";
  return (
    <>
      <Option title="系统通知" hint={"系统权限 · " + (rights?.permission ?? "正在检测")}>
        <button
          className="btn"
          disabled={!prefs.alerts}
          onClick={() => void call({ op: "noticeTest" }).then(info, (e) => info(e.message))}
        >
          测试通知
        </button>
        <Toggle label="系统通知" on={prefs.alerts} change={(alerts) => change({ alerts })} />
      </Option>
      {hint && <p role="status">{hint}</p>}
      <NotificationSound {...{ prefs, change }} />
      <h3>对话</h3>
      <p className="note">
        总开关控制系统投递。对话、构建和钉钉提醒不套用检查任务的工作时段与汇总规则。
      </p>
      {(
        [
          ["chatComplete", "生成完成"],
          ["chatApproval", "等待审批"],
          ["chatFailure", "生成失败"],
        ] as const
      ).map(([key, label]) => (
        <Option title={label} key={key}>
          <NativeSelect
            aria-label={label + "提醒"}
            value={prefs[key] ?? "never"}
            onChange={(e) => change({ [key]: e.target.value })}
          >
            <option value="never">从不</option>
            <option value="background">仅主窗口在后台</option>
            <option value="always">始终</option>
          </NativeSelect>
        </Option>
      ))}
      <h3>服务</h3>
      <Option title="构建结果" hint="控制 Jenkins 跟踪结束时的基础通知，不改变自动化规则。">
        <Toggle
          label="构建结果"
          on={prefs.buildAlerts !== false}
          change={(buildAlerts) => change({ buildAlerts })}
        />
      </Option>
      <Option title="钉钉消息" hint="仍需开启对应账号提醒，不改变消息转发。">
        <Toggle
          label="钉钉消息"
          on={prefs.messageAlerts !== false}
          change={(messageAlerts) => change({ messageAlerts })}
        />
      </Option>
      <h3>检查任务</h3>
      {item ? (
        <section className="pref-detail">
          <b>检查提醒条件</b>
          {(!item.on || !item.conn || prefs.pause) && (
            <p role="status">
              {!item.conn
                ? "任务尚未绑定服务。"
                : !item.on
                  ? "任务已停用，不会定时检查。"
                  : "全局调度已暂停。"}
              下方仅说明出现变化时的提醒策略。
            </p>
          )}
          <div className="pref-grid">
            <label>
              任务
              <NativeSelect
                aria-label="检查通知任务"
                value={item.id}
                onChange={(e) => select(e.target.value)}
              >
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <label>
              变化类型
              <NativeSelect
                aria-label="检查通知类型"
                value={event}
                onChange={(e) => choose(e.target.value as typeof event)}
              >
                {noticeTypes.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </NativeSelect>
            </label>
          </div>
          <p role="status">{reason}</p>
          <small>仅解释当前偏好。首次完整检查只建立基准，系统最终投递结果请查通知记录。</small>
          <p>
            <button className="link" onClick={() => show("task", item.id)}>
              查看任务通知开关 <ArrowUpRight size={14} />
            </button>
          </p>
        </section>
      ) : (
        <p className="note">创建检查任务后可按任务和变化类型核对通知条件。</p>
      )}
      <div className="health">
        <NoticePolicy state={state} />
      </div>
    </>
  );
}

/** 事件对应固定动作，模拟不会写入执行记录，也不会发起网络或命令。 */
export function HookSettings({ prefs, change }: PreferenceProps) {
  const [rows, list] = useState<HookEntry[]>([]);
  const [result, report] = useState("");
  const [rev, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    void call({ op: "hookLog" }).then(
      (v) => {
        if (live) list(v);
      },
      (e) => {
        if (live) report(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [rev]);
  return (
    <>
      <section className="pref-section">
        <h3>事件与动作</h3>
        <p className="note">
          仅处理启用后发生的事件。提示显示在 Orbit 主窗口，不触发系统通知、外部脚本或远程写入。
        </p>
      </section>
      {(Object.keys(desktopEvents) as DesktopEvent[]).map((event) => {
        const action = prefs.hooks?.[event] ?? "off";
        return (
          <Option key={event} title={desktopEvents[event]}>
            <NativeSelect
              aria-label={desktopEvents[event]}
              value={action}
              onChange={(e) => change({ hooks: { [event]: e.target.value } })}
            >
              <option value="off">关闭</option>
              <option value="record">本机记录</option>
              <option value="banner">记录并提示</option>
            </NativeSelect>
            <button
              className="link"
              onClick={() =>
                report(
                  "模拟 · " +
                    desktopEvents[event] +
                    " · " +
                    (action === "off"
                      ? "不会执行"
                      : action === "record"
                        ? "仅写入事件记录"
                        : "记录并在主窗口显示提示"),
                )
              }
            >
              模拟
            </button>
          </Option>
        );
      })}
      {result && <p role="status">{result}</p>}
      <PreferenceControls.Provider value={{prefs,change}}><HookDetails prefs={prefs} /></PreferenceControls.Provider>
      <div className="pref-toolbar">
        <h3>本次运行记录</h3>
        <span className="flex" />
        <button className="btn" onClick={() => refresh((v) => v + 1)}>
          刷新
        </button>
        <button
          className="btn"
          disabled={!rows.length}
          onClick={() =>
            void call({ op: "hookLog", clear: true }).then(
              () => refresh((v) => v + 1),
              (e) => report(e.message),
            )
          }
        >
          清空记录
        </button>
      </div>
      <p className="note">仅保留最近 100 条，任务引擎重启后清空。仅记录名称、动作和时间。</p>
      {rows.map((row, i) => (
        <Option key={i} title={desktopEvents[row.event]} hint={new Date(row.time).toLocaleString()}>
          {row.action === "banner" ? "记录并提示" : "本机记录"}
        </Option>
      ))}
    </>
  );
}

/** 迷你窗只按需开启，关闭窗口或完全退出不会保存开启状态。 */
export function MiniSettings({ prefs, change }: PreferenceProps) {
  const [error, fail] = useState("");
  return (
    <>
      <Option
        title="迷你状态窗"
        hint={
          "用 " +
          keyLabel((prefs.bindings ?? shortcutDefaults).mini) +
          " 显示或隐藏。只显示执行数量，不展示对话正文。"
        }
      >
        <button
          className="btn"
          onClick={() =>
            void call({ op: "miniWindow", action: "toggle" }).catch((e) => fail(e.message))
          }
        >
          显示或隐藏
        </button>
      </Option>
      <CompanionSettings {...{ prefs, change }} />
      <Option title="始终置顶" hint="关闭主窗口后，迷你窗可继续显示后台状态。">
        <Toggle
          label="始终置顶"
          on={prefs.miniPinned !== false}
          change={(miniPinned) => change({ miniPinned })}
        />
      </Option>
      {error && (
        <p className="danger" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** 小窗口仅订阅无内容刷新信号，错误或离线时隐藏旧计数。 */
export function MiniStatus() {
  const [pulse, set] = useState<DesktopPulse>();
  const [error, fail] = useState("");
  useEffect(() => {
    let revision = 0;
    /** 在主进程复核当前执行数量，避免跨刷新覆盖。 */
    function refresh() {
      const v = ++revision;
      void call({ op: "desktopPulse" }).then(
        (data) => {
          if (v !== revision) return;
          document.documentElement.dataset.theme = ["auto", "light", "dark"][data.mode];
          set(data);
          fail("");
        },
        () => {
          if (v === revision) {
            set(undefined);
            fail("任务引擎离线");
          }
        },
      );
    }
    const off = window.hub.listen(refresh);
    refresh();
    return () => {
      revision++;
      off();
    };
  }, []);
  /** 点击仅定位原业务页面，禁止在浮层执行审批或重跑。 */
  function open(
    action: "home" | "hide" | "snapshotDraft" | "running" | "waiting" | "checking" | "builds" | "failed",
  ) {
    void call({ op: "miniWindow", action }).catch((e) => fail(e.message));
  }
  return (
    <section className="mini-surface" aria-label="Orbit 迷你窗">
      <header>
        <strong>Orbit</strong>
        {pulse?.snapshot&&<button aria-label="查看快照草稿" onClick={()=>open("snapshotDraft")}>查看快照</button>}
        {pulse?.pinned && <Pin size={12} />}
        <span className="flex" />
        <button aria-label="打开工作台" onClick={() => open("home")}>
          <ArrowUpRight size={16} />
        </button>
        <button aria-label="关闭迷你窗" onClick={() => open("hide")}>
          <X size={16} />
        </button>
      </header>
      <MiniPet pet={pulse?.pet} />
      <div>
        {(
          [
            ["running", "生成中"],
            ["waiting", "待审批"],
            ["checking", "检查中"],
            ["failed", "异常"],
            ["builds", "构建中"],
          ] as const
        ).map(([id, label]) => (
          <button key={id} disabled={!pulse?.[id]} onClick={() => open(id)}>
            <b>{pulse?.[id] ?? "—"}</b>
            {label}
          </button>
        ))}
      </div>
      <footer>
        {error ||
          (!pulse ? "正在更新…" : pulse.waiting ? "有对话等待你的确认" : "点击数字查看详情")}
      </footer>
    </section>
  );
}
