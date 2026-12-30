import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCodexStats, readImageError, readDeliveredReply } from "../../apps/engine/src/codex/codex-history-stats";
import { request } from "../../packages/protocol/src";

const thread = "01941f29-7c00-7000-8000-000000000001";
const one = randomUUID(),
  two = randomUUID();

/** 仅在临时目录模拟按线程创建日归档的原生文件。 */
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hub-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const day = join(root, "sessions", "2025", "01", "01");
  mkdirSync(day, { recursive: true });
  const file = join(day, "rollout-2025-01-01T00-00-00-" + thread + ".jsonl");
  /** 不写真实对话。用不同的线程合计和本轮数值检查取值范围。 */
  function save(rows: unknown[], id = thread) {
    writeFileSync(
      file,
      [{ type: "session_meta", payload: { id } }, ...rows]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
  }
  return { root, file, save };
}

/** 构造带轮次身份的原生事件。 */
function event(turn_id: string, type: string, fields: object = {}) {
  return {
    type: "event_msg",
    payload: { thread_id: thread, turn_id, type, ...fields },
  };
}
/** 模拟同一轮内连续返回的累计用量。 */
function receipt(
  turn_id: string,
  response_id: string,
  input_tokens: number,
  thread_id = thread,
) {
  return {
    type: "token_usage_record",
    payload: {
      turn_id,
      thread_id,
      response_id,
      turn_token_usage: { input_tokens, output_tokens: 35 },
      thread_token_usage: { input_tokens: 9999, output_tokens: 4000 },
    },
  };
}
/** 只有完整的工具时间区间参与计时。 */
function tool(id: string, start: number, end?: number) {
  return event(one, "item_completed", {
    item: { type: "WebSearch", id },
    started_at_ms: start,
    completed_at_ms: end,
  });
}
const start = event(one, "task_started"),
  answer = event(one, "item_completed", { item: { type: "AgentMessage" } }),
  end = event(one, "task_complete");

test("对话历史统计按线程和轮次取最终快照，重复回执去重、并行工具合并", async (t) => {
  const { root, save } = fixture(t);
  save([
    start,
    receipt(one, "a", 10),
    tool("x", 100, 700),
    tool("y", 600, 900),
    tool("y", 600, 900),
    answer,
    receipt(one, "b", 240),
    receipt(one, "b", 240),
    receipt(two, "wrong", 123),
    receipt(one, "wrong", 456, randomUUID()),
    event(one, "token_count"),
    end,
    event(two, "task_started"),
    receipt(two, "c", 45),
    event(two, "item_completed", { item: { type: "AgentMessage" } }),
    event(two, "task_complete"),
  ]);
  const stats = await readCodexStats(root, thread, [one, two]);
  assert.deepEqual(stats?.get(one), {
    inputTokens: 240,
    outputTokens: 35,
    requests: 2,
    toolCalls: 2,
    toolMs: 800,
  });
  assert.deepEqual(stats?.get(two), {
    inputTokens: 45,
    outputTokens: 35,
    requests: 1,
    toolCalls: 0,
    toolMs: 0,
  });
  assert.equal((await readCodexStats(root, thread, [one]))?.size, 1);
});

test("对话历史统计区分末次上下文和整轮用量，窗口大小不能串到下一轮", async t => {
  const { root, save } = fixture(t);
  const last = receipt(one, "b", 240);
  save([
    event(one, "task_started", { model_context_window: 1000 }),
    receipt(one, "a", 100),
    { ...last, payload: { ...last.payload, usage: { input_tokens: 140, output_tokens: 20 } } },
    end,
    event(two, "task_started"), receipt(two, "c", 45), event(two, "task_complete"),
  ]);
  const stats = await readCodexStats(root, thread, [one, two]);
  assert.equal(stats?.get(one)?.contextTokens, 160);
  assert.equal(stats?.get(one)?.contextWindow, 1000);
  assert.equal(stats?.get(one)?.inputTokens, 240);
  assert.equal(stats?.get(two)?.contextWindow, undefined);
  assert.equal(stats?.get(two)?.contextTokens, undefined);
});

