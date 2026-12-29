import { Source, useBlockState } from "./reply-state";
import { memo, useContext, useId, useRef, type ReactNode } from "react";
import { ChevronDown, ClipboardList, Download, Maximize2 } from "lucide-react";
import { Icon, Sheet } from "../../shared/components";
import { Action, CopyButton } from "./reply-tools";
import { spreadsheet } from "./reply-format.mjs";

/** 从现有表格采集可见单元格，只在用户点击时构建导出数据。 */
function cells(table: HTMLTableElement) {
  return Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell) => cell.innerText),
  );
}

/** 生成期间按表头稳定列宽，表格写完后交给浏览器根据整列内容排版。 */
export function ReplyTable({
  source,
  children,
  position = 0,
}: {
  source: string;
  children: ReactNode;
  position?: number;
}) {
  const ref = useRef<HTMLTableElement>(null);
  const options = useId();
  const { streaming } = useContext(Source);
  const [large, expand] = useBlockState<boolean>(position, "table", false);
  const widths = streaming
    ? source
        .split("\n", 1)[0]
        .trim()
        .replace(/^\||\|$/g, "")
        .split(/(?<!\\)\|/)
        .map((h) => Math.min(24, Math.max(6, h.trim().length + 4)))
    : [];
  const total = widths.reduce((a, b) => a + b, 0);
  return (
    <div className="reply-grid">
      <div className="reply-table-tools" role="group" aria-label="表格操作">
        <CopyButton label="复制 Markdown 表格" text={source} />
        <Icon
          i={ChevronDown}
          cls="reply-table-more"
          size={12}
          label="更多表格操作"
          popoverTarget={options}
        />
        <div
          id={options}
          popover="auto"
          className="chat-menu reply-table-options"
        >
          <Action
            icon={ClipboardList}
            label="复制到 Excel"
            run={() =>
              navigator.clipboard.writeText(
                spreadsheet(cells(ref.current!), "\t"),
              )
            }
          />
          <Action
            icon={Download}
            label="导出 CSV"
            run={() =>
              window.hub.call({
                op: "replySave",
                format: "csv",
                content: "\ufeff" + spreadsheet(cells(ref.current!), ","),
              })
            }
          />
        </div>
        <Icon
          i={Maximize2}
          size={15}
          label="放大表格"
          onClick={() => expand(true)}
        />
      </div>
      <div
        className="chat-table"
        role="region"
        aria-label="回复表格"
        tabIndex={0}
      >
        <table
          ref={ref}
          style={
            streaming
              ? {
                  tableLayout: "fixed",
                  width: "100%",
                  minWidth: Math.min(12000, widths.length * 108),
                }
              : undefined
          }
        >
          {streaming && (
            <colgroup>
              {widths.map((w, i) => (
                <col key={i} style={{ width: (100 * w) / total + "%" }} />
              ))}
            </colgroup>
          )}
          {children}
        </table>
      </div>
      {large && (
        <Sheet center wide title="查看表格" close={() => expand(false)}>
          <div
            className="chat-table reply-large-table"
            role="region"
            aria-label="放大的表格"
            tabIndex={0}
          >
            <table>{children}</table>
          </div>
        </Sheet>
      )}
    </div>
  );
}

/** 流式纯文本行按原始行内容缓存，保留未完成的最后一格。 */
const Row = memo(function Row({
  line,
  columns,
  head = false,
}: {
  line: string;
  columns: number;
  head?: boolean;
}) {
  const values = line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|");
  const Cell = head ? "th" : "td";
  return (
    <tr>
      {Array.from({ length: columns }, (_, i) => (
        <Cell key={i}>{values[i]?.trim()}</Cell>
      ))}
    </tr>
  );
});

/** 仅优化普通竖线表格；包含链接、对齐标记或转义的表格仍交给 GFM。 */
export function plainTable(text: string) {
  if (!text.startsWith("|") || /[\\:*_~<&\x60$[\]]|www\./i.test(text)) return;
  const [heading, separator, ...rows] = text.trimEnd().split(/\r?\n/);
  if (!separator || !rows.every((r) => r.startsWith("|"))) return;
  const formats = separator
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|");
  if (
    !formats.every((f) => /^\s*-+\s*$/.test(f)) ||
    formats.length !==
      heading
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|").length
  )
    return;
  const columns = formats.length;
  if (columns > 128 || rows.length * columns > 20000) return;
  return (
    <ReplyTable source={text.trimEnd()}>
      <thead>
        <Row head line={heading} columns={columns} />
      </thead>
      <tbody>
        {rows.map((line, i) => (
          <Row key={i} line={line} columns={columns} />
        ))}
      </tbody>
    </ReplyTable>
  );
}
