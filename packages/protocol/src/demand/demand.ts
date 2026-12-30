import { skillRef } from "../skills/skill-types";
import { workAction, demandWork, type WorkView } from "./demand-work";
export * from "./demand-work";
import { z } from "zod";
import { browserLocation } from "../settings/browser-effects";
import { attachmentLimit, chatChoice } from "../chat/chat";
import { libraryScope, taskFiles } from "../skills/knowledge";
import { condition, recipeRef, transfer } from "../flow/blocks";
import { criterion, nodeTypes, flowTools, flowPlan } from "../flow/flow";

const id = z.uuid(),
  rev = z.int().nonnegative(),
  text = z.string().trim().min(1).max(4000),
  optional = z.string().max(4000),
  title = text.max(180),
  ids = z.array(id).max(256);
export const demandKinds = ["人工", "规则", "审批", "工具", "智能体"] as const;
const details = z.strictObject({
  name: title,
  goal: optional,
  scope: optional,
  delivery: optional,
  check: optional,
  required: z.boolean(),
  kind: z.enum(demandKinds),
  tool: z.enum(flowTools).optional(),
  agent: title.optional(),
  deps: ids,
  when: condition.optional(),
  inputs: z.array(transfer).max(60),
});
export type DemandDetails = z.infer<typeof details>;
// 引擎写入的来源和执行引用不进入可编辑字段，导入计划不能继承执行许可。
const key = criterion.shape.id;
export const demandNode = details.extend({
  id,
  parent: id.optional(),
  revision: z.int().positive(),
  origin: z.string().optional(),
  operation: z.enum(nodeTypes).optional(),
  skills: z.array(skillRef).max(24).optional(),
  requirements: z.array(key).optional(),
  // 验证只等待指定版本产出，不能隐式跟随最新版本。
  verify: z.strictObject({ node: id, version: z.int().positive() }).optional(),
  sign: z.boolean().optional(),
  binding: z
    .strictObject({ attempt: id, revision: z.int().positive(), branch: id })
    .optional(),
});
export type DemandNode = z.infer<typeof demandNode>;
const excerpt = z.strictObject({
  turn: id,
  side: z.enum(["问答", "提问", "回复"]),
  start: rev.optional(),
  end: rev.optional(),
  files: z.array(rev),
});
export type DemandExcerpt = z.infer<typeof excerpt>;
const discussion=z.strictObject({thread:id,id,revision:rev}).optional();
const selected = z.strictObject({
  thread: id,
  turns: ids.min(1),
  excerpts: z.array(excerpt).max(256).optional(),
});
const anchor = { room: id, turn: id },
  side = z.enum(["提问", "回复"]);
