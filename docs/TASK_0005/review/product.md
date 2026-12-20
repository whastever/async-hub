# Orbit 0.1.8 产品评审

[TASK_0005 目录](../../TASK_0005.md) · [八项问题](#当前问题与改进顺序) · [复现与测量](baseline.md) · [迭代路线](roadmap.md)

> 评分和问题针对 2026-12-20 评审的 0.1.8。带行号的代码链接指向当时的 `f9de8f0`。两项 P1 的处理结果见 [0.2 执行过程](../versions/0.2-desk.md#执行过程)。

**综合评价 7.5/10，建议把 Orbit 的主线定为个人研发工作台。** 现有的后台检查和构建预设已能减少重复操作。优先修复审核漏提醒和跨来源误标已读。后续重点建设需求工作区和智能体编排。前者把仓库、缺陷、构建和资料组织起来，后者把一个目标拆成可执行、可核验、可组合的任务，并说明最终结论依据什么。

## 当前评价

作为个人工具，Orbit 已经值得常驻。它能替用户持续检查多个系统，保留最近成功结果，并复用 Jenkins 参数。现阶段仍建议保留 GitLab 的审核提醒，直至多范围任务能可靠识别新增审核关系。

| 维度 | 评价 | 主要依据 |
| --- | ---: | --- |
| 实用价值 | 9/10 | 多仓库检查、缺陷跟踪和分组构建预设能减少重复操作 |
| 产品定位 | 8/10 | 研发工作场景明确，跨模块还缺少共同的需求入口 |
| 界面设计 | 8/10 | 侧栏、列表、抽屉和主题统一，建议保留现有视觉风格 |
| 操作体验 | 7/10 | 任务向导、原单跳转和异常重试顺手，待办检索与批量操作还需改进 |
| 自动化能力 | 7/10 | 已有调度、补查和失败保护，缺少跨来源的条件与动作 |
| AI 融合 | 5/10 | 对话功能完整，评审、排障和汇报仍需手动准备材料 |
| 工程质量 | 7.6/10 | 进程和权限边界清楚，页面职责集中，历史查询成本随数据量增长 |
| 长期使用 | 7/10 | 已能保留配置和历史，还需完善恢复、诊断与分发 |

各维度用于说明取舍，综合分是结合日常使用价值和漏事风险给出的主观判断。工程分按[七项评分](baseline.md#工程评分)折算。

### 已有能力与应保留的行为

| 模块 | 现有价值与边界 |
| --- | --- |
| [GitLab 与禅道](../../../README.md#第一次使用) | 多范围 MR 查询、按指派或需求筛选 Bug。试查不写基准，首次完整检查静默，后续按完整结果比较，失败保留最近成功清单。 |
| [任务引擎](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/engine.ts#L190) | 关窗留在托盘，退出停止。手动、定时、补查共用队列，同一任务不并发，不同任务最多三个并行。暂停期间不累计补查。 |
| [Jenkins](../../../README.md#jenkins-构建管理) | 已有原生视图、收藏、分组预设、参数复核、提交确认、历史与跟踪。确认后只提交一次，结果不明时不自动重发。 |
| [钉钉与 Telegram](../../../README.md#钉钉消息) | 已有多账号接收、未读恢复、私聊与 @我、按机器人授权转发和确认回复。Orbit 手动已读只影响本机。 |
| [模型与对话](../../TASK_0002.md) | 已有多供应商、本地 Codex 接入、附件、分支、项目分组、搜索和归档。用户明确选择接收方和材料，模型无权自行读取业务服务或执行命令。 |
| [本地数据](../../../README.md#数据与权限) | 凭据由系统保护，迁移前备份。现有 JSON 导出覆盖任务、连接和通知偏好，换机时需要重新绑定认证。 |

## 当前问题与改进顺序

P1 表示容易让用户漏掉工作，建议优先修复。P2 表示影响判断、效率或长期使用。P3 表示维护成本。表内区分已复现行为、产品取舍和潜在风险。

| 优先级 | 现象与证据 | 影响与建议 |
| --- | --- | --- |
| P1 | **已有 MR 后来指定我审核，未产生动态。** 同时勾选项目和指定我审核，第二轮已识别审核关系，提交没变，动态仍为 0。单独订阅审核时能提醒。[读取范围](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/reader.ts#L391) · [变化比较](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/engine.ts#L79) | 可能错过审核。0.2 分别保存审核和指派的命中原因，比较关系变化，合并同一次变化的提醒。 |
| P1 | **筛选后的全部已读扩大到其他来源。** 实测只显示一条 GitLab 动态，点击后，隐藏的禅道动态也变成已读。钉钉分类按钮有相同调用方式，后者仅核对源码。[动态入口](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/desktop/src/renderer/main.tsx#L899) · [钉钉入口](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/desktop/src/renderer/messages.tsx#L22) · [批量写入](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/store.ts#L661) | 未查看的内容失去未读提示。0.2 默认处理当前筛选，另设明确的全局操作。 |
| P2 | **首页看得见，搜索找不到。** 首次同步已有 `!42`，搜索同一编号返回任务 0、动态 0。当前搜索只覆盖任务与变化记录。[搜索范围](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/desktop/src/renderer/main.tsx#L658) | 属于搜索范围缺口。0.2 搜索当前清单，0.3 再加入需求、分支、构建和资料。 |
| P2 | **待处理缺少责任和优先级。** 模拟清单中 P4 排在 P1 前，草稿 MR、项目关注和指定审核混排。[汇总规则](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/store.ts#L667) · [现有用例](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/tests/engine.test.ts#L242) | 当前符合开放事项汇总规则。建议保留全部关注清单，把需要本人处理的事项分出来。 |
| P2 | **独立任务可能重复提醒。** 模拟同一 MR 命中四个任务，SHA 更新后四个任务各产生一次动态和一次通知请求。[任务级比较](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/engine.ts#L416) | 多范围单任务已经去重。0.2 在通知层合并跨任务的同一事件，保留各任务执行历史。 |
| P2 | **Jenkins 环境识别依赖命名。** 本地函数检查中 `product-web-test` 触发额外生产确认，`order-live` 和参数 `PRD` 未触发。列表与提交判断也有差异。[列表环境](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/desktop/src/renderer/builds.tsx#L52) · [生产判断](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/packages/protocol/src/build.ts#L150) | 名称只能提供线索。建议支持实例、任务和参数的显式环境映射。现有原生提交确认仍然保留。 |
| P2 | **历史数据每次整批读取。** 模拟 39,600 条执行记录时，窗口获取状态的中位耗时为 160.1 毫秒。[快照查询](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/store.ts#L693) · [托盘刷新](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/desktop/src/main/index.ts#L130) | 前端已经分页，查询与传输成本仍随总记录数增加。0.2 先拆摘要、列表、详情查询。 |
| P3 | **页面和引擎入口职责集中。** [主页面](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/desktop/src/renderer/main.tsx#L215)同时管理导航、筛选、弹层和同步，[引擎](https://github.com/whastever/async-hub/blob/f9de8f06d2f87498e30620e1353b81ed8b92c7fe7bc1bb6399ed240131940095/apps/engine/src/engine.ts#L790)接收多个业务域的请求。 | 继续增加功能会扩大回归范围。随各版功能拆分模块，保留现有 Electron、React、Node.js 和 SQLite 技术选型。 |

**0.1.8 的临时安排**　将「指定我审核」单独建为任务，先执行一次建立基准。项目或群组关注任务可以静音，减少同一提交的重复通知。「指派给我」如需独立提醒，也可单独建立。筛选动态后，优先逐条标为已读。
