import { useEffect, useState } from "react";
import { Activity, TriangleAlert } from "lucide-react";
import {
  engineBeatMs,
  type EngineStatus,
  type EngineTask,
  type Snapshot,
} from "@orbit/protocol";
import "./engine-status.css";

/** 只在概览打开期间轮询，其他页面按主进程事件刷新提示，不参与全局状态同步。 */
function useEngineStatus(watch: boolean) {
  const [status, set] = useState<EngineStatus>();
  useEffect(() => {
    let version = 0;
    /** 只采用最新调用的结果，退出后到达的消息会被丢弃。 */
    function read() {
      const seq = ++version;
      void window.hub.call({ op: "engineStatus" }).then(
        (value) => {
          if (seq === version) set(value);
        },
        () => {
          if (seq === version) set(undefined);
        },
      );
    }
    const off = window.hub.listen((e) => {
      if (
        e.kind === "engineHealth" ||
        e.kind === "offline" ||
        e.kind === "online"
      )
        read();
    });
    read();
    const timer = watch ? window.setInterval(read, engineBeatMs) : undefined;
    return () => {
      version++;
      clearInterval(timer);
      off();
    };
  }, [watch]);
  return status;
}

/** 仅展示本机墙钟时间，不根据它推断执行成功或失败。 */
function stamp(at?: number) {
  return at === undefined ? "尚未收到" : new Date(at).toLocaleString();
}

/** 卡住时初始快照也可能收不到，提示和最后一次任务采样必须独立于引擎的回复。 */
export function EngineNotice({
  open,
  compact,
}: {
  open?: () => void;
  compact?: boolean;
}) {
  const status = useEngineStatus(false);
  const [seen, dismiss] = useState<string>();
  if (!status) return null;
  const stale = status.state === "心跳延迟" || status.state === "失联";
  if (!open) return stale ? <EngineDetails status={status} /> : null;
  if (
    !stale &&
    (status.state !== "正常" ||
      seen === status.current?.instance ||
      (!status.previous && !status.recovered.length))
  )
    return null;
  // 对话页在既有标题栏提示，不能靠插入整行把用户正在阅读的消息推到另一处。
  if (compact) {
    const label = stale
      ? "引擎" + status.state
      : status.recovered.length
        ? "引擎重启 · " + status.recovered.length + " 条中断待核对"
        : "引擎已重启";
    return (
      <button
        type="button"
        className="engine-brief"
        onClick={open}
        title="查看后台状态"
      >
        <TriangleAlert size={15} />
        <span role="status">{label}</span>
      </button>
    );
  }
  return (
    <div className="warn engine-notice" role="status">
      <TriangleAlert size={16} />
      <span>
        {stale
          ? status.state === "心跳延迟"
            ? "引擎心跳延迟，任务可能仍在运行，请勿重复提交"
            : "引擎失联，请核对最后的任务记录"
          : status.recovered.length
            ? "引擎启动时发现 " +
              status.recovered.length +
              " 条中断记录，请核对原任务"
            : "任务引擎已重启，可核对上次执行记录"}
      </span>
      <button className="link" onClick={open}>
        查看后台状态
      </button>
      {!stale && (
        <button
          className="link"
          onClick={() => dismiss(status.current?.instance)}
        >
          知道了
        </button>
      )}
    </div>
  );
}

type Navigation = { snapshot: Snapshot; open: (row: EngineTask) => void };

/** 行内入口只定位现有任务，不能直接重启或恢复。 */
function EngineRows({ rows, nav }: { rows: EngineTask[]; nav?: Navigation }) {
  return (
    <ul className="engine-rows">
      {rows.map((row, i) => {
        const title =
          row.kind === "监控"
            ? nav?.snapshot.tasks.find((t) => t.id === row.target)?.name
            : undefined;
        const available =
          nav &&
          (row.kind === "流程" ||
            (row.kind === "监控" &&
              nav.snapshot.logs.some((r) => r.id === row.id)) ||
            (row.kind === "构建" &&
              nav.snapshot.builds.some((r) => r.id === row.id)) ||
            (["对话", "引导", "消息队列"].includes(row.kind) && row.target));
        return (
          <li key={row.kind + row.id + i}>
            <span>
              {row.kind}
              {title && " · " + title}
              <small title={row.id}>
                {row.id.slice(0, 12)}
                {row.since !== undefined && " · " + stamp(row.since)}
              </small>
            </span>
            <strong>{row.stage}</strong>
            {available && (
              <button className="link" onClick={() => nav.open(row)}>
                查看原
                {row.kind === "消息队列" || row.kind === "引导"
                  ? "对话"
                  : row.kind}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** 将最后一次观测和启动恢复分开，避免把上次的运行状态当作当前进度。 */
function EngineDetails({
  status,
  nav,
}: {
  status: EngineStatus;
  nav?: Navigation;
}) {
  const { current, previous, state, recovered } = status;
  const link = state === "正常" ? nav : undefined;
  return (
    <section
      className="engine-status"
      aria-label="后台任务引擎"
      data-state={state}
    >
      <div className="engine-head">
        <Activity size={15} />
        <b>后台引擎 · {state}</b>
        {current && <span>最后心跳 {stamp(current.beat)}</span>}
      </div>
      {state === "心跳延迟" && (
        <p role="alert">
          进程可能仍在运行。这里只显示最后一次采样，不会因心跳超时重新派发。
        </p>
      )}
      <details>
        <summary>
          {current
            ? "引擎 " +
              current.instance.slice(0, 8) +
              (current.pid ? " · PID " + current.pid : "")
            : "引擎已断开"}{" "}
          · 实例详情
        </summary>
        <div>
          主进程 {status.main} · PID {status.pid}
        </div>
        {current && (
          <div>
            引擎 {current.instance} · 启动于 {stamp(current.started)}
          </div>
        )}
        <div>
          关闭窗口保留后台调度，结束项目生成并撤销目录授权。退出 Orbit
          停止调度。
        </div>
      </details>
      {current?.beat !== undefined && (
        <>
          <b>
            {state === "正常" ? "本次采样" : "上次采样"} · {current.work.length}{" "}
            项
          </b>
          {!!current.work.length && (
            <EngineRows rows={current.work} nav={link} />
          )}
        </>
      )}
      {!!recovered.length && (
        <>
          <b>启动时核对的中断记录 · {recovered.length} 项</b>
          <EngineRows rows={recovered} nav={link} />
          <div>仅记录启动时的处理结果。后续进度请查看原任务。</div>
        </>
      )}
      {previous && (
        <details className="engine-history">
          <summary>
            上次引擎退出 · {previous.work.length} 项采样 ·{" "}
            {stamp(previous.exit)}
          </summary>
          <div>
            {previous.instance}
            {previous.pid && " · PID " + previous.pid} · 退出码 {previous.code}
          </div>
          <div>最后心跳 {stamp(previous.beat)}。退出前采样可能已过时。</div>
          <EngineRows rows={previous.work} nav={link} />
        </details>
      )}
    </section>
  );
}

/** 任务概览中的常驻入口。 */
export function EngineCard(nav: Navigation) {
  const status = useEngineStatus(true);
  return status ? (
    <EngineDetails status={status} nav={nav} />
  ) : (
    <p role="status">正在读取后台状态…</p>
  );
}