const why = text.max(1000);
// 文稿只接收文字，图的身份、权限、执行和验收状态均由引擎确定。
const outline = z.string().min(1).max(24000);
const citation = z.strictObject({ ...anchor, part: side });
// 桌面只能提交临时预览编号及选中的连续原文。永久身份、时间和截断状态均由引擎重建。
const dwsSelection=z.array(z.strictObject({id,text:text.max(320)})).min(1).max(20);
export type DwsSelection=z.infer<typeof dwsSelection>;
const annotation = z.strictObject({
  dws:z.array(z.strictObject({key:z.string().regex(/^[a-f0-9]{64}$/),time:rev,kind:z.enum(["direct","mention"]),truncated:z.boolean()})).min(1).max(20).optional(),
  id, node: id, revision: rev.positive(), at: rev.positive(), time: rev,
  kind: z.enum(["补充", "待澄清", "回应"]),
  text, replyTo: id.optional(), source: citation.optional(),
  // 各版文稿只保留位置，裁剪图按批注身份另存，避免修订复制和自动进入上下文。
  web:browserLocation.optional(),
});
export type DemandAnnotation = z.infer<typeof annotation>;
export type DemandCitation = z.infer<typeof citation>;
export const demandStep = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("新增"),
    id,
    parent: id,
    name: title,
    goal: optional,
    scope: optional.optional(),
    delivery: optional,
    check: optional,
    required: z.boolean(),
    deps: ids,
    why,
  }),
  z.strictObject({
    op: z.literal("拆分"),
    node: id,
    names: z.array(title).min(2).max(60),
    why,
  }),
  z.strictObject({
    op: z.literal("合并"),
    nodes: ids.min(2),
    name: title,
    why,
  }),
  z.strictObject({ op: z.literal("删除"), node: id, why }),
  z.strictObject({
    op: z.literal("排序"),
    node: id,
    before: id.optional(),
    why,
  }),
  z.strictObject({
    op: z.literal("调整"),
    node: id,
    parent: id.optional(),
    name: title.optional(),
    goal: optional.optional(),
    scope: optional.optional(),
    check: optional.optional(),
    delivery: optional.optional(),
    deps: ids.optional(),
    when: condition.nullable().optional(),
    why,
  }),
]);
export type DemandStep = z.infer<typeof demandStep>;
// 模板索引只含中性槽位、结构与规则，目标内容由新需求重新绑定。
const slot = z.int().positive();
export const formalPattern = z.strictObject({
  id,
  version: z.literal(1),
  steps: z
    .array(
      z.strictObject({
        slot,
        parent: slot.optional(),
        kind: z.enum(demandKinds),
        operation: z.enum(nodeTypes).optional(),
        tool: z.enum(flowTools).optional(),
        required: z.boolean(),
        deps: z.array(slot),
        when: z
          .strictObject({ from: slot, grade: condition.shape.grade })
          .optional(),
        inputs: z.array(transfer.extend({ from: slot })),
        sign: z.boolean(),
        verify: slot.optional(),
        automatic: z.boolean(),
        skills: z.array(skillRef),
      }),
    )
    .min(1),
});
export type FormalPattern = z.infer<typeof formalPattern>;
const action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("提取路径"), nodes: z.array(id).min(1) }),
  z.strictObject({
    kind: z.literal("套用路径"),
    suggestion:id.optional(),
    parent: id,
    pattern: id,
    version: z.literal(1),
    bindings: z.array(
      z.strictObject({
        slot,
        name: title,
        goal: text,
        delivery: text,
        check: text,
      }),
    ),
  }),
  workAction,
  z.strictObject({
    kind: z.literal("新建"),
    dws:dwsSelection.optional(),
    outline: outline.optional(),
    sample:z.literal("消息中心").optional(),
    goal: text,
    scope: optional,
    project: libraryScope.shape.project,
    discussion,
    source: selected.optional(),
    plan: flowPlan.optional(),
  }),
  z.strictObject({ kind: z.literal("关联"), discussion, source: selected }),
  z.strictObject({
    kind: z.literal("整理文稿"), node: id, outline, source: citation.optional(),
  }),
  z.strictObject({
    kind: z.literal("批注"), node: id, at: rev.positive(), text,
    dws:dwsSelection.optional(),
    category: annotation.shape.kind, replyTo: id.optional(), source: citation.optional(),
    capture:z.strictObject({location:browserLocation,png:z.string().min(60).max(attachmentLimit).regex(/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/)}).optional(),
  }),
  z.strictObject({
    kind: z.literal("改计划"),
    changes: z.array(demandStep).max(60),
    // 本人选中的条款、疑问、回应及依据共用一张预览票据。模型不能直接签发决定。
    review: z.strictObject({
      // 本人改写与模型原步骤分开校验，只准覆盖文案。
      edits: z.array(z.strictObject({
        index: rev, name: title.optional(), goal: optional.optional(), scope: optional.optional(),
        delivery: optional.optional(), check: optional.optional(),
      })).max(60).optional(),
      syncTitles: z.array(z.strictObject({ node: id, requirement: key })).max(60).optional(),
      questions: z.array(z.strictObject({ index: rev, node: id })).max(12),
      replies: z.array(z.strictObject({ question: id, text })).max(60),
      decision: z.strictObject({ reason: text, previous: id.optional() }).optional(),
      requirements: z.array(z.strictObject({ node: id, title })).max(60),
    }).optional(),
    feedback:z.array(z.enum(["采纳","拒绝","待处理"])).max(60).optional(),
    source: z.strictObject(anchor).optional(),
  }).refine(a => a.review ? !!a.source && !a.feedback && !!(a.changes.length ||
    a.review.questions.length || a.review.replies.length || a.review.decision ||
    a.review.requirements.length) : a.changes.length > 0, "请选择至少一项建议"),
  z.strictObject({
    kind: z.literal("调整要求"),
    requirement: key.optional(),
    title,
    required: z.boolean(),
    nodes: z.array(id),
    reason: text,
  }),
  z.strictObject({
    kind: z.literal("拆解"),
    parent: id,
    question: text.optional(),
    names: z.array(title).min(1).max(60),
    chain: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("子流程"), parent: id, recipe: recipeRef }),
  z.strictObject({
    kind: z.literal("编辑"),
    node: id,
    parent: id.optional(),
    details,
  }),
  z.strictObject({
    kind: z.literal("记录"),
    room: id,
    question: text,
    answer: optional,
    // 明确从方向比较卡提交。普通记录不产生决定。
    decision: z.strictObject({
      previous: id.optional(), annotation: id.optional(), reason: optional.optional(),
    }).optional(),
  }),
  z.strictObject({
    kind: z.literal("决定"),
    ...anchor,
    part: side,
    question: id,
    reason: optional,
  }),
  z.strictObject({
    kind: z.literal("探索"),
    ...anchor,
    before: z.boolean(),
    mark: id.optional(),
    name: title,
  }),
  z.strictObject({
    kind: z.literal("采纳"),
    ...anchor,
    part: side,
    previous: id.optional(),
  }),
  z.strictObject({ kind: z.literal("另建"), ...anchor, name: title }),
  z.strictObject({
    kind: z.literal("成果"),
    ...anchor,
    part: side,
    name: title,
  }),
  z.strictObject({ kind: z.literal("交接"), artifact: id, to: id }),
  z.strictObject({ kind: z.literal("恢复主线"), ...anchor, path: rev }),
  z.strictObject({ kind: z.literal("解除关联"), ...anchor }),
  z.strictObject({ kind: z.literal("撤销") }),
  z.strictObject({ kind: z.literal("重做") }),
  z.strictObject({
    kind: z.literal("咨询"),
    targets: z.array(id).min(1).max(60).optional(),
    purpose: z.enum(["讨论", "拆解建议", "画布", "梳理文稿", "核对需求"]).optional(),
    room: id,
    question: text,
    choice: chatChoice,
    library: libraryScope,
    files: taskFiles,
    omit: z.array(z.string().max(100)).max(512),
  }),
]);
export type DemandAction = z.infer<typeof action>;
const position = z.strictObject({
  room: id,
  focus: id,
  turn: id.optional(),
  part: side.optional(),
  view: z.enum(["对话", "分屏", "画布"]),
  fold: ids,
  zoom: z.number().min(0.5).max(2),
  scroll: z.number().nonnegative(),
  // 旧画布的滚动量仍表示从默认布局向右、向下查看的距离。反方向平移可为负。
  x: z.number(),
  y: z.number(),
  listScroll: z.number().nonnegative().optional(),
});
export type DemandPosition = z.infer<typeof position>;
const change = { requestId: id, canvas: id, revision: rev, action };
// 调试只接收合成输入，禁止提交真实工具、许可、执行身份与证据。
const debugMove = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("建立") }),
  z.strictObject({ op: z.enum(["单步", "继续", "重置", "关闭"]) }),
  z.strictObject({ op: z.literal("断点"), node: id, enabled: z.boolean() }),
  z.strictObject({
    op: z.literal("模拟"),
    node: id,
    body: text,
    result: z.enum(["通过", "不通过", "缺证"]),
    required: z.boolean(),
    fields: z
      .array(z.strictObject({ key: transfer.shape.field, value: text }))
      .max(32),
  }),
]);
export type DebugMove = z.infer<typeof debugMove>;
export type TrialView = {
  id: string;
  canvas: string;
  revision: number;
  serial: number;
  next?: string;
  status: string;
  breaks: string[];
  samples: Extract<DebugMove, { op: "模拟" }>[];
  trace: {
    node: string;
    name: string;
    body: string;
    handoff: string[];
    result: string;
  }[];
};
export const demandRequests = [
  z.strictObject({op:z.literal("demandTrace"),mode:z.enum(["固定工作流","智能体"]),run:id}),
  z.strictObject({op:z.literal("demandSegments"),canvas:id,revision:rev}),
  z.strictObject({ op: z.literal("demandPatterns") }),
  z.strictObject({
    op: z.literal("demandTrial"),
    canvas: id,
    revision: rev,
    trial: id.optional(),
    serial: rev,
    move: debugMove,
  }),
  z.strictObject({op:z.literal("demandRemoval"),canvas:id,revision:rev}),
  z.strictObject({op:z.literal("demandRemove"),canvas:id,revision:rev,ticket:id,confirm:z.literal(true)}),
  z.strictObject({op:z.literal("demandMode"),enabled:z.boolean().optional()}),
  z.strictObject({op:z.literal("demandMetrics")}),
  z.strictObject({ op: z.literal("demandIndex") }),
  z.strictObject({op:z.literal("demandSuggestion"),canvas:id,id,serial:rev,state:z.enum(["待处理","暂缓","拒绝"])}),
  z.strictObject({op:z.literal("demandSync"),canvas:id,room:id,around:id.optional(),since:rev,known:z.record(z.string().max(40),z.string().max(128))}),
  z.strictObject({op:z.literal("demandHistory"),canvas:id,beforeRevision:rev}),
  z.strictObject({op:z.literal("demandSourceMatch"),canvas:id,revision:rev.positive(),annotation:id,projectId:id,folderId:id,open:z.string().max(128).optional()}),
  z.strictObject({op:z.literal("demandCapture"),canvas:id,revision:rev.positive(),annotation:id}),
  z.strictObject({op:z.literal("demandDocument"),canvas:id,revision:rev.positive().optional()}),
  z.strictObject({
    op: z.literal("demandSearch"),
    canvas: id,
    query: title,
    projectWide:z.boolean().optional(),
    offset: rev.optional(),
  }),
  z.strictObject({
    op: z.literal("demandRead"),
    release: z.int().positive().optional(),
    canvas: id,
    since: rev.optional(),
    windowed:z.boolean().optional(),
    withCursor:z.boolean().optional(),
    beforeRevision:rev.optional(),
    around: id.optional(),
    room: id.optional(),
  }),
  z.strictObject({
    op: z.literal("demandPosition"),
    canvas: id,
    revision: rev,
    serial: rev,
    position,
  }),
  z.strictObject({ op: z.literal("demandProgress"), canvas: id, room: id, requestId: id }),
  z.strictObject({ op: z.literal("demandStop"), canvas: id, room: id, requestId: id }),
  z.strictObject({ op: z.literal("demandPreview"), ...change }),
  z.strictObject({
    op: z.literal("demandDecide"),
    ...change,
    ticket: id,
    accept: z.boolean(),
  }),
] as const;
export type DemandRequest = z.infer<(typeof demandRequests)[number]>;
export type DemandChange = Extract<
  DemandRequest,
  { op: "demandPreview" | "demandDecide" }
