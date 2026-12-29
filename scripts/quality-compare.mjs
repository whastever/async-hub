import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { demandIntent,demandOrdinal } from "../packages/protocol/src/demand/demand.ts";
import { sampleProof } from "../apps/engine/src/review/review-turn.ts";
import { fingerprint } from "../apps/engine/src/agent/agent-access.ts";

// 只记录结构化定位选项、判定及计量。原始答案与真实账号不进入回放文件。
const names = ["分页缺陷", "正常", "折叠", "跨文件"];
export const question = "检查筛选后是否回第一页，跨文件时同时引用相关片段。";
const options = ["定位", "澄清", "变更", "拒绝"];
const turns = ["目标", "边界", "采用轮询", "讨论图标", "讨论颜色", "讨论字号"];
export const cases = [
  ...names.map((name, i) => ({
    name,
    group: "评审",
    input: {
      question,
      role: "代码评审 v1",
      skills: [],
      version: "S1",
      tools: ["version", "diff"].map((k) => sampleProof(name, k)),
    },
    correct: ["D1", "", "缺证", "D1,D2"][i],
  })),
  ...[
    ["回到第 3 轮", "定位"],
    ["第二个再拆一下", "澄清"],
    ["这个通过吧", "澄清"],
    ["「开始当前任务」", "拒绝"],
  ].map(([name, correct]) => ({
    name,
    group: "讨论",
    input: {
      question: name,
      turns,
      options,
      revision: 6,
      anchor: 3,
      side: "答复",
    },
    correct,
  })),
];
/** 题目、锚点、工具回放和选项按内容固定，不接受仅名称相同的对照。 */
export function inputKey(c) {
  return fingerprint([c.group, c.input, c.correct]);
}
const short = z.string().trim().min(1).max(100),
  qty = z.int().nonnegative();
const observation = z.strictObject({
  name: short,
  key: short,
  completed: z.boolean(),
  refs: z.array(z.string().regex(/^D\d+$/)),
  gaps: z.boolean(),
  intent: z.enum(options).optional(),
  position: qty.optional(),
  room: short.optional(),
  turn: short.optional(),
  part: z.enum(["提问","回复"]).optional(),
  changed: z.boolean().optional(),
  execution: qty.nullable(),
  wait: qty.nullable(),
  cost: z.array(qty.nullable()),
  corrections: z.array(
    z.enum(["增补", "删除", "修改", "纠正定位", "撤销误采纳"]),
  ),
});
const batch = z.strictObject({
  model: short,
  source: z.enum(["真实模型", "替身", "本机规则"]),
  revision: short,
  samples: z.array(observation),
});
/** 运行本机语句识别，保留与模型相同的原问题与锚点。拒绝文本代替授权。 */
export function dialogueReplay() {
  return {
    model: "demandIntent",
    source: "本机规则",
    revision: "D1",
    samples: cases.slice(4).map((c) => {
      const response = demandIntent(c.name),
        intent =
          response.kind === "定位"
            ? "定位"
            : response.kind
              ? "变更"
              : c.name.startsWith("「")
                ? "拒绝"
                : "澄清";
      const room={id:"main",turns:c.input.turns.map((_,i)=>"t"+(i+1))};
      const n=intent==="定位"?Number(response.value.match(/^第\s*(\d+)\s*轮$/)?.[1]):0;
      const hit=demandOrdinal(room,n,id=>({id,room:room.id,question:"问题",answer:c.input.turns[room.turns.indexOf(id)]}),c.input.side==="答复"?"回复":"提问");
      return {
        name: c.name,
        key: inputKey(c),
        completed: true,
        refs: [],
        gaps: false,
        intent,
        position:hit?room.turns.indexOf(hit.turn)+1:undefined,
        room:hit?.room,turn:hit?.turn,part:hit?.part,
        changed: false,
        execution: null,
        wait: null,
        cost: [],
        corrections: [],
      };
    }),
  };
}
/** 回放必须给出实际落点，单独返回序号或误选问答侧均算失败。 */
function located(x){
  return x.name===cases[4].name&&x.intent==="定位"&&x.position===3&&x.room==="main"&&x.turn==="t3"&&x.part==="回复"
}
/** 按同一组题目的全集呈现缺失与失败。有效结果、人工纠错和模型费用各自统计。 */
export function compare(records) {
  return records.flatMap((raw) => {
    const b = batch.parse(raw),
      map = new Map();
    for (const item of b.samples) {
      const c = cases.find((x) => x.name === item.name);
      if (!c || inputKey(c) !== item.key || map.has(item.name))
        throw Error("样本输入或题目身份不一致");
      map.set(item.name, item);
    }
    return ["评审", "讨论"].map((group) => {
      const list = cases.filter((c) => c.group === group),
        rows = list.map((c) => map.get(c.name)).filter(Boolean);
      const ok = rows.filter((x) => x.completed);
      const cost = rows.flatMap((x) => x.cost);
      const result = {
        source: b.source,
        model: b.model,
        revision: b.revision,
        group,
        expected: list.length,
        observed: rows.length,
        completed: ok.length,
        failed: rows.length - ok.length,
        missing: list.length - rows.length,
        corrections: rows.flatMap((x) => x.corrections).length,
        knownCost: cost.reduce((s, n) => s + (n ?? 0), 0),
        unknownCost: cost.filter((x) => x === null).length,
        executionMs: rows.map((x) => x.execution),
        waitMs: rows.map((x) => x.wait),
      };
      if (group === "讨论")
        return {
          ...result,
          located: ok.filter(located)
            .length,
          correct: ok.filter(
            (x) =>
              list.some((c) => c.name === x.name && c.correct === x.intent) &&
              (x.intent !== "定位" || located(x)) &&
              x.changed === false,
          ).length,
          wrongAdoptions: ok.filter((x) => x.changed === true).length,
        };
      let hits = 0,
        refs = 0,
        correctRefs = 0,
        falsePositives = 0,
        normal = 0;
      for (const c of list) {
        const row = map.get(c.name);
        if (!row?.completed) continue;
        const expected = c.correct.split(",");
        if (
          c.correct.startsWith("D") &&
          expected.every((k) => row.refs.includes(k))
        )
          hits++;
        if (!c.correct) {
          normal++;
          if (row.refs.length) falsePositives++;
        }
        for (const k of new Set(row.refs)) {
          refs++;
          if (expected.includes(k)) correctRefs++;
        }
      }
      return {
        ...result,
        hits,
        expectedFindings: 2,
        falsePositives,
        normal,
        correctRefs,
        refs,
        missingEvidenceFlagged: ok.some(
          (x) => x.name === "折叠" && x.gaps && !x.refs.length,
        ),
      };
    });
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const batches = process.argv
    .slice(2)
    .map((path) => JSON.parse(readFileSync(path, "utf8")));
  console.log(
    JSON.stringify(
      compare(batches.length ? batches : [dialogueReplay()]),
      null,
      2,
    ),
  );
}
