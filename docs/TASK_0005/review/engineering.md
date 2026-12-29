# 工程方案与编排可行性

[TASK_0005 目录](../../TASK_0005.md) · [编排可行性](#编排能力的技术可行性) · [工程评分](baseline.md#工程评分) · [编排实现](../versions/0.6-orchestration.md)

> 本页记录 0.1.8 的工程判断和建议。带行号的引用对应 `f9de8f0`，各版本的实现见[版本索引](../../TASK_0005.md#分版本实施记录)。

## 工程改进与实施顺序

建议保留 Electron、React、独立 Node.js 引擎和 SQLite。现有进程边界可以承载[各版计划](roadmap.md#迭代总览)。每次只拆本轮需要改动的职责，避免先做一次全量重构。

| 时点 | 代码入口与现状 | 建议怎么做 | 回归时重点看什么 |
| --- | --- | --- | --- |
| 0.2 修复提醒时 | [读取器](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/reader.ts#L391)、[比较函数](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/engine.ts#L79)和[存储层](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/store.ts#L667)使用的事项字段不同 | 分清原单身份、本人关系、事件和通知。同一原单保留各账号的责任关系，提醒合并不删执行记录。 | 两个账号关注同一 MR，只有其中一个被指定审核。切换账号、编辑任务、分页失败后不串用基准。 |
| 0.2 调整首页时 | [main.tsx](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/desktop/src/renderer/main.tsx#L702) 1,935 行，数字页码参与业务判断 | 使用有名称的页面标识，拆分导航、抽屉、工作台、任务和记录页面，将状态订阅与定位逻辑集中管理。 | 从托盘、通知和最近执行返回正确的模块与记录，切换页面不重复订阅，不丢草稿。 |
| 0.2 拆分数据读取时 | [store.ts](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/store.ts#L693) 每次返回全部动态与执行记录 | 拆分未读计数、首页摘要、带筛选的分页列表和详情。先筛选再分页，按时间和稳定标识排序，仅刷新发生变化的区域。 | 有新记录插入时，翻页不漏项、不重复。托盘数字、首页筛选、全局搜索和跳转结果一致。 |
| 0.3 扩展工作区时 | [components.tsx](../../../apps/desktop/src/renderer/shared/components.tsx) 1,242 行，[ui.css](../../../apps/desktop/src/renderer/shared/ui.css) 2,204 行，[builds.tsx](../../../apps/desktop/src/renderer/builds/builds.tsx) 1,094 行 | 保留主题变量和通用组件。将服务配置、工作台、构建目录、参数、历史与详情按业务分别维护，样式随模块组织。 | 窄窗口、两套主题、键盘操作、预设临时改参和关闭确认保持可用。 |
| 0.3 至 0.5 扩展业务时 | [engine.ts](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/engine.ts#L790) 978 行，多个模块共用[协议入口](../../../packages/protocol/src/index.ts) | 按业务拆出命令处理与字段校验，统一保留队列、事务、权限和生命周期控制。渲染层继续只使用[预加载接口](../../../apps/desktop/src/preload/index.ts)。 | 非法参数在执行前被拒绝，旧任务不能覆盖新范围。读取、模型请求、外发和构建分别授权。 |

### 编排能力的技术可行性

现有桌面端、SQLite 和只读连接器可复用。主要新增工作在于记录各步骤依赖、按节点授权、追踪证据版本和中断恢复。优先用固定模板和模拟材料验证这些能力，再做自由编辑的画布。

| 边界 | 当前依据 | 建议新增的能力 |
| --- | --- | --- |
| 任务与执行 | 现有 [Task](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/packages/protocol/src/index.ts#L226) 和 [Run](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/packages/protocol/src/index.ts#L271) 围绕单个 GitLab 或禅道检查任务设计。[入队逻辑](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/engine.ts#L285)会合并同一任务的并发请求。 | 单独记录计划版本、节点、依赖、每次执行和产物引用。编排器解析依赖，不占用检查队列等待子任务。普通检查继续共用原有限流。复用结果前核对账号、资源、版本和有效时间。 |
| 模型与工具 | [计划模式](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/model-api.ts#L20)生成文本，[本地 Codex](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/codex.ts#L136)拒绝交互式工具请求。 | 由引擎校验模型提出的步骤，按已授权的工具清单调用连接器，再将允许传递的字段交给下一节点。沿用对话隔离，编排权限与普通聊天分开。 |
| 权限与审计 | [主进程](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/desktop/src/main/index.ts#L473)已有构建确认，[引擎](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/engine.ts#L790)负责运行时命令校验。 | 每次调用核对计划版本、节点、服务账号、资源、动作和有效期。记录授权人、使用时间、执行结果与撤销事件，排除凭据和原始响应。 |
| 验证与恢复 | [本地存储](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/store.ts#L54)具备迁移前备份和事务机制。 | 在同一事务中保存节点结果、证据引用和后续状态。每次尝试有独立编号。重启后区分可安全重查、需要本人核实和已完成，禁止旧结果覆盖新版本。 |

**建议怎样衡量效果**　0.2 复查漏提醒、误已读、重复提醒次数和历史读取耗时。0.3 对照跨仓库需求记录找全材料需要切换多少次页面。0.4 和 0.5 观察整理日报用时、人工修正和规则误报。0.6 与 0.7 对比人工核验结果，分别统计错误判为通过、证据不足、重复执行的节点、人工接管原因和每次运行成本。建立基线后再确定目标。