>;
export type DemandTurn = {
  id: string;
  room: string;
  revision: number;
  time: number;
  source?: {
    thread: string;
    turn: string;
    hash: string;
    excerpt?: DemandExcerpt;
  };
  question: string;
  answer: string;
  gap?: string;
  archived?: boolean;
  model?: string;
  outline?: boolean;
  audit?: boolean;
  targets?: string[];
  // 只保存本轮实际装入的正式条款位置，回看时定位发送前的修订。
  references?: {node: string; revision: number; name: string}[];
  // 只保留引擎核实后的本轮结果。待确认的修改仍需重新预览和签发票据。
  canvas?:
    | { kind: "已调整" }
    | { kind: "待确认"; changes: DemandStep[]; suggestion?: boolean;
        reason?: string; questions?: { node: string; text: string }[] }
    | { kind: "任务"; node: string };
  usage?: { input: number; output: number; costMicros: number | null } | null;
};
// 消息正文仅存一次。决定和成果以会话、轮次与问答侧定位原文。
const demandMark = z.strictObject({
  id,
  annotation: id.optional(),
  ...anchor,
  part: side,
  revision: z.int().positive(),
  time: rev,
  by: z.literal("本人"),
  question: id.optional(),
  reason: optional.optional(),
  name: title.optional(),
  recipients: z.array(id),
  from: id.optional(),
});
export type DemandMark = z.infer<typeof demandMark>;
const demandRoom = z.strictObject({
  id,
  node: id,
  turns: z.array(id),
  path: z
    .strictObject({
      revision: rev,
      previous: rev,
      from: id,
      anchor: id,
      active: z.array(id),
    })
    .optional(),
  fork: z
    .strictObject({
      name: title,
      ...anchor,
      before: z.boolean(),
      base: rev,
      at: z.int().positive(),
      goal: z.string(),
      scope: z.string(),
      check: z.string(),
      marks: z.array(id),
      basis: z.string().min(1),
    })
    .optional(),
});
export type DemandRoom = z.infer<typeof demandRoom>;
export const demandBoard = z.strictObject({
  // 仅记录本画布可往返的修订编号，不重复存放历史正文。
  history: z.strictObject({ past: z.array(rev.positive()).max(100), future: z.array(rev.positive()).max(100) }).optional(),
  work: demandWork.optional(),
  id,
  original: text,
  project: libraryScope.shape.project,
  plan: z.strictObject({ id, version: rev }).optional(),
  requirements: z.array(criterion).optional(),
  annotations: z.array(annotation).optional(),
  changes: z
    .array(
      z.strictObject({
        revision: z.int().positive(),
        op: z.enum(demandStep.options.map((x) => x.shape.op.value)),
        from: ids,
        to: ids,
        why,
        source: z.strictObject({...anchor, part: side.optional()}).optional(),
      }),
    )
    .optional(),
  scopeChanges: z
    .array(
      z.strictObject({
        id: key,
        revision: z.int().positive(),
        title,
        required: z.boolean(),
        nodes: z.array(id),
        reason: text,
      }),
    )
    .optional(),
  revision: z.int().positive(),
  main: rev,
  nodes: z.array(demandNode).min(1),
  rooms: z.array(demandRoom).min(1),
  marks: z.array(demandMark),
});
export type DemandBoard = z.infer<typeof demandBoard>;
/** 只读文稿投影。历史页不下发可执行绑定、模型上下文和其他节点的完整问答。 */
export type DemandDocument = {
  id: string;
  revision: number;
  original: string;
  phase: string;
  event?: DemandEvent;
  quote?: {question: string; answer: string};
  edits: {node: string; label: string; before?: string; after?: string}[];
  nodes: Pick<DemandNode,"id"|"parent"|"revision"|"name"|"goal"|"scope"|"delivery"|"check"|"required"|"deps">[];
  decisions: (DemandCitation & {
    id: string; node: string; revision: number; reason?: string; text: string; annotation?: string;
    state: "有效" | "已替代" | "来源失效";
  })[];
  annotations: DemandAnnotation[];
  // 仅在读取文稿时与当前收件箱核对，已确认的摘录不随原临时预览消失。
  availableMessages?:string[];
  sources: (DemandCitation & {node: string; revision: number; label: string})[];
  coverage: DemandCoverage;
  states: WorkView["states"];
};
export const demandEvent = z.strictObject({
  // 由上级讨论创建的子项也能回查自己的创建与改动，兼容未保留此字段的旧事件。
  nodes: z.array(id).optional(),
  decision:z.enum(["已采纳","已撤销"]).optional(),
  operation:z.string().optional(),
  revision: z.int().positive(),
  kind: z.enum(action.options.map((x) => x.shape.kind.value)),
  room: id,
  turn: id.optional(),
  time: rev,
  requestId: id,
});
export type DemandEvent = z.infer<typeof demandEvent>;
/** 精确定位原始问答侧。继承的消息不能冒充旁支中新增的一轮。 */
export function demandOrdinal(room:{id:string;turns:string[]},n:number,read:(id:string)=>Pick<DemandTurn,"id"|"room"|"question"|"answer"|"archived"|"source">,side?:"提问"|"回复"){
  const id=room.turns[n-1];
  if(!id)return;
  const x=read(id);
  if(x.room!==room.id||x.id!==id||!x.question||x.archived)return;
  const part=side??(x.source?.excerpt?.side==="回复"?"回复":"提问");
  const content=part==="回复"?x.answer:x.question;
  if(content)return {room:room.id,turn:id,part,excerpt:content.slice(0,100)};
}
export type DemandHit = {
  annotation?:string;
  canvas?:string;
  version?:number;
  requirement?: string;
  room: string;
  turn?: string;
  part: "提问" | "回复";
  revision: number;
  time: number;
  label: string;
  excerpt: string;
};
export type DemandCoverage = {
  rows: {
    id: string;
    title: string;
    required: boolean;
    state: "未覆盖" | "待验收" | "通过" | "选做";
    tasks: {
      id: string;
      revision: number;
      name: string;
      check: string;
      required: boolean;
      review: string;
      output?: number;
      drafts: string[];
      evidence: string[];
    }[];
  }[];
  extra: string[];
  completed: number;
  total: number;
  gaps: string[];
  releasable: boolean;
};
export type SuggestionFeedback=("采纳"|"拒绝"|"待处理")[];
export type DemandMetric={
 feedback?:SuggestionFeedback;
 id:string,kind:string,group:"正式"|"试跑"|"复用"|"探索"|"讨论"|"调整"|"委派",status:string,canvas?:string,node?:string,turn?:string,revision?:number,
 role?:string,skills?:string[],model?:string,decision?:"采纳"|"退回",passed?:boolean,takeover?:boolean,ms?:number,wait?:number,actions?:number,cost?:number,unknown?:number,proofs?:number
};
export type DemandSuggestion={state?:"待处理"|"暂缓"|"拒绝"|"已采纳"|"已替代"|"过期",serial?:number,applied?:number,id:string,rule:string,revision:string,canvas:string,pattern:string,version:number,time:number,name:string,kind:string,stamp:string};
export type DemandView = DemandBoard & {
  cursor?:Record<string,string>;
  origins?:{node:string;turn:string;ordinal:number;revision:number;part:"提问"|"回复"}[];
  suggestions?:DemandSuggestion[];
  deliveries?:import("../agent/delegation").ChildDelivery[];
  progress: WorkView;
  coverage: DemandCoverage;
  events: DemandEvent[];
  position: DemandPosition;
  serial: number;
  messages: DemandTurn[];
  issues: string[];
  pending: string[];
  lastSeen: number;
};
export type DemandPreview = {
  excerpts?:{label:string;text:string}[];
  // 仅供当前窗口判断是否需要再次展示材料，不代替本轮一次性票据。
  scopeKey?: string;
  ticket: string;
  previewOnly?: string;
  summary: string[];
  issues: string[];
  input?: {
    // 引擎按实际装入的附件、知识和交接项列出额外资料。空列表表示仅使用画布上下文。
    materials: string[];
    rows?:import("../chat/materials").MaterialRow[];
    recipient: string;
    instructions: string;
    text: string;
    omitted: string[];
    optional: string[];
    used: number;
  };
};
export type DemandReceipt = {
  nextScopeKey?: string;
  card?:{id:string;kind:string;base:number;feedback?:SuggestionFeedback};
  canvas: string;
  revision: number;
  room: string;
  turn?: string;
  status: "已采纳" | "已拒绝" | "已撤销" | "发送中" | "未完成";
};
export type DemandSegment={
 plan:z.infer<typeof flowPlan>;
 // 外部交接留在原画布，正式运行逐项复核、逐项开始。
 links:{from:string;to:string;version?:number;fields:string[];passed:boolean}[];
};
export type DemandTrace={card?:(NonNullable<DemandReceipt["card"]>&{status:DemandReceipt["status"]});canvas:string;node:string;revision:number;attempt:string;generation:number;name:string;room?:string;turn?:string;part?:"提问"|"回复";gap?:string};
export type DemandReplies = {
  demandCapture:{png:string};
  demandSourceMatch:{file:string;line:number;version:string;text?:string}|null;
  demandDocument: DemandDocument;
  demandSuggestion: DemandSuggestion;
  demandHistory:{revision:number;events:DemandEvent[]};
  demandSync:DemandDelta;
  demandTrace:DemandTrace|null;
  demandSegments:DemandSegment[];
  demandPatterns: FormalPattern[];
  demandTrial: TrialView;
  demandRemoval:{ticket:string;summary:string[];holds:string[]};
  demandRemove:{removed:boolean};
  demandMode:boolean;
  demandMetrics:DemandMetric[];
  demandIndex: {
    /** 首页只返回有限的结构位置，不包含讨论正文、成果和授权。 */
    sketch: {parent:number;deps:number[]}[];
    count:number;
    updated:number;
    phase:string;
    id: string;
    goal: string;
    revision: number;
    project?: string;
  }[];
  demandSearch: { hits: DemandHit[]; total: number };
  demandRead: DemandView;
  demandPosition: number;
  demandProgress: string | null;
  demandStop: boolean;
  demandPreview: DemandPreview;
  demandDecide: DemandReceipt;
};

