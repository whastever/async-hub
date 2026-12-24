import { SearchInput } from "./search-input";
import { useEffect, useRef, useState } from "react";
import { Bot, ChevronDown, GripVertical } from "lucide-react";
import {
  resolveSkills,
  type CanvasKind,
  type AgentConfig,
  type FlowSkill,
  type FlowNode,
} from "../../../../packages/protocol/src";

// 每种节点只开放既有执行方式；本机规划、汇合与报告属于固定流程骨架。
const kinds: Partial<Record<FlowNode["tool"], CanvasKind>> = {
  人工举证: "补充验证",
  模型: "分析",
  GitLab: "审核",
  Jenkins: "构建",
  禅道: "缺陷",
};
/** 点击或拖入已配置的智能体。仅预填角色和工具，技能、账号和授权逐项决定。 */
export function AgentPalette({
  agents,
  book,
  free,
  place,
}: {
  agents: AgentConfig[];
  book: FlowSkill[];
  free?: boolean;
  place: (kind: CanvasKind, agent: AgentConfig) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [open, toggle] = useState(false),
    [dragging, drag] = useState(false),
    [query, search] = useState("");
  useEffect(() => {
    if (!open) return;
    /** 点击画布或其他工具时收起候选列表，已输入的搜索词保留。 */
    function outside(e: PointerEvent) {
      if (!root.current?.contains(e.target as Node)) toggle(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const rows = agents.flatMap((agent) => {
    const skills = resolveSkills(book, agent.skills).items;
    if (
      ![agent.name, agent.duty, ...agent.tools, ...skills.map((x) => x.name)]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase())
    )
      return [];
    return agent.tools.flatMap((tool) => {
      const kind = kinds[tool];
      if (!kind || (!free && kind !== "补充验证" && kind !== "分析")) return [];
      return [
        {
          agent,
          tool,
          kind,
          skills: skills
            .filter((x) => x.tools.some((t) => t === tool))
            .map((x) => x.name),
        },
      ];
    });
  });
  return (
    <div
      className="agent-palette"
      ref={root}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          toggle(false);
        }
      }}
    >
      <button
        className="btn"
        aria-expanded={open}
        onClick={() => toggle(!open)}
      >
        <Bot size={15} />
        从智能体添加
        <ChevronDown size={13} />
      </button>
      {open && (
        <div className={"agent-menu" + (dragging ? " dragging" : "")}>
          <SearchInput
            aria-label="查找可用智能体"
            value={query}
            placeholder="按智能体、工具或技能查找"
            onChange={(e) => search(e.target.value)}
          />
          <small>点击添加或拖至画布，再选择本次需要的技能。</small>
          <div>
            {rows.map(({ agent, tool, kind, skills }) => (
              <button
                key={agent.id + tool}
                draggable
                aria-label={"放入" + agent.name + " · " + tool}
                title={agent.duty}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "copy";
                  e.dataTransfer.setData("application/x-orbit-task", kind);
                  e.dataTransfer.setData("application/x-orbit-agent", agent.id);
                  drag(true);
                }}
                onDragEnd={() => {
                  drag(false);
                  toggle(false);
                }}
                onClick={() => {
                  place(kind, agent);
                  toggle(false);
                }}
              >
                <GripVertical size={15} />
                <span>
                  <b>{agent.name}</b> · {tool}
                  <small>{skills.join("、") || agent.duty}</small>
                </span>
              </button>
            ))}
            {!rows.length && <p>没有匹配的智能体</p>}
          </div>
        </div>
      )}
    </div>
  );
}
