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
} from "../../packages/protocol/src";
import type { Store } from "../../apps/engine/src/store";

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

/** 固定双端验收样例。三个服务只用本地模拟地址和已停用的监控任务。 */
export function seedDelivery(db: Store) {
  const seeded = seedMRs(db, true);
  const zen = {
    ...seeded.auth,
    s: 1 as const,
    id: randomUUID(),
    name: "示例禅道",
    host: "https://bug.example.test",
  };
  db.putAuth(zen);
  const conn = { ...zen, id: randomUUID(), authId: zen.id };
  db.putConn(conn);
  const bug = {
    ...seeded.task,
    s: 1 as const,
    id: randomUUID(),
    conn: conn.id,
    name: "退款缺陷",
  };
  db.putTask(bug);
  db.replace(bug.id, [
    {
      s: 1,
      key: "43",
      code: "#43",
      title: "材料重提后需复验",
      who: "demo",
      repo: "售后服务",
      updated: "now",
      status: "已解决",
      priority: "P2",
      assigned: true,
      story: "5635",
      productId: "1",
      url: zen.host + "/bug-view-43.html",
    },
  ]);
  const ci = {
    ...seeded.auth,
    s: 3 as const,
    id: randomUUID(),
    name: "示例 Jenkins",
    host: "https://ci.example.test",
  };
  db.putAuth(ci);
  const roots: string[] = [],
    runs: string[] = [];
  for (const name of ["web", "h5"]) {
    const id = randomUUID(),
      build = randomUUID();
    roots.push(id);
    runs.push(build);
    db.putRecord("repo", id, {
      id,
      name,
      path: "/example/" + name,
      branch: "main",
      sha: name === "web" ? "merged-web" : "sha-23",
      upstream: "origin/main",
      time: 1,
      files: [],
      submodules: [],
    });
    db.putBuild({
      id: build,
      authId: ci.id,
      user: ci.user,
      job: ["demo", name, "refund"],
      environment: "TEST",
      status: "成功",
      number: 8,
      time: 1,
    });
  }
  const space = {
    ...seeded.space,
    authId: zen.id,
    roots,
    runs,
    members: db.checklist().map((x) => x.identity),
  };
  db.putRecord("workspace", space.id, { ...space, updated: 1 });
  const plan = {
    ...mergedRefund(seeded.plan),
    spaceAuth: zen.id,
    name: "双端退款提测",
  };
  return { ...seeded, space, plan, zen, ci, bug };
}
