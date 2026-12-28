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
} from "../../../../packages/protocol/src";
import { ReplyImage } from "./reply-tools";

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

/** 将相邻文件操作与命令放在同一段，遇到下一条说明就另起一组。 */
function category(kind: ChatOperation["kind"]) {
  return kind === "read" || kind === "fileSearch" ? "command" : kind;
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
    other && "已运行命令 " + other + " 次",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** 单行默认省略过长的搜索词或命令，展开后保留可选取的纯文本。 */
function OperationRow({
  text,
  operation,
  running,
}: {
  text: string;
  operation: ChatOperation;
  running: boolean;
}) {
  const [open, setOpen] = useState(false);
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
      <span role={running && pending ? "status" : undefined}>
        {!running && pending ? "未返回 · " + text.replace(/^正在/, "") : text}
      </span>
      <ChevronRight size={13} />
    </button>
  );
}

/** 每组单独折叠。图像预览复用本轮已持有的数据，不访问外部文件或网址。 */
function OperationGroup({
  turn,
  start,
  items,
}: {
  turn: ChatTurn;
  start: number;
  items: ChatOperation[];
}) {
  const running = turn.status === "生成中";
  const pending = items.filter((item) => item.state === "running");
  const failed = items.filter((item) => item.state === "failed").length;
  const active = running && pending.length > 0;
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
  let heading = titles.done + " " + items.length + " 次";
  if (active)
    heading =
      (kind === "command" ? "正在运行命令" : titles.running) +
      " · " +
      items.length +
      " 项";
  else if (failed || pending.length)
    heading =
      (files ? "文件与命令" : titles.title) + " " + items.length + " 次";
  else if (local) heading = localSummary(items);
  else if (kind === "view")
    heading =
      "已查看 " +
      items.reduce((sum, item) => sum + (item.previewIndexes?.length || 1), 0) +
      " 张图像";
  // 生图时已有独立的预览和进度，避免为每个占位重复显示三遍相同文案。
  if (active && kind === "draw") return null;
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
      <details open={running && (!turn.reply || active)}>
        <summary>
          <Icon size={15} />
          <span>
            {heading}
            {!!failed && " · " + failed + " 次失败"}
            {!running &&
              !!pending.length &&
              " · " + pending.length + " 次未返回"}
          </span>
          <ChevronRight size={14} />
        </summary>
        <div>
          {items.map((operation, i) => {
            const previews = operation.previewIndexes?.flatMap((index) => {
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
            if (image?.type.startsWith("image/"))
              return (
                <ReplyImage
                  key={start + i + image.name}
                  src={"data:" + image.type + ";base64," + image.data}
                  alt={image.name}
                />
              );
            return (
              <OperationRow
                key={start + i}
                text={turn.activity![start + i]}
                operation={operation}
                running={running}
              />
            );
          })}
        </div>
      </details>
    </li>
  );
}

/** 普通说明保留原顺序，只有引擎标记的公开事件才能获得操作图标和计数。 */
export function ActivityLines({ turn }: { turn: ChatTurn }) {
  const running = turn.status === "生成中";
  const lines = turn.activity ?? [];
  const rows: ReactNode[] = [];
  for (let index = 0; index < lines.length;) {
    const operation = turn.operations?.[index];
    if (operation && operation.kind !== "note") {
      const start = index;
      const items = [operation];
      index++;
      while (index < lines.length) {
        const next = turn.operations?.[index];
        if (!next || category(next.kind) !== category(operation.kind)) break;
        items.push(next);
        index++;
      }
      rows.push(
        <OperationGroup
          key={operation.kind + start}
          turn={turn}
          start={start}
          items={items}
        />,
      );
      continue;
    }
    const line = lines[index];
    const tool = index === turn.toolActivity;
    const current = running && index === lines.length - 1 && !turn.reply;
    const Icon = tool ? Wrench : operation ? BookOpen : undefined;
    rows.push(
      <li
        key={index}
        data-current={current}
        data-tool={!!Icon}
        role={current ? "status" : undefined}
      >
        {Icon && <Icon size={14} />}
        {tool && !running && line.startsWith("正在调用工具 · ")
          ? line.replace("正在调用工具 · ", "工具未返回 · ")
          : operation ? line.trim().replace(/\*\*/g, "") : commentary(line.trim())}
      </li>,
    );
    index++;
  }
  return <ol>{rows}</ol>;
}
