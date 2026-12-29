import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  request,
  symptom,
  type DiagnosticFacts,
} from "../../packages/protocol/src";
import { DiagnosticPreview } from "../../apps/desktop/src/main/app/diagnostic";
import { flowFixture } from "../flow/flow-fixture";
import { migrationFixture } from "./portable-fixture";

test("1.0 诊断分类仅提取数量，导出只接受未过期的预览票据", async (t) => {
  const { db, engine } = flowFixture(t),
    { task } = migrationFixture(db);
  const problems = [
    ["网络不可达，请检查内网", "网络或证书"],
    ["连接超时", "网络或证书"],
    ["接口响应格式不兼容，请核对版本与权限", "响应格式"],
    ["接口未返回有效 JSON", "响应格式"],
    ["认证失败，请更新令牌", "认证异常"],
    ["查询权限不足", "权限不足"],
    ["未绑定", "连接未绑定"],
    ["其他", "其他异常"],
  ];
  for (const [error, name] of problems) {
    assert.equal(symptom(error), name);
    db.putTask({
      ...task,
      id: randomUUID(),
      on: false,
      error: error + " token=原始异常内容",
    });
  }
  db.putBuild({ ...db.builds()[0], id: randomUUID(), status: "提交未确认" });
  const facts = (await engine.handle({
    op: "diagnosticFacts",
  })) as DiagnosticFacts;
  assert(facts.quick && facts.bytes > 0);
  assert.equal(facts.database, 3);
  assert.equal(facts.unconfirmed, 1);
  assert.equal(facts.failures["网络或证书"], 2);
  const d = new DiagnosticPreview();
  const { report, ticket } = d.create(
    facts,
    {
      version: "1.0.0",
      packaged: false,
      system: "OS",
      runtime: "demo",
      permission: "未知",
      encrypted: false,
      boot: false,
      services: 0,
    },
    20,
  );
  assert.equal(d.read(ticket, 30), report);
  assert.match(report, /响应格式　2/);
  assert.doesNotMatch(
    JSON.stringify({ report, facts }),
    /token|原始异常|退款|fixture|cipher|example\.test|\/example|仅附件|独立消息|示例秘密|参数不会导出/,
  );
  assert(
    !request.safeParse({
      op: "diagnosticExport",
      ticket,
      report: "页面夹带正文",
    }).success,
  );
  assert.throws(() => d.read(randomUUID(), 31), /失效/);
  assert.throws(() => d.read(ticket, 600020), /失效/);
  d.clear(ticket);
  assert.throws(() => d.read(ticket, 40), /失效/);
});
