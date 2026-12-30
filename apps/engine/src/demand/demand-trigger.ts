import {
  formalPattern,
  Problem,
  redact,
  type DemandBoard,
  type RuleInput,
  type Rule,
  type RuleEvent,
  type DemandSuggestion,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import { addNode, inspectDemand } from "./demand-graph";
import { emptyWork } from "./demand-work";
import type { Store } from "../store";

/** 只绑定用户提取过的中性结构。接收位置只允许当前本机画布或新草稿。 */
export function triggerTarget(db: Store, rule: RuleInput) {
  if (db.record("settings", "demandOff"))
    throw new Problem("需求画布处于只读模式");
  const d = rule.draft!;
  const p = formalPattern.safeParse(db.record("demandPattern", d.pattern));
  if (!p.success || p.data.version !== d.version || p.data.id !== d.pattern)
    throw new Problem("模板修订不可用");
  if (d.canvas) {
    const board = db.record<DemandBoard>("demand", d.canvas);
    if (
      !board ||
      (board.work && !["草稿", "推进中"].includes(board.work.phase))
    )
      throw new Problem("接收需求不可用");
  }
  return {
    stamp: fingerprint(p.data),
    label:
      (d.canvas ? "仅投递建议" : "新建待开始草稿") +
      " · 路径 " +
      d.pattern.slice(0, 8) +
      " v" +
      d.version +
      " · " +
      p.data.steps.length +
      " 步 · 上限 " +
      d.limit +
      " 次" +
      (rule.relay
        ? " · 本人私聊 " +
          rule.relay.owner +
          " · 机器人 " +
          rule.relay.botId +
          " · " +
          rule.relay.fields.join("、") +
          " · 至 " +
          new Date(d.until!).toLocaleString()
        : " · 只在本机") +
      (p.data.steps.some((x) => x.sign)
        ? " · 须本人签收"
        : p.data.steps.some((x) => x.skills.length || x.kind === "智能体")
          ? " · 须本人复核"
          : " · 待本人开始"),
  };
}
/** 在规则去重键下发布，独立任务只有草稿与一次新建事件，不复制原单正文或执行许可。 */
export function publishSuggestion(
  db: Store,
  rule: Rule,
  event: RuleEvent,
  key: string,
  id: string,
  now: number,
) {
  const d = rule.draft!,
    target = triggerTarget(db, rule);
  if (db.record("demandSuggestion", key)) return;
  const name = redact(rule.name),
    canvas = d.canvas ?? id;
  const item: DemandSuggestion = {
    id,
    rule: rule.id,
    revision: rule.revision,
    canvas,
    pattern: d.pattern,
    version: d.version,
    time: now,
    name,
    kind: event.kind === "日报草稿" ? "定时" : event.kind,
    stamp: target.stamp,
  };
  if (!d.canvas) {
    const goal =
      name +
      " · " +
      item.kind +
      " · " +
      new Date(event.time).toISOString().slice(0, 16) +
      " UTC";
    const board: DemandBoard = {
      id,
      original: goal,
      main: 1,
      revision: 1,
      nodes: [],
      rooms: [],
      marks: [],
      work: emptyWork(),
    };
    addNode(board, goal, undefined, id).goal = goal;
    inspectDemand(board);
    db.putRecord("demand", id, board);
    db.putRecord("demandVersion", id + ":1", board);
    db.putRecord("demandEvent", id + ":1", {
      kind: "新建",
      room: id,
      revision: 1,
      time: now,
      requestId: id,
    });
  }
  db.putRecord("demandSuggestion", key, item);
}

/** 禁止把连接器响应或动态正文插入固定私聊模板。只在原有私聊授权范围内发送。 */
export function verifyTrigger(rule: Rule, e: RuleEvent, now: number) {
  const d = rule.draft!;
  if (d.until !== undefined && now >= d.until)
    throw new Problem("模板许可过期");
  if (rule.relay) {
    const values = {
      事件: e.kind,
      项目: e.project,
      编号: e.code,
      状态: e.status,
      时间: String(e.time),
    };
    if (
      !d.until ||
      new Set(rule.relay.fields).size !== rule.relay.fields.length ||
      rule.relay.fields.some((k) => {
        const x = values[k];
        return (
          typeof x !== "string" ||
          !x.trim() ||
          x.length > 160 ||
          redact(x) !== x ||
          !/^[-\p{L}\p{N} ._!#()（）/]+$/u.test(x) ||
          x.includes("..") ||
          x.startsWith("/")
        );
      })
    )
      throw new Problem("实际字段超出模板许可");
  }
}

/** 需求页和规则回看共享处理状态。已采纳或拒绝的决定不受后续停用影响。 */
export function suggestionState(
  db: Store,
  item: DemandSuggestion,
  now: number,
) {
  const status = db.record<
    Pick<DemandSuggestion, "serial" | "state" | "applied">
  >("demandSuggestionStatus", item.id);
  const x: DemandSuggestion = {
    ...item,
    state: "待处理",
    serial: 0,
    ...status,
  };
  if (x.state === "拒绝" || x.state === "已采纳") return x;
  const rule = db.record<Rule>("rule", x.rule);
  const template = formalPattern.safeParse(
    db.record("demandPattern", x.pattern),
  );
  if (
    !rule?.enabled ||
    rule.revision !== x.revision ||
    rule.draft?.pattern !== x.pattern ||
    rule.draft.version !== x.version ||
    (rule.draft.canvas ?? x.id) !== x.canvas ||
    !template.success ||
    fingerprint(template.data) !== x.stamp
  )
    x.state = "已替代";
  else if (rule.draft.until !== undefined && rule.draft.until <= now)
    x.state = "过期";
  return x;
}
