# 0.7.2 验收记录

[本版需求](README.md) · [变更记录](changes.md)

以[交付清单](README.md#交付清单)的场景为准。下方按实际执行记录环境、结果和限制。

## 01 · 草稿分段与对照

- `node --import tsx --test --test-name-pattern='0.7.2|0.4 计划草稿|0.4 草稿、导出|0.3 Jenkins 仅按需' tests/seeds.test.ts tests/brief.test.ts tests/workspace.test.ts` 通过 6 条。第一次核对发现全角冒号后的演示值未隐藏，修复后草稿、提示、导出和日志样例均通过。
- `tsc --noEmit`、隔离构建和 `node --import tsx scripts/next-smoke.mjs 072-draft` 通过。原文第 4、5 行各能定位，4,004 字符末尾仍在，转换过长草稿返回编辑器。另以协议和内存库验证 4,000、4,001、4,012、空段和总容量。
