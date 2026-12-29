import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Store } from "../../apps/engine/src/store";
import {
  buildRate,
  dailyDraft,
  distinctChanges,
  facts,
  handleBrief,
} from "../../apps/engine/src/brief/brief";
import {
  redact,
  briefPrompt,
  localBrief,
  request,
  parseSeed,
  documentText,
  type Change,
  type BuildRun,
  type BriefQuery,
  type BriefDraft,
} from "../../packages/protocol/src";
const q: BriefQuery = { kind: "日报", from: 1, to: 500 };
const authId = randomUUID();
/** 仅使用本地受控的历史构建。 */
function build(status: BuildRun["status"], time = 10): BuildRun {
  return {
    id: randomUUID(),
    job: ["测试项目"],
    number: time,
    user: "demo",
    status,
    time,
    authId,
  };
}
test("0.4 统计按时间确定分母、待确认单列，发布说明仅包含选定构建", async (t) => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const a = build("成功", 4),
    b = build("失败", 8),
    c = build("提交未确认", 9);
  for (const row of [a, b, c, build("成功", 500)]) db.putBuild(row);
  assert.equal(buildRate([a, b, c]).rate, "50%");
  assert.equal(buildRate([c]).rate, "未知");
  const stats = await facts(db, { ...q, kind: "研发统计" });
  assert.equal(stats.stats?.find((x) => x.name === "构建成功率")?.value, "50%");
  const result = await facts(db, { ...q, kind: "发布说明", runs: [a.id] });
  assert.deepEqual(
    result.items.map((x) => x.source?.id),
    [a.id],
  );
  assert.match(result.gaps.join(), /未核实实际生产发布/);
  assert.equal(
    (await facts(db, { ...q, kind: "发布说明", runs: [] })).items.length,
    0,
  );
});
test("0.4 同一事件不重复记功，激活次数不同的缺陷保留", () => {
  const x: Change = {
    id: randomUUID(),
    identity: "a",
    task: randomUUID(),
    run: randomUUID(),
    key: "1",
    code: "#1",
    type: "重新激活",
    time: 5,
    s: 1,
    repo: "p",
    who: "张",
    title: "异常",
    url: "https://example.test",
    status: "激活",
    updated: "刚刚",
    read: true,
    activations: 1,
  };
  assert.equal(
    distinctChanges([x, { ...x, task: randomUUID() }, { ...x, activations: 2 }])
      .length,
    2,
  );
});
test("0.4 草稿、导出和实际提示去敏，不把原始日志片段带入正文", () => {
  const log = {
    label: "关键错误片段",
    text: "ERROR happened\nAuthorization: Bearer pretend-value\nCookie: hidden\napi_key=testword",
    private: true,
  };
  const text = localBrief({ ...q, kind: "构建排障" }, [log], [], "");
  assert.doesNotMatch(text, /ERROR happened|testword/);
  const out = briefPrompt("构建排障", [log]);
  assert.match(out, /ERROR happened/);
  assert.doesNotMatch(out, /pretend-value|hidden|testword/);
  assert.equal(redact(out), out);
  const markdown = documentText({
    title: "示例",
    text: "api_key=not-public",
    sections: ["1", "2", "3"],
  });
  assert.match(markdown, /【改进措施】/);
  assert.doesNotMatch(markdown, /not-public/);
});
test("0.4 计划草稿只抽取明确标题，缺项保留空值，拒绝搭载权限", () => {
  const seed = parseSeed(
    "原始目标",
    "## 目标\n检查网页\n**输入**：提交版本\n## 验收条件\n- 通过测试",
  );
  assert.equal(seed.goal, "检查网页");
  assert.equal(seed.scope, "");
  assert.equal(seed.inputs, "提交版本");
  assert.match(seed.criteria, /通过测试/);
  assert.equal(
    request.safeParse({
      op: "taskSeed",
      data: { id: randomUUID(), ...seed, time: 1, grant: true },
    }).success,
    false,
  );
});
test("0.4 草稿可重开，过期编辑不能覆盖较新版本，日报追加不覆盖手改", async (t) => {
  const db = new Store(":memory:"),
    now = Date.now(),
    rule = randomUUID();
  t.after(() => db.close());
  db.putBuild(build("失败", now - 5));
  const draft = await dailyDraft(db, now, rule);
  const save = (data: BriefDraft) =>
    handleBrief(db, { op: "briefSave", data }, now + 1, () => {});
  await save({ ...draft, text: "本人确认参加会议" });
  await assert.rejects(save(draft), /更新/);
  db.putBuild(build("成功", now));
  const result = await dailyDraft(db, now + 2, rule);
  assert.equal(result.id, draft.id);
  assert.match(result.text, /本人确认参加会议/);
  assert.match(result.text, /成功/);
  assert.doesNotMatch(result.text, /失败/);
  assert.equal((await dailyDraft(db, now + 3, rule)).text, result.text);
  assert.equal(db.records("brief").length, 1);
});
