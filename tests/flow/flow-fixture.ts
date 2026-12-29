import type { TestContext } from "node:test";
import { setImmediate as next } from "node:timers/promises";
import { Engine, type Host } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";
import {
  newSubject,
  stepOf,
  releasePlan,
  type FlowPlan,
  type FlowRequest,
  type TemplatesRequest,
  type FlowRun,
  type Replies,
  type Proof,
  type Preview,
} from "../../packages/protocol/src";
/** 所有执行记录写入本次内存库，主进程通信只用本机替身。 */
export function flowFixture(t: TestContext) {
  const db = new Store(":memory:");
  let now = Date.now();
  const host: Host = {
    unlock: async () => "temporary",
    seal: async () => "temporary",
    open: () => {},
    notify: () => {},
    refresh: () => {},
  };
  const engine = new Engine(db, host, () => now);
  t.after(() => engine.close());
  const call = <M extends FlowRequest | TemplatesRequest>(m: M) =>
    engine.handle(m) as Promise<
      M["op"] extends keyof Replies ? Replies[M["op"]] : void
    >;
  const read = (id: string) => call({ op: "flowRead", id });
  /** 等待实际异步分支汇合，不依赖固定网络时长。 */
  async function wait(id: string, accept: (r: FlowRun) => boolean) {
    for (let i = 0; i < 100; i++) {
      const row = await read(id);
      if (accept(row)) return row;
      await next();
    }
    throw Error(
      "未达到预期状态 " +
        JSON.stringify(
          (await read(id)).steps.map((x) => [x.id, x.state, x.error]),
        ),
    );
  }
  /** 保存独立版本并生成一次性权限预览。 */
  async function preview(plan: FlowPlan, prior?: string, branch?: string) {
    const saved = await call({ op: "flowSave", plan });
    return call({
      op: "flowPreview",
      id: saved.id,
      version: saved.version,
      prior,
      branch,
    });
  }
  const start = (preview: Preview, skip: string[] = []) =>
    call({
      op: "flowStart",
      token: preview.token,
      grants: preview.permissions
        .filter((x) => !skip.includes(x.node) && !x.error)
        .map((x) => ({ id: x.node, logs: false })),
    });
  const post = async (id: string, node: string, proof: Proof) =>
    call({
      op: "flowProof",
      epoch: stepOf(await read(id), node).epoch,
      id,
      node,
      proof,
    });
  const retry = async (id: string, node: string) =>
    call({
      op: "flowStep",
      epoch: stepOf(await read(id), node).epoch,
      id,
      node,
      action: "重跑",
      reason: "补齐本版本的证据",
    });
  return {
    call,
    db,
    read,
    preview,
    start,
    retry,
    post,
    wait,
    host,
    engine,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
/** 明确指定每个测试目标的版本、分支及构建对象。 */
export function examplePlan(names = ["web", "pim", "h5"]) {
  return {
    ...releasePlan(
      names.map((name) => ({
        ...newSubject(name, name),
        job: name + "/test",
        sha: name + "-v1",
        branch: "main",
      })),
    ),
    story: "5635",
    product: "1",
  };
}
/** 仅按当前计划填充结构化证据，可只让一个构建使用旧提交。 */
export async function supply(
  run: FlowRun,
  post: ReturnType<typeof flowFixture>["post"],
  old = "",
) {
  let latest = run;
  for (const n of run.plan.nodes) {
    if (latest.steps.find((s) => s.id === n.id)?.state !== "待举证") continue;
    const subject = run.plan.subjects.find((s) => s.id === n.subject);
    const input: Proof = {
      citation: "测试证据 " + n.id,
      facts: "已核对",
      version: subject?.sha,
    };
    if (n.kind === "审核")
      Object.assign(input, {
        approved: true,
        open: 0,
        branch: subject!.branch,
      });
    if (n.kind === "构建")
      Object.assign(input, {
        job: subject!.job,
        number: "8",
        environment: subject!.environment,
        status: "成功",
        version: old === n.id ? "earlier" : subject!.mergeSha || subject!.sha,
      });
    if (n.kind === "缺陷")
      Object.assign(input, {
        product: run.plan.product,
        story: run.plan.story,
        complete: true,
        unknown: false,
        blockers: [],
      });
    if (n.kind === "补充验证") input.manual = "通过";
    latest = await post(run.id, n.id, input);
  }
  return latest;
}
