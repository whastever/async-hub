import {team,teamMoves} from "../agent/delegation";
export * from "../agent/delegation";
import { z } from "zod";
import { transfer } from "../flow/blocks";

const id = z.uuid(),
  version = z.int().positive(),
  text = z.string().trim().min(1).max(4000),
  title = text.max(180);
const source = z.strictObject({ id, version });
const proof = z.strictObject({ turn: id, part: z.enum(["提问", "回复"]) });
const field = z.strictObject({ key: transfer.shape.field, value: text });
const options = z.strictObject({
  sign: z.boolean(),
  automatic: z.boolean(),
  budget: version.optional(),
  verifier: id.optional(),
});
export const workAction = z.strictObject({
  kind: z.literal("推进任务"),
  node: id,
  move: z.discriminatedUnion("op", [
    ...teamMoves,
    z.strictObject({ op: z.literal("重新验证"), target: source, version }),
    options.extend({ op: z.literal("验收设置") }),
    z.strictObject({ op: z.enum(["开始", "重试"]), target: source.optional() }),
    z.strictObject({
      op: z.enum([
        "暂停任务",
        "恢复任务",
        "取消任务",
        "接管",
        "暂缓",
        "改选",
        "派发",
        "签收",
        "确认范围",
      ]),
    }),
    z.strictObject({ op: z.literal("核对回执"), attempt: id }),
    z.strictObject({
      op: z.literal("保存成果"),
      name: title,
      body: text,
      fields: z.array(field).max(32),
      origin: id.optional(),
    }),
    z.strictObject({ op: z.literal("转交成果"), from: id, version }),
    z.strictObject({ op: z.literal("采纳版本"), version }),
    z.strictObject({
      op: z.literal("验收"),
      version,
      result: z.enum(["通过", "不通过", "缺证"]),
      reason: text,
      proof: proof.optional(),
      until: version.optional(),
    }),
    z.strictObject({ op: z.literal("替代决定"), previous: id, next: id }),
    z.strictObject({
      op: z.literal("需求状态"),
      action: z.enum([
        "暂停",
        "恢复",
        "取消",
        "归档",
        "准备交付",
        "交付",
        "重新打开",
        "推进",
      ]),
    }),
    z.strictObject({ op: z.literal("关联新需求"), goal: text }),
  ]),
});
export type WorkMove = z.infer<typeof workAction>["move"];
const phase = z.enum([
  "草稿",
  "推进中",
  "待交付",
  "已交付",
  "暂停",
  "归档",
  "已取消",
]);
const input = z.strictObject({ node: id, field: z.string(), hash: z.string() });
const attempt = z.strictObject({
  id,
  node: id,
  revision: version,
  snapshot: version,
  generation: version,
  ancestors: z.array(id),
  mode: z.enum(["人工", "固定工作流", "智能体"]),
  target: source.optional(),
  resource: z.string().optional(),
  resources: z.array(z.string()).optional(),
  seal: z.string().optional(),
  state: z.enum([
    "排队",
    "运行",
    "暂停",
    "等待输入",
    "结束",
    "取消",
    "失败",
    "待核实",
  ]),
  sent: z.boolean(),
  settled: z.boolean(),
  invalid: z.string().optional(),
  inputs: z.array(input).optional(),
  run: id.optional(),
  receipt: z.string().optional(),
  // 复验只引用已采纳的原件，不复制正文或改写原尝试归属。
  recheck: z.strictObject({ version, digest: z.string(), confirmed: version.optional() }).optional(),
  // 仅由引擎在首次采纳或复验回执核实后记录，旧库缺失时要求补验。
  verifiedObject: z.string().optional(),
  until: version.optional(),
  calls: z.int().nonnegative().optional(),
});
const output = z.strictObject({
  handoff: source.optional(),
  node: id,
  attempt: id,
  version,
  name: title,
  body: text,
  fields: z.array(field),
  origin: id.optional(),
  adopted: version.optional(),
  by: z.literal("本人"),
});
const check = z.strictObject({
  node: id,
  version,
  revision: version,
  by: z.literal("本人"),
  result: z.enum(["通过", "不通过", "缺证"]),
  reason: text,
  proof: proof.optional(),
  until: version.optional(),
  signed: version.optional(),
});
export const demandWork = z.strictObject({
  teams:z.array(team).optional(),
  phase,
  version,
  resume: phase.optional(),
  confirmed: z.boolean(),
  linked: id.optional(),
  settings: z.array(options.extend({ node: id })),
  attempts: z.array(attempt),
  outputs: z.array(output),
  checks: z.array(check),
  deferred: z.array(id),
  selected: id.optional(),
  replaced: z.array(
    z.strictObject({ previous: id, next: id, revision: version }),
  ),
  releases: z.array(
    z.strictObject({ version, revision: version, time: version }),
  ),
});
export type DemandWork = z.infer<typeof demandWork>;
export type WorkAttempt = DemandWork["attempts"][number];
export type WorkOutput = DemandWork["outputs"][number];
/** 以采纳顺序选择本代成果。复验成功后才允许引用原版本。 */
export function adoptedOutput(w: DemandWork, a: WorkAttempt) {
  return w.outputs.filter(x => x.node === a.node && x.adopted &&
    (x.attempt === a.id || (a.recheck?.confirmed && x.version === a.recheck.version)))
    .sort((x, y) => y.adopted! - x.adopted!)[0];
}
export type WorkView = {
  /** 只在恢复位置按本代事实计算，非持久化许可。 */
  resume?: import("../flow/flow").ResumeRow[];
  states: {
    id: string;
    stage: string;
    ready: boolean;
    blocked: string[];
    passed: boolean;
    review: string;
    attempt?: string;
    output?: number;
  }[];
  recommendation?: { node: string; reason: string; revision: number };
  targets: { id: string; version: number; name: string; mode: string }[];
};

/** 后继交付沿用同一需求身份，显示独立小版本号。 */
export function deliveryLabel(version: number) {
  return version === 1 ? "V1" : "V1." + (version - 1);
}
