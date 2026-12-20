# 工程评价与长期使用

[评审首页](../TASK_0006.md) · [原工程基线](../TASK_0005/review/baseline.md#工程评分) · [测量方法](evidence.md#规模测量) · [建议版本](roadmap.md)

**工程判断为 71/100。** 现有 Electron、React、独立任务引擎和 SQLite 可以支撑下一轮。优先修补数据交接和待办状态，保留连接器、权限、事务与组合校验的现有边界。新发现的 [R1](actions.md#r1-构建提醒滚出历史窗口)、[R2](coverage.md#r2-草稿转换会遗漏条件)、[R3](coverage.md#r3-同仓库多个-mr-只带入首项)、[R4](actions.md#r4-试跑和超期报告占用待处理位置) 应作为扩大自动执行范围之前的阻断项。

## 评分与依据

沿用前次七项权重。每项先按 0 至 5 评级，折算为权重分。范围为桌面工作台、研发助手、编排及其直接依赖。没有做全库安全审计或发布认证。

| 维度 | 评级 | 加权 | 主要依据 |
| --- | ---: | ---: | --- |
| 正确性与完整性 | 3 | 15/25 | 组合规则能发现真实矛盾。输入范围缩小、到期漏提醒和试跑占位可复现 |
| 可维护性 | 3 | 12/20 | 采集、规则与验证分开。首页动作仍由渲染层从运行状态再推导，容易和引擎的可执行条件脱节 |
| 可读性 | 4 | 12/15 | 关键取舍有中文说明，跨页导航及状态判断仍依赖数字和分散分支 |
| 类型与 API 契约 | 4 | 12/15 | [共享请求校验](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/packages/protocol/src/index.ts#L502)与版本快照清楚。[运行摘要](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/packages/protocol/src/flow.ts#L283)没有试跑范围、签收期限及可操作原因 |
| 可测试性 | 5 | 10/10 | [内存夹具](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/tests/flow-fixture.ts#L17)可控制时间并检查原记录，[隔离桌面实例](../../scripts/desktop-test.mjs)可复现用户路径。此项衡量可验证性 |
| 性能与生命周期 | 3 | 6/10 | 监控历史已有分页，编排空闲检查仍随历史增加，过期报告缺少清晰收尾 |
| 安全与错误处理 | 4 | 4/5 | [模型发送前核对](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/flows.ts#L1018)、[外部动作处理](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/rules.ts#L292)和人工确认值得保留。提醒漏发缺少可解释状态 |
| **合计** | | **71/100** | 上轮 76/100。本轮新增跨模块场景暴露的正确性风险扣 5 分 |

## R7 编排索引随全部历史增长

**P2 · 合成规模测量。** [工作台与需求页](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/desktop/src/renderer/flow-pages.tsx#L36)通过 `flowIndex` 获取计划、运行和角色。引擎[读取并排序全部运行摘要](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/flows.ts#L185)，[定时入口](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/engine.ts#L233)每 5 秒调用一次[编排检查](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/flows.ts#L1071)，先取所有摘要再筛运行中。

| 已结束摘要数 | 索引返回运行数 | 索引 JSON 字节 | 取索引中位耗时 | 引擎单次 tick 中位耗时 |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 100 | 27,619 | 0.12 ms | 0.17 ms |
| 1,000 | 1,000 | 256,219 | 0.93 ms | 1.01 ms |
| 5,000 | 5,000 | 1,272,219 | 6.26 ms | 5.74 ms |
| 10,000 | 10,000 | 2,542,219 | 15.40 ms | 15.84 ms |

SQLite 内存库，1 个真实样例计划、1 条完整样例运行，其余按相同结构补充已结束的摘要。字节列单独测量，不含于查询计时。没有测磁盘、IPC 实际传输、React 渲染或真实用户分布。上轮的监控历史与这里的编排摘要是两条查询路径，耗时不能直接比较。

**建议实现**

1. 在[现有事务写入点](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/flows.ts#L266)同步维护运行状态、下一步、到期时间、所属需求、是否试跑和更新时间。旧记录分批生成索引，无法判明的旧记录显示待核对。
2. 调度只读活跃和到期记录。工作台只取动作计数和前几条，需求页按需求查询，历史页按“更新时间＋运行 ID”稳定翻页。详情与证据继续按 ID 读取。先检查查询计划再决定使用表达式索引还是单独的摘要表。
3. 把“是否需人处理”的判定提取为共享函数，让[首页](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/desktop/src/renderer/flow-pages.tsx#L263)、[详情](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/desktop/src/renderer/flow-run.tsx#L153)和[今日重点](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/brief.ts#L162)读取相同定义。对并发更新、重启、过期、复用和旧版记录做小范围回归。

**验收**　固定活跃记录数，只增长已结束历史，工作台返回条数不随总量增加。验证空闲调度查询不扫描全部已结束记录。相同时间的记录连续翻页无重复遗漏。详情仍可回看旧报告。以同一脚本和设备复测，保留原始数值，单独测桌面渲染。

## R9 配置导出不足以恢复工作成果

**P2 · 长期使用风险。** [现有配置导出](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/engine.ts#L793)实测只返回版本、连接、任务和通知开关。迁移前有本机备份。现有[数据说明](../../README.md#数据与权限)已明确不含工作区、规则、计划和运行证据。当前边界符合说明，但用户配置的技能、依赖和模板越多，重新搭建越困难。

| 层次 | 建议覆盖 | 恢复时必须做到 |
| --- | --- | --- |
| 现有轻量配置 | 连接、检查任务和通知偏好 | 保持兼容。任务默认停用，重新认证 |
| 优先追加的配置包 | 需求结构、角色、技能各引用版本、子流程、计划、规则和构建预设 | 先展示敏感字段和依赖闭包。默认排除私有输入与参数值，不能完整恢复时列明缺项，禁止自动激活 |
| 可选历史资料 | 运行与报告、证据、对话和附件分别选择 | 加密保护、完整性检查、临时库试恢复。旧签收只作历史，不授予新机执行权限 |
| 始终排除 | 令牌、凭据密文、临时授权、机器人发送许可、待执行的外部动作 | 重新绑定并由本人确认。导入不得重放构建、消息或模型调用 |

**先交付低风险部分。** 设置中显示资产清单、上次备份时间、未覆盖内容和引用关系。再做可迁移包与恢复演练。清理前展示受影响的工作区、有效跟进、模板与证据，阻止移除仍被引用的唯一版本。损坏文件、缺依赖、同名冲突或用户取消都不得改写当前库。延续[上轮 1.0 规划](../TASK_0005/review/1.0-plan.md)。