/** 只解析本人显式送入的单句。引用、复合指令和未登记操作均不变更业务。 */
export function demandIntent(raw: string) {
  const s = raw.trim();
  if (!s || /[\n“”「」"`《》;；]|^>/.test(s))
    return { hint: "只接受本人单条操作，请先明确目标" };
  const single=s.replace(/[。？?]$/,"");
  if(single==="帮我看看还有什么没做") return {kind:"待办"} as const;
  if(single==="把第二项再拆开，接口先做") return {kind:"拆第二项"} as const;
  if(single==="先不按这个做了") return {kind:"改方向"} as const;
  if(single==="这一点定下来") return {kind:"决定"} as const;
  if(single==="这一版可以交付，帮我验一下") return {kind:"核验"} as const;
  if(single==="接下来做什么") return {kind:"下一步"} as const;
  const resume=single.match(/^从(.{1,60})那轮继续$/);
  if(resume)return {kind:"定位",value:resume[1]} as const;
  for (const [text, op] of [
    ["开始当前任务", "开始"],
    ["重试当前任务", "重试"],
    ["暂停当前任务", "暂停任务"],
    ["恢复当前任务", "恢复任务"],
    ["取消当前任务", "取消任务"],
  ] as const) {
    if (s === text || s === text + "。")
      return { kind: "任务操作", op } as const;
  }
  const create = s.match(
    /^(?:把刚才这部分建成需求|建成需求|新建需求|创建需求|建立需求)[，：: ]+(.+?)[。]?$/,
  );
  if (create) return { kind: "新建", value: create[1] } as const;
  if (/^(调整计划|查看拆解建议|拆解建议)$/.test(s))
    return { kind: "改计划" } as const;
  if (/^(最初提的都解决了吗|查看覆盖表|原始要求覆盖)[？?]?$/.test(s))
    return { kind: "覆盖" } as const;
  if (/^(目前|现在)?卡在哪里[？?]?$/.test(s)) return { kind: "进度" } as const;
  if (/^从这里恢复主线$|^恢复主线$/.test(s))
    return { kind: "恢复主线" } as const;
  if (/在哪[儿里]|哪一轮/.test(s)) return { kind: "定位", value: s } as const;
  const find = s.match(/^(?:定位|找到|查找|回到)\s*(.+)$/);
  if (find) return { kind: "定位", value: find[1] } as const;
  if (/^(?:把这条)?记为决定$|^记录决定$/.test(s))
    return { kind: "决定" } as const;
  const fork = s.match(/^从这里探索[：: ]*(.*)$/);
  if (fork) return { kind: "探索", value: fork[1] } as const;
  return {
    hint: /通过|签收|验证|执行|开始/.test(s)
      ? "请在任务推进中明确选择目标、版本和证据，文字不能代替确认"
      : "请明确选择任务或消息，再使用操作按钮",
  };
}
/** 咨询和人工核验共享同一投影。只从当前已通过的成果取明确选择的字段。 */
export function projectedFields(board:DemandBoard,node:DemandNode,states:WorkView["states"]){
  return node.inputs.flatMap(input=>{
    const state=states.find(s=>s.id===input.from);
    if(!state?.passed||!state.output)return [];
    const output=board.work?.outputs.find(x=>x.node===input.from&&x.version===state.output&&x.adopted);
    const value=output?.fields.find(x=>x.key===input.field)?.value;
    if(!output||value===undefined)return [];
    return [{from:input.from,field:input.field,type:input.type,version:output.version,value,origin:output.origin}];
  });
}
type Work = NonNullable<DemandBoard["work"]>;
type WorkCollections = "attempts"|"outputs"|"checks"|"teams";
export type DemandDelta = {
  known: Record<string,string>;
  append?: {drop:number;message:DemandTurn};
  changes: Partial<DemandView>&Pick<DemandView,"events"|"revision"|"position"|"serial">;
  // 数字表示基准数组下标。顺序以新数组为准，删除的元素不会残留。
  nodes?: (number|DemandNode)[];
  rooms?: (number|DemandRoom|{base:number;turn:string})[];
  work?: Omit<Work,WorkCollections>&{
    [K in WorkCollections]?: (number|NonNullable<Work[K]>[number])[];
  };
  clearWork?:boolean;
};
/** 只对发起请求时的原始对象还原增量，不允许向另一窗口或更新修订套用。 */
export function mergeDemandDelta(base:DemandView, delta:DemandDelta):DemandView {
  /** 引用下标必须存在，避免缺失节点被悄悄丢弃。 */
  function expand<T extends object>(rows:(number|T)[],old:T[]){
    return rows.map(x=>{
      if(typeof x!=="number")return x;
      if(!old[x])throw new Error("增量基准已失效，请重新加载");
      return old[x];
    });
  }
  const next={...base,...delta.changes,cursor:delta.known};
  if(delta.nodes)next.nodes=expand(delta.nodes,base.nodes);
  if(delta.rooms)next.rooms=expand(delta.rooms.map(x=>{
    if(typeof x==="number" || !("base" in x))return x;
    const room=base.rooms[x.base];
    return {...room,turns:[...room.turns,x.turn]};
  }),base.rooms);
  if(delta.clearWork)delete next.work;
  if(delta.work && base.work){
    const {attempts,outputs,checks,teams,...rest}=delta.work;
    next.work={...rest,
      attempts:expand(attempts!,base.work.attempts),
      outputs:expand(outputs!,base.work.outputs),
      checks:expand(checks!,base.work.checks),
      ...(teams?{teams:expand(teams,base.work.teams??[])}:{})};
  }
  if(delta.append)next.messages=[...base.messages.slice(delta.append.drop),delta.append.message];
  return next;
}
