# 0.7.2 验收记录

[本版需求](README.md) · [变更记录](changes.md)

以[交付清单](README.md#交付清单)的场景为准。下方按实际执行记录环境、结果和限制。

## 01 · 草稿分段与对照

- `node --import tsx --test --test-name-pattern='0.7.2|0.4 计划草稿|0.4 草稿、导出|0.3 Jenkins 仅按需' tests/seeds.test.ts tests/brief.test.ts tests/workspace.test.ts` 通过 6 条。第一次核对发现全角冒号后的演示值未隐藏，修复后草稿、提示、导出和日志样例均通过。
- `tsc --noEmit`、隔离构建和 `node --import tsx scripts/next-smoke.mjs 072-draft` 通过。原文第 4、5 行各能定位，4,004 字符末尾仍在，转换过长草稿返回编辑器。另以协议和内存库验证 4,000、4,001、4,012、空段和总容量。

## 02 · 逐项验证与排除决定

- `node --import tsx --test --test-name-pattern='0.7.2|0.6 计划校验|0.6 三仓全部|0.6 改单仓' tests/seeds.test.ts tests/flow.test.ts` 命中 9 条，全部通过。Web 和 H5 绑定各自版本后逐项举证，报告分别显示原文第 4、5 行。删条件和节点后不能启动，原报告仍可读。排除无依据、伪造清单、模型替代、4,001 字符和 101 个条件均有拦截。
- `tsc --noEmit`、隔离构建、`node --import tsx scripts/next-smoke.mjs 072-plan` 通过。验证原约束、两条要求、空排除依据、恢复、保存后回读节点，运行数仍为零。使用合成材料，未调用模型或真实服务。
