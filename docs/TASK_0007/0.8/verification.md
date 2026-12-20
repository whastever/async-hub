# 0.8 验收记录

[本版需求](README.md) · [变更记录](changes.md)

以[交付清单](README.md#交付清单)的场景为准。下方按实际执行记录环境、结果和限制。

## 01 · R7 运行摘要索引与稳定分页

- `node --import tsx --test --test-name-pattern='0.8 R7' tests/summary-index.test.ts` 2 条通过。另按 `0.7.4|迁移 v1 前备份` 检查 `tests/lifecycle.test.ts tests/engine.test.ts` 共 4 条通过。涵盖旧库首次备份与二次打开、102 条分批迁移、并发新增、同时间排序、回滚。实际 SQL 经 `EXPLAIN QUERY PLAN` 检查使用活动、期限、动作、需求、历史与旧版索引，无临时排序。计数仍需扫描对应的索引，全文匹配会访问所查类型的摘要。
- 一条活动运行加合成的取消历史。Node 22 内存 SQLite，取 15 次中位数，只计算引擎和载荷大小。与旧评估的数据分布和查询范围不同，不能直接折算端到端加速倍数。

| 历史数 | 返回条数 | JSON 字节 | 运行页查询 ms | 单次调度 ms |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 10 | 2793 | 0.044 | 0.129 |
| 1000 | 10 | 2653 | 0.029 | 0.097 |
| 5000 | 10 | 2653 | 0.055 | 0.118 |
| 10000 | 10 | 2654 | 0.070 | 0.111 |

- `tsc --noEmit`、副本构建与 `node --import tsx scripts/next-smoke.mjs 08-history 074-expire 073-range` 通过。隐藏桌面核对 21 条历史、需求翻页、每页 20 条、跨页查询、归档和计划保存。

## 02 · A1 三处共用今日行动

- `node --import tsx --test --test-name-pattern='0.8 A1|0.3 已读与跟进|0.4 统计按时间|0.7.1 构建跟进在新增 100 ' tests/daily.test.ts tests/workspace.test.ts tests/brief.test.ts tests/reminders.test.ts` 命中 6 条。复核重复来源、旧失败构建、新提交、丢失的禅道绑定、提醒边界和个人备注不进入今日重点。`tsc --noEmit` 通过。
- 副本构建、`node --import tsx scripts/next-smoke.mjs 08-daily 08-history` 以及 `074-home 074-expire 071-history` 分组通过。实点工作台等别人进入个人待办，切换至稍后处理，逐行对照今日重点。未访问企业服务。

## 03 · A3 多项审核共享合并构建

- `node --import tsx --test --test-name-pattern='0.8 A3' tests/coverage.test.ts` 两条与 `0.7.3` 的 `tests/mr-scope.test.ts` 三条通过。用人工举证覆盖 3 个独立审核、2 次构建。更换 Web 版本使两条 MR 同时不通过。跨仓、旧依据、缺少关联证明、链式共享、定制节点分别被拦截。
- `tsc --noEmit`、副本构建、隐藏桌面 `node --import tsx scripts/next-smoke.mjs 08-merge 073-range` 通过。手动选择同仓共享、保存后回读 2 条审核和 1 个构建，未启动运行。合并记录由本人提供，未联调真实 GitLab、Jenkins。

## 04 · A3 交付清单与签收范围

- `node --import tsx --test --test-name-pattern='0.8 A3 工作区|0.8 A3 预览|0.6 同号需求' tests/coverage.test.ts tests/flow.test.ts` 三条通过。另复核前一节点共享构建与 0.7.3 预览后变化。预览后移除缺陷阻止执行，签收前新增仓库拒绝旧结论。签收后出现新 MR、更换本地提交、解除构建均单列差异，原报告未改变。
- `tsc --noEmit`、副本构建、`node --import tsx scripts/next-smoke.mjs 08-delivery` 通过。隔离桌面在真实渲染与引擎之间完成 3 条审核、2 条构建和 1 个待验证缺陷的本机人工材料签收，解绑后检查范围警示和原报告。未向外部服务发送任何请求。

## 05 · A2 全局查找与最近处理

- `node --import tsx --test --test-name-pattern='0.8 A2|工作台操作摘要|技能 只选节点|画布 保存新版' tests/flow-search.test.ts tests/activity.test.ts tests/canvas.test.ts` 共 5 条通过。输入、证据、角色职责和响应不参与检索，旧版智能体可定位，已移除会提示。`tsc --noEmit`、副本构建通过。
- `node --import tsx scripts/next-smoke.mjs 08-search` 在隔离桌面分别查找五类，先签收 v1，再保存 v2，按 `5635 v1` 打开指定版本。查阅最近执行和原运行后，仍为一次运行，近期操作数量不变。

## 06 · A4 提醒时间线与回执边界

`node --import tsx --test --test-name-pattern='0.8 A4|按任务隔离基准|0.2 跨任务合并|0.5 两次相同|0.5 免打扰|0.7.1 到期预约' tests/engine.test.ts tests/automation.test.ts tests/reminders.test.ts` 命中 10 项并通过。混合投递首次测试因缺少第二项最新快照被保护逻辑拦截，补齐同部署路径的快照后通过。覆盖重复时钟、规则撤销、回执超时与迟到、重启不重发和显式失败重试。`tsc --noEmit` 通过。

隔离构建 `scripts/next-smoke.mjs 08-notice` 在隐藏窗口通过。时间线刷新不改投递记录，关闭后未保存跟进仍在。系统投递用替身，未调用真实私聊或确认系统横幅。

## 07 · A5 本人动作和有依据的日报

`node --import tsx --test --test-name-pattern='0.8 A5|0.4 统计|0.4 草稿可重开|0.7.4 四条|0.7.1 暂缓至可提醒' tests/brief.test.ts tests/lifecycle.test.ts tests/reminders.test.ts tests/report-activity.test.ts` 命中 6 项通过。初次测试调用将时间、刷新函数传反，类型检查和运行均指出位置，修正后 `tsc --noEmit` 通过。用固定时钟验证 4 次举证平均等待 1.5 分钟，跟进重复不记两次，另一个需求不混入，试跑不认领。

隔离构建 `scripts/next-smoke.mjs 08-report` 通过。双端提测签收后选择本人记录、修改正文、重复追加、保存重开，再从来源回到运行。未发送报告或调用模型。

## 08 · A5 拆分测试文件

`git diff --exit-code 4123fd7 -- tests/activity.test.ts` 为空。按工作台、Telegram 最近操作及 0.8 A5 选择两份测试文件，5 项原用例与 2 项新用例均通过，`tsc --noEmit` 通过。

## 09 · R9 资产清单与版本收口

`node --import tsx --test --test-name-pattern='0.8 R9|技能 只选节点' tests/asset-list.test.ts tests/canvas.test.ts` 3 项通过。`tsc --noEmit` 和临时构建后 `scripts/next-smoke.mjs 08-assets` 通过。核对旧版与依赖、停用和缺失、同机保护文件筛选、双端提测计划与运行的资产数量及按名称检索。清单不返回认证密文、技能正文和备份路径。
