# 0.7.1 验收记录

[本版需求](README.md) · [变更记录](changes.md)

以[交付清单](README.md#交付清单)的场景为准。下方按实际执行记录环境、结果和限制。

## 01 · 历史窗口与跟进分离

- 基线见 [R1](../../TASK_0006/actions.md#r1-构建提醒滚出历史窗口)。Node 22.23.2、内存 SQLite，`node --import tsx --test --test-name-pattern='0.7.1 构建跟进|0.3 已读与跟进' tests/reminders.test.ts tests/workspace.test.ts` 命中 4 条，全部通过。0、99、100 条同号不同 Job 后均能编辑、筛选和定位。第 101 条原密文已被清理，快照不含参数。
- `tsc --noEmit` 通过。仅在隔离副本运行 `electron-vite build`，保留 Radix 的打包指令提示。`node --import tsx scripts/next-smoke.mjs 071-history` 通过。隐藏 Electron 窗口按需求筛选，修改备注并从引擎回读，定位到原构建号，核对原账号不可用时的禁用状态。未访问 Jenkins。
