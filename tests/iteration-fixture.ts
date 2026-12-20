import { randomUUID } from "node:crypto";
import {
  chooseMR,
  shareBuild,
  type FlowPlan,
  candidates,
  defaults,
  releasePlan,
  syncMRs,
  type Entry,
  type Workspace,
  type Task,
} from "../packages/protocol/src";
import type { Store } from "../apps/engine/src/store";

/** 合成不联网的本机清单。任务关闭，服务位于保留的测试域名，不能访问真实账号。 */
export function seedMRs(db: Store, extra = false) {
  const auth = {
    id: randomUUID(),
    name: "示例 GitLab",
    host: "https://git.example.test",
    s: 0 as const,
    uid: "17",
    user: "demo",
    tested: 1,
    cipher: "fixture",
  };
  db.putAuth(auth);
  const conn = { ...auth, id: randomUUID(), authId: auth.id };
  db.putConn(conn);
  const task: Task = {
    ...defaults,
    s: 0,
    id: randomUUID(),
    name: "退款需求",
    conn: conn.id,
    on: false,
    notify: false,
    arch: false,
    version: 1,
    range: 1,
    last: 1,
    due: null,
  };
  db.putTask(task);
  const rows: Entry[] = [21, 22, ...(extra ? [23] : [])].map((i) => ({
    key: (i === 23 ? "2" : "1") + ":" + i,
    repo: i === 23 ? "demo/h5" : "demo/web",
    s: 0,
    code: "!" + i,
    title: "退款字段验证",
    who: "demo",
    reviewRequested: true,
    status: "opened",
    sha: "sha-" + i,
    to: "main",
    updated: "now",
    url: auth.host + "/demo/project/-/merge_requests/" + i,
  }));
  db.replace(task.id, rows);
  const space: Workspace = {
    id: randomUUID(),
    name: "双端退款",
    number: "5635",
    product: "1",
    status: "开发中",
    owner: "demo",
    due: "",
    members: db.checklist().map((x) => x.identity),
    links: [],
    roots: [],
    threads: [],
    presets: [],
    runs: [],
    taskIds: [],
  };
  db.putRecord("workspace", space.id, { ...space, updated: 1 });
  const base = {
    ...releasePlan([]),
    space: space.id,
    product: space.product,
    story: space.number,
  };
  const plan = syncMRs(base, candidates(space, db.checklist()), true);
  return { space, plan, rows, task, auth };
}

/** 同一 Web 合并提交覆盖两条独立审核，H5 使用自己的构建。 */
export function mergedRefund(input: FlowPlan) {
  let p = input;
  for (const x of input.mrs!)
    p = chooseMR(p, x.identity, x.code === "!22" ? "合并覆盖" : "本次目标");
  p.subjects = p.subjects.map((s) => ({ ...s, job: s.name + "/refund" }));
  const owner = p.subjects.find((s) => s.mrLabel === "!21")!,
    second = p.mrs!.find((m) => m.code === "!22")!;
  owner.mergeSha = "merged-web";
  owner.mergeProof = "合并记录 56 · !21";
  second.reason = "合并记录 56 · !22";
  return shareBuild(p, second.subject!, owner.id);
}
