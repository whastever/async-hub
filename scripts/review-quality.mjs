import {cases,inputKey,question,compare} from "./quality-compare.mjs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Engine } from "../apps/engine/src/engine.ts";
import { Store } from "../apps/engine/src/store.ts";
// 仅显式选择真实模式且获准后使用。每次进程固定为合成样本，不加载用户数据库、附件或聊天历史。
const live = process.argv[2] === "--live";
const engine = new Engine(new Store(":memory:"), {
  refresh() {},
  notify() {},
  unlock: assert.fail,
  seal: assert.fail,
  open: assert.fail,
});
const samples=[];
let calls = 0;
/** 所有样本使用同一公开业务协议，真实生成按发送前计数，不自动补跑失败样本。 */
async function run(sample, role) {
  const id = randomUUID();
  const data = {
    source: "direct",
    mode: "计划",
    target: { sample },
    role: role.id,
    version: role.version,
    fields: ["version", "diff"],
    offline: !live,
    goal: question,
    input: "",
  };
  await engine.handle({ op: "reviewDraft", id, data });
  await engine.handle({ op: "reviewControl", id, revision: 1, action: "plan" });
  await engine.handle({
    op: "reviewControl",
    id,
    revision: 2,
    action: "start",
  });
  let d = await engine.handle({ op: "reviewRead", id });
  while (live && d.session.status === "待授权") {
    const { revision, next } = d.session;
    const v = await engine.handle({
      op: "reviewPreview",
      id,
      revision,
      exclude: [],
    });
    if (next === "model") {
      if (calls >= 12) break;
      console.log("合成生成", ++calls, sample, v.context.used);
    }
    await engine.handle({
      op: "reviewDecision",
      id,
      revision,
      preview: v.preview,
      approve: true,
    });
    d = await engine.handle({ op: "reviewRead", id });
  }
  const { trace, answer, status, reason } = d.session;
  const elapsed = {
    total: d.events.at(-1).time - d.events[0].time,
    queue: 0,
    wait: 0,
    execution: 0,
  };
  for (let i = 1; i < d.events.length; i++) {
    const event = d.events[i],
      prior = d.events[i - 1];
    elapsed[
      prior.phase === "running"
        ? "execution"
        : prior.category === "queue"
          ? "queue"
          : "wait"
    ] += event.time - prior.time;
  }
  const issues = answer?.issues.map((i) => ({
    refs: i.refs,
    reason: i.reason,
    impact: i.impact,
    page: /页|page/i.test(i.reason + i.impact),
    effect: /旧|空|错|漏|丢|越|展示|结果|看不到|原|非首|页码/.test(i.impact),
  }));
  console.log(
    JSON.stringify({
      sample,
      status,
      reason,
      trace,
      elapsed,
      issues,
      gaps: answer?.gaps.length,
      usage: d.events
        .filter((e) => e.phase === "settled" && e.category === "model")
        .map((e) => e.usage),
    }),
  );
  samples.push({name:sample,key:inputKey(cases.find(x=>x.name===sample)),completed:status==="待复核",refs:issues?.flatMap(x=>x.refs)??[],gaps:!!answer?.gaps.length,execution:elapsed.execution,wait:elapsed.wait,cost:d.events.filter(e=>e.phase==="settled"&&e.category==="model").map(e=>e.usage?.costMicros??null),corrections:[]});
  if (!live) assert.equal(status, "待复核");
}
try {
  let role = (await engine.handle({ op: "reviewList" })).roles[0];
  if (live) {
    await engine.handle({
      op: "chatSaveProvider",
      data: {
        protocol: "codex",
        host: "codex://local",
        name: "Synthetic",
        enabled: true,
        models: ["gpt-6.3-astra"],
      },
    });
    const { name, instruction, fields } = role;
    const choice = (await engine.handle({ op: "reviewList" })).choices[0];
    assert.equal(choice.model, "gpt-6.3-astra");
    role = await engine.handle({
      op: "reviewRole",
      base: 0,
      profile: { name, instruction, fields, choice },
    });
  }
  for (const sample of ["分页缺陷", "正常", "折叠", "跨文件"]) {
    if (live && calls >= 12) break;
    await run(sample, role);
  }
  const batch={model:live?role.choice.model:"固定回放",source:live?"真实模型":"替身",revision:"S1",samples};
  console.log(JSON.stringify(batch));
  console.log(JSON.stringify(compare([batch])[0]));
} finally {
  engine.close();
}
