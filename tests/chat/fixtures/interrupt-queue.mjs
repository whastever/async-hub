import { appendFileSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import { Store } from "../../../apps/engine/src/store.ts";
import { Engine } from "../../../apps/engine/src/engine.ts";

// 本脚本只在测试子进程运行，在指定边界直接结束本进程，刻意跳过引擎的正常 close。
const [path, phase] = process.argv.slice(2);
const db = new Store(path);
const engine = new Engine(db, {
  /** 无界面中断子进程不触发窗口刷新。 */
  refresh() {},
  /** 本用例必须完全留在本机。 */
  open() {
    throw Error("不允许打开外部页面");
  },
  /** 本用例不应通知真实接收者。 */
  notify() {
    throw Error("不允许发送通知");
  },
});
const host = "http://127.0.0.1:49332/v1";
const protocol=phase==="progress"?"responses":"chat";
const providerId = await engine.handle({
  op: "chatSaveProvider",
  data: {
    host,
    protocol,
    models: ["demo"],
    name: "离线回放",
    enabled: true,
  },
});
const choice = {
  host,
  protocol,
  providerId,
  model: "demo",
  effort: "auto",
  mode: "chat",
};
let first;
let count = 0;
globalThis.fetch = async (url, init) => {
  const last = phase==="progress"?"首轮":JSON.parse(init.body).messages.at(-1).content;
  appendFileSync(path + ".calls", String(last) + "\n");
  if (++count === 1)
    return new Response(
      new ReadableStream({
        /** 阻塞首轮直到后续三条消息都已排好。 */
        start(controller) {
          first = controller;
        },
      }),
    );
  if (phase === "writing") process.exit(0);
  return new Response(
    new ReadableStream({
      /** 给第二轮一段已确认正文，保持连接到模拟中断。 */
      start(controller) {
        controller.enqueue(
          Buffer.from(
            'data: {"choices":[{"delta":{"content":"中断前收到的部分正文"}}]}\n\n',
          ),
        );
      },
    }),
  );
};
const record = db.delivery.record.bind(db.delivery);
db.delivery.record = (attempt, stage) => {
  if (
    (phase === "prepared" || phase === "prepared-file") &&
    attempt.kind === "queue" &&
    stage === "writing"
  )
    process.exit(0);
  return record(attempt, stage);
};
const id = await engine.handle({
  op: "chatSend",
  choice,
  input: { text: "首轮", files: [] },
});
const queueAfter = db.chatTurns(id)[0].id;
for (const text of ["一", "二", "三"])
  await engine.handle({
    op: "chatSend",
    id,
    choice,
    queueAfter,
    input: {
      text,
      files:
        phase === "prepared-file" && text === "二"
          ? [{ type: "text", name: "附件.txt", data: "排队附件" }]
          : [],
    },
  });
for (let i = 0; i < 500 && !first; i++) await tick();
if (!first) throw Error("首轮未提交");
if (phase === "queued") process.exit(0);
if(phase==="progress"){
  for(const event of [{type:"response.created"},{type:"response.output_item.added",item:{
    id:"demo",type:"web_search_call",status:"in_progress",action:{type:"search",query:"不应进入检查点"}}}])
    first.enqueue(Buffer.from("data: "+JSON.stringify(event)+"\n\n"));
  await new Promise(resolve=>setTimeout(resolve,1300));
  process.exit(0);
}
first.enqueue(
  Buffer.from(
    'data: {"choices":[{"delta":{"content":"首轮答复"},"finish_reason":"stop"}]}\n\n',
  ),
);
first.close();
for (let i = 0; i < 1000; i++) {
  const delta = await engine.handle({ op: "chatProgress", id });
  if (phase === "accepted" && delta?.reply === "中断前收到的部分正文")
    process.exit(0);
  await tick();
}
throw Error("未到达预期中断位置");
