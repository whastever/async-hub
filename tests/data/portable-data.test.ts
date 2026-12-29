import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { categories } from "../../packages/protocol/src";
import { capturePortable } from "../../apps/engine/src/data/portable-history";
import { validatePortable } from "../../apps/engine/src/data/portable-data";
import { flowFixture, examplePlan, supply } from "../flow/flow-fixture";
import { migrationFixture } from "./portable-fixture";
test("1.0 换机清单按类别隔离，清除凭据、授权、绝对路径、身份、参数与执行态", async (t) => {
  const f = flowFixture(t),
    { db } = f;
  const { plan, ci, rule, zen } = migrationFixture(db);
  await f.call({ op: "flowSave", plan });
  const basic = capturePortable(db, categories.slice(0, 8), "1.0.0", 10);
  const full = capturePortable(db, [...categories], "1.0.0", 11);
  const serialized = JSON.stringify(full);
  assert.doesNotMatch(
    serialized,
    /私有跟进标识|对话原文|示例秘密|临时授权|参数不会导出|fixture|model.example|\/example\/|供应商别名|authId|spaceAuth|providerId|botId|cipher/,
  );
  for (const marker of [ci.id, rule.relay.bot, zen.id])
    assert.ok(!serialized.includes(marker));
  assert.doesNotMatch(
    JSON.stringify(basic),
    /独立消息|仅附件|计划材料|草稿材料|演练跟进|独立答案/,
  );
  assert.equal(full.data.plans?.[0].data.inputs, "计划材料");
  assert.equal(full.data.work![0].roots.length, 2);
  assert.equal(full.data.people?.length, 2);
  assert(!full.data.monitor!.tasks.some((x) => x.data.on));
  assert(!full.data.automation!.some((x) => x.data.logs || x.data.relay));
  assert.deepEqual(
    full.data.automation!.find((x) => x.data.id === rule.id)?.job,
    ["web", "refund"],
  );
  assert.equal(full.data.build![0].presets[0].name, "发起测试");
  const chat = JSON.stringify(capturePortable(db, ["chat"], "1.0.0", 11));
  assert.match(chat, /独立消息/);
  assert.doesNotMatch(chat, /仅附件|说明.txt/);
  const files = JSON.stringify(capturePortable(db, ["files"], "1.0.0", 11));
  assert.match(files, /仅附件/);
  assert.doesNotMatch(files, /独立消息|独立答案|对照演练/);
  for (const v of [
    { ...full, database: 4 },
    { ...full, format: 2 },
    { ...full, app: "2.0.0" },
    { ...full, selected: ["chat"] },
    { ...full, data: { ...full.data, cipher: "no" } },
  ])
    assert.throws(() => validatePortable(v), /不兼容/);
  full.data.monitor!.tasks[0].data.on = true;
  assert.throws(() => validatePortable(full), /不兼容/);
});
test("1.0 历史与证据独立，完整读取窗口外构建且不复制运行授权", async (t) => {
  const f = flowFixture(t),
    { db } = f;
  const r = await supply(
    await f.start(await f.preview(examplePlan(["web"]))),
    f.post,
  );
  assert.ok(r.report);
  for (let i = 0; i < 112; i++)
    db.putBuild({
      id: randomUUID(),
      authId: randomUUID(),
      user: "私有账号",
      job: ["test" + i],
      time: i,
      status: i ? "成功" : "提交未确认",
      warning: "私人警告",
    });
  const { history } = capturePortable(db, ["history"], "1.0.0", 11).data;
  assert.equal(history!.filter((x) => x.key.startsWith("ci/")).length, 112);
  assert.ok(history!.some((x) => x.body.includes("提交未确认")));
  assert.ok(history!.some((x) => x.title.includes("报告 · ")));
  const { evidence } = capturePortable(db, ["evidence"], "1.0.0", 11).data;
  assert.ok(evidence!.some((x) => x.title.includes("B.web")));
  assert.doesNotMatch(
    JSON.stringify({ history, evidence }),
    /私有账号|私人警告|"grant"|"token"|"epoch"/,
  );
});
