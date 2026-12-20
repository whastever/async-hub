import { usePagination } from "./pagination";
import { useMemo, useState } from "react";
import {
  Blocks,
  Workflow,
  ChevronRight,
  ClipboardList,
  History,
  MessageCircle,
  Settings,
  Inbox,
  ArrowRight,
} from "lucide-react";
import { label, type Snapshot } from "../../../../packages/protocol/src";
import { Seg, Empty } from "./components";
import { activities, type ActivityRow } from "./activity";

const sources = {
  flow: ["编排", Workflow],
  plan: ["编排", Workflow],
  agent: ["编排", Blocks],
  recipe: ["编排", Blocks],
  skill: ["编排", Blocks],
  build: ["构建", Workflow],
  task: ["监控", ClipboardList],
  tasks: ["监控", ClipboardList],
  log: ["监控", History],
  service: ["服务", Blocks],
  settings: ["设置", Settings],
  messages: ["消息", MessageCircle],
  change: ["消息", Inbox],
  pending: ["消息", Inbox],
} as const;

/** 紧凑列表聚合例行检查，展开后按来源筛选并保留单次执行入口。 */
export function Recent({
  state,
  open,
  expanded = false,
  more,
}: {
  state: Snapshot;
  open: (row: ActivityRow) => void;
  expanded?: boolean;
  more: () => void;
}) {
  const [filter, setFilter] = useState(0);
  const tabs = ["全部", "监控", "编排", "构建", "服务", "消息", "设置"];
  // 切换筛选、更新时钟时复用同一份快照，避免重复整理历史执行。
  const history = useMemo(
    () => activities(state, !expanded),
    [state, expanded],
  );
  const rows = history
    .filter((r) => !filter || sources[r.target][0] === tabs[filter])
    .slice(0, expanded ? 100 : 6);
  const recent = usePagination(rows.length, filter);
  return (
    <>
      {expanded ? (
        <div className="recent-filters">
          <Seg list={tabs} v={filter} set={setFilter} />
        </div>
      ) : (
        <div className="between panelhead">
          <h2>最近执行</h2>
          <button className="link muted" onClick={more}>
            查看全部 <ArrowRight size={14} />
          </button>
        </div>
      )}
      {recent.bar}
      {recent.slice(rows).map((row) => {
        const [, Icon] = sources[row.target];
        const warning = [
          "失败",
          "投递失败",
          "已中断",
          "提交未确认",
          "已拒绝",
        ].includes(row.outcome);
        return (
          <button
            key={row.key}
            className={"recent " + (warning ? "attention" : "")}
            onClick={() => open(row)}
          >
            <span className={"recent-icon source-" + row.target}>
              <Icon size={16} />
            </span>
            <span className="flex">
              <b>{row.title}</b>
              <small>
                {row.detail} ·{" "}
                <span
                  className={
                    warning ? "danger" : row.outcome === "未读" ? "accent" : ""
                  }
                >
                  {row.outcome}
                </span>
              </small>
            </span>
            <time>{label(row.time)}</time>
            <ChevronRight size={14} />
          </button>
        );
      })}
      {!rows.length && (
        <Empty title={filter ? "该分类暂无记录" : "暂无近期操作"} />
      )}
      {expanded && (
        <button className="widebtn" onClick={more}>
          查看任务执行记录 <ArrowRight size={14} />
        </button>
      )}
    </>
  );
}
