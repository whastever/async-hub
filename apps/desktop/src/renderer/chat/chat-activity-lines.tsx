import { useState, type ReactNode } from "react";
import {
  BookOpen,
  ChevronRight,
  FilePenLine,
  FileSearch,
  Images,
  Search,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import {
  operationLabels,
  type ChatOperation,
  type ChatTurn,
} from "@orbit/protocol";
import { issueTitle } from "./chat-issue";
import { activityGroups, activityText, operationCategory as category, operationSummary } from "./chat-progress";
import { ContentImage } from "./chat-parts";
import { ReplyImage } from "./reply/reply-tools";

const icons = {
  search: Search,
  command: SquareTerminal,
  read: BookOpen,
  fileSearch: FileSearch,
  view: Images,
  draw: Images,
  edit: FilePenLine,
  code: SquareTerminal,
  tool: Wrench,
  note: BookOpen,
};

/** 进度只解析成对的粗体标记，其余内容作为纯文本，避免加载模型给出的外部资源。 */
function commentary(text: string) {
  return text.split(/\*\*([^*\n]+)\*\*/g).map((part, index) =>
    index % 2 ? <strong key={index}>{part}</strong> : part,
  );
}

/** 仅统计工具明确报告的子操作。缺少命令解析信息时按一次执行计。 */
function localSummary(items: ChatOperation[]) {
  let read = 0,
    search = 0,
    other = 0;
  for (const { kind, actions } of items) {
    read += actions?.read ?? Number(kind === "read");
    search += actions?.search ?? Number(kind === "fileSearch");
    other += actions?.other ?? Number(kind === "command");
  }
  return [
    read && "已读取文件 " + read + " 次",
    search && "已搜索文件 " + search + " 次",
    other && "已运行 " + other + " 条命令",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** 手动开合只在当前窗口保存。换轮次、更换条目不能复用下标对应的选择。 */
export function useDisclosure(memory: Map<string,boolean>, key: string, initial: boolean) {
  const [choice, set] = useState(() => memory.get(key));
  /** 只在用户操作时记录，自动收纳不覆盖手动选择。 */
  function choose(value: boolean) {
    memory.set(key, value);
    set(value);
  }
  return [choice ?? memory.get(key) ?? initial, choose] as const;
}

/** 单行默认省略过长的搜索词或命令，展开后保留可选取的纯文本。 */
function OperationRow({
  text,
  operation,
  running,
  memory,
  identity,
  order,
}: {
  text: string;
  operation: ChatOperation;
  running: boolean;
  memory: Map<string,boolean>;
  identity: string;
  order?: number;
}) {
  const [open, setOpen] = useDisclosure(memory, identity, false);
  const Icon = icons[operation.kind];
  const pending = operation.state === "running";
  return (
    <button
      type="button"
      className="chat-operation-row"
      aria-expanded={open}
      onClick={() => setOpen(!open)}
    >
      <Icon size={14} />
      {order !== undefined && <small aria-label={"本轮过程序号 " + order}>#{order}</small>}
      <span role={running && pending ? "status" : undefined}>
        {!running && pending ? "未返回 · " + text.replace(/^正在/, "") : text}
      </span>
      <ChevronRight size={13} />
    </button>
  );
}

/** 迟到说明可把旧组切成两段。分段和组号共同标识开合状态，兼容没有组号的历史。 */
function groupKey(turn:ChatTurn,index:number){
  const entry=turn.activityEntries?.[index];
  return entry?.group===undefined ? String(entry?.order??index) : entry.section+":"+entry.group;
}

/** 每组单独折叠。图像预览复用本轮已持有的数据，不访问外部文件或网址。 */
function OperationGroup({
  turn,
  indices,
  memory,
}: {
  turn: ChatTurn;
  indices: number[];
  memory: Map<string,boolean>;
}) {
  const start = indices[0];
  const [open, setOpen] = useDisclosure(memory, turn.id + ":group:" + groupKey(turn,start), false);
  const items = indices.map(index => turn.operations![index]);
  const running = turn.status === "生成中";
  const { pending, failed, action, done, missing } = operationSummary(turn, items);
  const active = !!action;
  const kind = (pending.at(-1) ?? items[0]).kind;
  if (kind === "note") return null;
  const titles = operationLabels[kind];
  const local = category(kind) === "command";
  const files =
    local &&
    items.some(
      (item) =>
        item.kind !== "command" || item.actions?.read || item.actions?.search,
    );
  const Icon = files ? BookOpen : icons[kind];
  const first = turn.activity![start];
  // 不同请求编号可能有同一种原因，标题只合并中文概述，原文仍按操作分开保留。
  const cause = items.find(op => op.state === "failed" && op.error)?.error;
  const reason = cause && issueTitle(cause);
  let heading = titles.done + " " + items.length + " 次";
  if (active)
    heading = (files ? "文件与命令" : titles.title) + " · " + pending.length + " 项运行中" +
      (done ? " · 已完成 " + done + " 项" : "");
  else if (failed || pending.length) {
    heading = items.length === 1 && failed
      ? titles.failed
      : (files ? "文件与命令" : titles.title) + " " + items.length + " 次";
  } else if (local) {
    heading = items.length === 1 && kind !== "command" && first.length <= 50
      ? first : localSummary(items);
  } else if (kind === "tool" && items.length === 1 && first.length <= 50) heading = first;
  else if (kind === "view")
    heading =
      "已查看 " +
      items.reduce((sum, item) => sum + (item.previewIndexes?.length || 1), 0) +
      " 张图像";
  // 生图时已有独立的预览和进度，避免为每个占位重复显示三遍相同文案。
  if (active && kind === "draw" && !failed) return null;
  // 成图在正文下方单独展示。没有更多明细时，直接显示一行，避免展开后重复同一句。
  const line = turn.activity![start];
  const shortSearch = kind === "search" && items.length === 1 && line.length <= 48;
  const compact = kind === "draw" || shortSearch;
  if (compact && !failed && (active || !pending.length)) {
    return (
      <li className="chat-operation chat-operation-label" data-current={active} role={active ? "status" : undefined}>
        <Icon size={15} />
        <span>{items.length === 1 ? line : "已生成 " + items.length + " 张图像"}</span>
      </li>
    );
  }
  return (
    <li className="chat-operation" data-current={active}>
      <details open={open}>
        <summary onClick={e => { e.preventDefault(); setOpen(!open); }}>
          <Icon size={15} />
          <span>
            {heading}
            {!!failed && items.length > 1 && " · " + failed + " 次失败"}
            {reason && items.every(op => op.state !== "failed" || (op.error && issueTitle(op.error) === reason)) &&
              " · " + reason}
            {!!missing && " · " + missing + " 次未返回"}
          </span>
          <ChevronRight size={14} />
        </summary>
        <div>
          {items.map((operation, i) => {
            const position = indices[i];
            const previews = operation.previewIndexes?.flatMap((index) => {
              const ref=turn.content?.find(r=>r.kind==="preview"&&r.index===index);
              if(ref)return [<ContentImage key={ref.key} part={ref} turn={turn.id} label={"过程图片 "+(index+1)}/>];
              const src = turn.activityImages?.[index];
              return src
                ? [
                    <ReplyImage
                      key={index}
                      src={src}
                      alt={`过程图片 ${index + 1}`}
                    />,
                  ]
                : [];
            });
            if (previews?.length) return previews;
            const image =
              operation.imageIndex === undefined
                ? undefined
                : turn.input.files[operation.imageIndex];
            const ref=turn.content?.find(r=>r.kind==="file"&&r.index===operation.imageIndex);
            if(ref&&image?.type.startsWith("image/"))return <ContentImage key={position} part={ref} turn={turn.id} type={image.type} label={image.name}/>;
            if (image?.type.startsWith("image/"))
              return (
                <ReplyImage
                  key={position + image.name}
                  src={"data:" + image.type + ";base64," + image.data}
                  alt={image.name}
                />
              );
            return (
              <div key={turn.activityEntries?.[position]?.order ?? position} data-activity-order={turn.activityEntries?.[position]?.order}>
                <OperationRow text={turn.activity![position]} operation={operation} running={running}
                  order={items.length > 1 && local ? turn.activityEntries?.[position]?.order : undefined}
                  memory={memory} identity={turn.id + ":row:" + (turn.activityEntries?.[position]?.order ?? position)} />
                {operation.error && <div className="chat-operation-error">{operation.error}</div>}
              </div>
            );
          })}
        </div>
      </details>
    </li>
  );
}

/** 一个阶段仅包住紧跟计划行的操作，沟通和回答仍在原位置，不按计划名称跨区合并。 */
function PlanStage({turn, index, groups, memory}: {
  turn:ChatTurn; index:number; groups:number[][]; memory:Map<string,boolean>;
}) {
  const entry = turn.activityEntries![index];
  const stats = operationSummary(turn,groups.flat().map(i=>turn.operations![i]));
  const current = turn.status === "生成中" &&
    (turn.activityEntries?.at(-1)?.section === entry.section || !!stats.running);
  const key = turn.id + ":step:" + entry.order;
  const [open, choose] = useDisclosure(memory,key,current);
  const summary = [
    stats.done && "已完成 " + stats.done + " 项操作",
    stats.running && stats.running + " 项运行中",
    stats.failed && stats.failed + " 次失败",
    stats.missing && stats.missing + " 次未返回",
  ].filter(Boolean).join(" · ");
  const title = activityText(turn,index);
  return <li className="chat-plan-stage" data-current={current} data-order={entry.order}>
    {groups.length ? <details open={open} onClickCapture={e=>{
      const target = (e.target as Element).closest("summary");
      if(target && target.parentElement !== e.currentTarget) choose(true);
    }}>
      <summary onClick={e=>{e.preventDefault();choose(!open);}}>
        <ChevronRight size={14}/><span>{title}</span>
        {!open && <span className={stats.failed || stats.missing ? "chat-operation-issues" : ""}>{summary}</span>}
      </summary>
      {open && <ol>{groups.map(indices => <OperationGroup key={groupKey(turn,indices[0])}
        turn={turn} indices={indices} memory={memory}/>)}</ol>}
    </details> : <span>{title}</span>}
  </li>;
}

/** 普通说明保留原顺序，只有引擎标记的公开事件才能获得操作图标和计数。 */
export function ActivityLines({ turn, memory }: { turn: ChatTurn; memory: Map<string, boolean> }) {
  const running = turn.status === "生成中";
  const lines = turn.activity ?? [];
  const rows: ReactNode[] = [];
  const groups = activityGroups(turn);
  for (let i = 0; i < groups.length; i++) {
    const indices = groups[i];
    const index = indices[0];
    const entry = turn.activityEntries?.[index];
    const key = entry?.order ?? index;
    const operation = turn.operations?.[index];
    if (entry?.kind === "plan") {
      const children:number[][] = [];
      while(i+1<groups.length) {
        const next = turn.activityEntries?.[groups[i+1][0]];
        if(next?.kind!=="operation" || next.section!==entry.section) break;
        children.push(groups[++i]);
      }
      rows.push(<PlanStage key={key} turn={turn} index={index} groups={children} memory={memory}/>);
      continue;
    }
    if (operation && operation.kind !== "note") {
      rows.push(<OperationGroup key={groupKey(turn,index)} turn={turn} indices={indices} memory={memory}/>);
      continue;
    }
    const line = activityText(turn, index);
    const tool = index === turn.toolActivity;
    const current = running && index === lines.length - 1 && !turn.reply;
    const Icon = tool ? Wrench : operation ? BookOpen : undefined;
    rows.push(
      <li key={key} data-kind={entry?.kind} data-order={key} data-current={current}
        data-tool={!!Icon} role={current ? "status" : undefined}>
        {Icon && <Icon size={14} />}
        {tool && !running && line.startsWith("正在调用工具 · ")
          ? line.replace("正在调用工具 · ", "工具未返回 · ")
          : operation ? line.trim().replace(/\*\*/g, "") : commentary(line.trim())}
      </li>,
    );
  }
  return <ol>
    {turn.omittedActivity && <li>已省略 {turn.omittedActivity.lines} 条较早的过程记录</li>}
    {rows}
  </ol>;
}
