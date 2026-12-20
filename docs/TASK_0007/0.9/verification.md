# 0.9 验收记录

[本版需求](README.md) · [变更记录](changes.md)

以[交付清单](README.md#交付清单)的场景为准。下方按实际执行记录环境、结果和限制。

## 01 · B1 从来源选择模板并审阅拆解

`node --import tsx --test --test-name-pattern='0.9 B1|0.7.2 草稿逐条|0.7.2 本版排除' tests/plan-suggestions.test.ts tests/seeds.test.ts` 4 项通过，`tsc --noEmit` 通过。删除 R2 能定位缺口，双端未补条件不能启动，自由计划无需模型便能出报告。临时构建 `scripts/next-smoke.mjs 09-source 072-plan 073-range` 三场景通过，覆盖切换、放弃、原文、保存和原提测路径。