test("对话历史统计不猜测缺失时间，不接收截断、无效或错配的记录", async (t) => {
  const { root, save, file } = fixture(t);
  const read = async () =>
    (await readCodexStats(root, thread, [one]))?.get(one);
  save([start, tool("a", 33), answer, receipt(one, "a", 23), end]);
  assert.equal((await read())?.toolMs, undefined);
  save([start, answer, receipt(one, "a", 20)]);
  assert.equal(await read(), undefined);
  save([start, answer, receipt(one, "a", -1), end]);
  assert.equal(await read(), undefined);
  save([start, answer, receipt(one, "a", 20), end], randomUUID());
  assert.equal(await read(), undefined);
  writeFileSync(file, "{");
  assert.equal(await read(), undefined);
});

test("对话历史统计拒绝窗口指定文件、路径穿越和链接文件", async (t) => {
  const { root, file } = fixture(t);
  assert.equal(
    request.safeParse({ op: "chatHistoryStats", id: randomUUID(), path: file })
      .success,
    false,
  );
  assert.equal(await readCodexStats(root, "../" + thread, [one]), undefined);
  assert.equal(await readCodexStats(root, thread, [one]), undefined);
  if (process.platform !== "win32") {
    const other = join(root, "other");
    writeFileSync(
      other,
      [
        { type: "session_meta", payload: { id: thread } },
        start,
        answer,
        receipt(one, "a", 35),
        end,
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
    symlinkSync(other, file);
    assert.equal(await readCodexStats(root, thread, [one]), undefined);
  }
});

test("对话生图历史只读匹配独立线程、失败尝试及生图工具，不取相邻轮或其他命令", async (t) => {
  const { root, save } = fixture(t);
  const call = {
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      input: "image_gen",
      call_id: "draw",
    },
  };
  const output = {
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: "draw",
      output: [
        {
          type: "input_text",
          text: JSON.stringify({
            error: {
              type: "image_generation_user_error",
              message: "Output blocked.",
              code: "moderation_blocked",
            },
          }),
        },
      ],
    },
  };
  const rows = [
    event(one, "task_started"),
    call,
    event(one, "item_completed", {
      item: { kind: "image_gen.generation", status: "failed", failure: null },
    }),
  ];
  save([...rows, event(two, "task_started"), output]);
  assert.equal(await readImageError(root, thread, one), undefined);
  save([
    ...rows,
    { ...output, payload: { ...output.payload, call_id: "other" } },
  ]);
  assert.equal(await readImageError(root, thread, one), undefined);
  save([...rows, output, event(one, "turn_aborted")]);
  assert.equal(
    await readImageError(root, thread, one),
    "Output blocked. (moderation_blocked)",
  );
  assert.equal(await readImageError(root, thread, two), undefined);
  save([...rows, output], randomUUID());
  assert.equal(await readImageError(root, thread, one), undefined);
});

test("对话派发 · 原生答复只读同线程同尝试的明确终态，拒绝串轮、停止及错误来源",async t=>{
  const {root,save}=fixture(t);
  const done=event(one,"task_complete",{last_agent_message:"原生最终回复"});
  save([start,answer,done,event(two,"task_started"),event(two,"task_complete",{last_agent_message:"下一轮"})]);
  assert.equal(await readDeliveredReply(root,thread,one),"原生最终回复");
  for(const rows of [[start,answer],[start,event(one,"turn_aborted"),done],[start,event(two,"task_started"),done],[done]]){
    save(rows);
    assert.equal(await readDeliveredReply(root,thread,one),undefined);
  }
  save([start,done],randomUUID());
  assert.equal(await readDeliveredReply(root,thread,one),undefined);
});
