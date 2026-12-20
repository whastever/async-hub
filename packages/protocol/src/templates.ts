import { z } from "zod";
import { recipe, recipeRef, type Recipe } from "./blocks";
import type { FlowPlan, Conclusion, FlowRun } from "./flow";
export * from "./blocks";
export * from "./composition";
export * from "./routing";
const id = z.string().uuid();
export const templatesRequests = [
  z.strictObject({ op: z.literal("recipeIndex") }),
  z.strictObject({ op: z.literal("recipeSave"), data: recipe }),
  z.strictObject({
    op: z.literal("recipeExtract"),
    run: id,
    subject: z.string().max(100),
    nodes: z.array(z.string().max(100)).min(1).max(20),
  }),
  z.strictObject({ op: z.literal("recipePlan"), ref: recipeRef }),
  z.strictObject({
    op: z.literal("flowReplay"),
    id,
    time: z.number().int().nonnegative().optional(),
    compare: id.optional(),
  }),
  z.strictObject({ op: z.literal("flowCopy"), id }),
] as const;
export type TemplatesRequest = z.infer<(typeof templatesRequests)[number]>;
export type ReplayView = {
  run: string;
  name: string;
  original: Conclusion["grade"];
  result: Conclusion;
  unavailable: string[];
  changes: string[];
  replayedAt: number;
  compare?: Pick<FlowRun, "id" | "started"> & {
    version: number;
    grade: Conclusion["grade"];
  };
};
export type TemplatesReplies = {
  recipeIndex: Recipe[];
  recipeSave: Recipe;
  recipeExtract: Recipe;
  recipePlan: FlowPlan;
  flowReplay: ReplayView;
  flowCopy: FlowPlan;
};
