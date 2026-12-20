# 0.7.3 验收记录

[本版需求](README.md) · [变更记录](changes.md)

以[交付清单](README.md#交付清单)的场景为准。下方按实际执行记录环境、结果和限制。

## 01 · 按身份选取目标与拆分

- `node --import tsx --test --test-name-pattern='0.7.3|0.6 同号需求|0.6 计划校验|0.6 三服务并行' tests/mr-scope.test.ts tests/flow.test.ts` 6 条通过。首次比较发现新候选写入无值的目标属性，统一后通过。含反向排序、跨站同路径、候选缺失、空依据、错误审核来源、绕过候选、预览后换提交、签收前新增 MR。使用测试域和读取替身。
- `tsc --noEmit`、隔离构建和 `node --import tsx scripts/next-smoke.mjs 073-range` 通过。隐藏窗口从需求创建，!22 选为目标，!21 另存计划，回读得到 sha-21 和 sha-22，运行数为零。
