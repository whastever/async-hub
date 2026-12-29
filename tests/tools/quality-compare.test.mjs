import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cases,
  compare,
  inputKey,
  dialogueReplay,
} from "../../scripts/quality-compare.mjs";
test("T8.4 A30 A40 A57 A65 同题对照、失败、缺失、人工纠错和未知费用分列", () => {
  const a = dialogueReplay(),
    b = structuredClone(a);
  b.source = "替身";
  b.model = "错误对照";
  b.samples[1].changed = true;
  b.samples[1].corrections.push("撤销误采纳");
  b.samples[2].completed = false;
  b.samples.pop();
  b.samples[0].cost = [null, 15];
  const [, one, , two] = compare([a, b]);
  assert.equal(one.correct, 4);
  assert.equal(one.located, 1);
  assert.deepEqual(
    [
      two.failed,
      two.missing,
      two.wrongAdoptions,
      two.corrections,
      two.unknownCost,
      two.knownCost,
    ],
    [1, 1, 1, 1, 1, 15],
  );
  b.samples[0].key = inputKey({
    ...cases[4],
    input: { ...cases[4].input, options: ["换了选项"] },
  });
  assert.throws(() => compare([a, b]), /不一致/);
});
test("T8.4 A30 错误引用与缺证不误作问题命中，缺少真实样本不补零", () => {
  const samples = cases
    .slice(0, 4)
    .map((c) => ({
      name: c.name,
      key: inputKey(c),
      completed: true,
      refs: ["D1"],
      gaps: false,
      execution: null,
      wait: null,
      cost: [null],
      corrections: [],
    }));
  const [row, missing] = compare([
    { source: "替身", model: "对照", revision: "S1", samples },
  ]);
  assert.deepEqual(
    [row.hits, row.falsePositives, row.correctRefs, row.refs],
    [1, 1, 2, 4],
  );
  assert.equal(row.missingEvidenceFlagged, false);
  assert.equal(missing.missing, 4);
});
test("9C-02 A81 只答序号、错房间、错侧、空命中都不能算定位",()=>{
 for(const change of [{turn:undefined},{room:"other"},{part:"提问"},{turn:"t1"}]){
  const a=dialogueReplay();Object.assign(a.samples[0],change);
  const [,row]=compare([a]);assert.equal(row.located,0);assert.equal(row.correct,3)
 }
})
