import { randomUUID } from "node:crypto";
import protocol from "../packages/protocol/src/index.ts";
const { defaults } = protocol;
/** 四项监控每天各 45 次、两条未读动态与一个当前 MR，沿用 0.2 的历史采样规模。 */
export function seedHistory(db, days) {
  const now = Date.now() - 1000;
  const info = {
    authId: randomUUID(),
    id: randomUUID(),
    user: "example",
    uid: "8",
    name: "测试账号",
    s: 0,
    active: true,
    host: "https://example.test",
    tested: 1,
  };
  const taskIds = Array.from({ length: 4 }, () => randomUUID());

  db.setPrefs({ ...db.settings(), alerts: false, mode: 1 });
  db.putAuth({ ...info, id: info.authId, cipher: "test-placeholder" });
  db.putConn(info);
  const tasks = taskIds.map((id, i) => ({
    ...defaults,
    id,
    conn: info.id,
    name: "演示检查" + i,
    version: 1,
    range: 1,
    arch: false,
    due: null,
    on: false,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    last: now,
  }));
  for (const t of tasks) db.putTask(t);
  db.replace(tasks[0].id, [
    {
      s: 0,
      key: "1:42",
      code: "!42",
      title: "供价反馈",
      who: "示例作者",
      url: info.host + "/demo/app/-/merge_requests/42",
      repo: "demo/app",
      updated: "",
      status: "开放",
      reviewRequested: true,
      from: "feature/5635",
      to: "main",
      sha: "a1",
      discovered: now,
    },
  ]);
  db.tx(() => {
    for (let i = 0; i < days * 45 * 4; i++) {
      const t = tasks[i % 4],
        slot = Math.floor(i / 4),
        id = randomUUID(),
        time = now - (Math.floor(slot / 45) * 86400000 + (slot % 45) * 600000);
      db.putRun({
        id,
        task: t.id,
        s: i % 2,
        name: t.name,
        version: 1,
        range: 1,
        scope: i % 2 ? "指派给我" : "指定我审核",
        way: "定时",
        time,
        plan: time,
        started: time + 15,
        end: time + 490,
        result: "成功",
        count: 8,
        n: i < 2 ? 1 : 0,
        pages: 2,
        tries: 0,
        note: "已读取全部分页，移出范围 0 条",
      });
      if (i < 2)
        db.add({
          id: randomUUID(),
          run: id,
          time,
          task: t.id,
          key: i ? "873" : "1:71",
          s: i % 2,
          who: "示例账号",
          repo: "演示项目",
          code: i ? "#873" : "!71",
          title: i ? "禅道跟进项" : "GitLab 跟进项",
          url: "https://example.test",
          status: i ? "激活" : "开放",
          updated: "",
          type: i ? "重新激活" : "新增审核",
          read: false,
        });
    }
  });

  return days * 180;
}
