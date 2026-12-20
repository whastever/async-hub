# 产品复评与上一轮建议对照

[评审首页](../TASK_0006.md) · [0.1.8 原评审](../TASK_0005/review/product.md) · [上一轮 15 个方向](../TASK_0005/review/roadmap.md#新增功能索引) · [新路线](roadmap.md)

**Orbit 已经能把“发现变更、组织材料、执行检查、说明结论”串起来。** 适合维护多仓库、同时跟进代码评审和提测的个人开发者。主要风险发生在模块之间，尤其是从原对话到计划、从需求到目标提交、从运行到待办的三次交接。

## 使用判断

| 用途 | 当前建议 | 判断依据 |
| --- | --- | --- |
| 日常查 MR、Bug 和构建 | 推荐常驻，重要的跨日失败提醒保留一条独立备忘 | 审核变化与跨任务去重有改善，[历史窗口仍会影响提醒](actions.md#r1-构建提醒滚出历史窗口) |
| 组织需求、排障和日报 | 推荐作为本机材料整理工具 | 已能关联项目、原单和草稿。个人贡献、工时、验收范围需要本人核实 |
| 跨仓库提测与跨端核对 | 推荐作为本人决策的依据之一 | 版本差异、必填不一致能被识别。生成计划后还须[核对原始范围](coverage.md) |
| 无人值守的放行或团队审批 | 暂缓 | 结论依赖已选证据，签收在个人本机完成。当前编排无合并、发布或代替团队审批的能力 |
| 换机或长期归档 | 有条件使用 | 配置导出只覆盖少量对象。建议先做[资产清单和试恢复](engineering.md#r9-配置导出不足以恢复工作成果) |

## 评分怎么变化

整体从 **7.5/10 调整为 8/10**。沿用上轮个人开发者视角，综合分是对使用价值和风险的判断。各维度用于解释变化，未做用户调研或等权平均。工程分另用固定权重计算。

| 维度 | 0.1.8 | 0.7.0 | 理由 |
| --- | ---: | ---: | --- |
| 实用价值 | 9 | 9 | 工作区和组合验收减少来回找材料的需要，待办可靠性仍限制依赖程度 |
| 产品定位 | 8 | 9 | 一条需求能承载仓库、变更、构建、工作计划和历史报告 |
| 界面设计 | 8 | 8 | 管理入口完整，运行图和编辑图相互对应。小比例画布阅读与首页空态仍需改善 |
| 操作体验 | 7 | 7 | 单个节点操作清楚，跨入口找回和处理过期运行仍费力 |
| 自动化能力 | 7 | 8 | 六类规则、模板、局部复查已能配合，变更到补验仍需本人组织 |
| AI 融合 | 5 | 7 | 从独立聊天扩展到选材、任务草稿和可复核节点。真实模型输出质量本轮未评 |
| 工程质量 | 7.6 | 7.1 | [工程评分](engineering.md)对新增的跨模块遗漏扣分，不能据此推定原模块退化 |
| 长期使用 | 7 | 6 | 新增本机资产多于可迁移范围，历史试跑会影响待办和反馈 |

## 上一轮八个问题

| 0.1.8 问题 | 复评 | 当前证据与剩余边界 |
| --- | --- | --- |
| 混合范围漏掉新增审核 | 原案例改善 | [比较逻辑](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/engine.ts#L109)在相同提交下返回“新增审核”，重复比较为 0。旧快照缺字段仍需先建立明确基准 |
| 筛选已读影响其他来源 | 原案例改善 | [来源与行号上限](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/store.ts#L723)仅改了当时的 GitLab 项，禅道及后到项仍未读。[钉钉](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/desktop/src/renderer/messages.tsx#L38)按分类传 ID，后者本轮只读源码 |
| 清单可见但搜索不到 | 原场景已覆盖 | [清单搜索](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/desktop/src/renderer/main.tsx#L739)包含单号。新增的编排对象仍有[检索缺口](walkthrough.md#7-搜索合并前检查) |
| 责任与优先级混排 | 部分解决 | [筛选与排序](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/desktop/src/renderer/desk.tsx#L37)已区分责任、置顶和暂缓，跨来源的动作仍分开 |
| 多个任务重复通知 | 原案例改善 | [通知准备](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/notices.ts#L29)对同账号、同对象、同次新提交留下 1 次待投递、3 次合并 |
| Jenkins 环境误判 | 原案例改善 | [环境函数](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/packages/protocol/src/build.ts#L179)将 `product-web-test` 识别为 TEST，将 `order-live` 和 PRD 参数识别为 PROD。生产仍需明确确认 |
| 历史整批读取 | 监控路径已优化 | [监控快照](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/store.ts#L903)与[历史分页](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/store.ts#L771)已分离。新的编排摘要随历史增长，见[本轮实测](engineering.md#r7-编排索引随全部历史增长) |
| 页面与引擎入口集中 | 部分解决 | 工作区、助手、规则、编排已独立分文件，运行状态与下一步判断仍跨多处维护 |

## 十五个方向的去留

下表按上轮编号追踪。已有功能依据当前源码和使用说明，未逐个重跑所有模块。右列属于下一轮产品建议。

| 方向 | 0.7.0 已有 | 下一步取舍 |
| --- | --- | --- |
| 01 需求工作区 | [本机关联与同步](../../README.md#研发工作区) | 加交付清单和自上次验收后的范围变化 |
| 02 个人待办 | [责任、等待、暂缓](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/desktop/src/renderer/workspace.tsx#L683) | 先保住到期动作，再统一编排与今日重点 |
| 03 研发 AI 助手 | [MR、Bug、构建排障及进度](../../README.md#研发助手) | 建议逐条标出证据、推断和还缺什么 |
| 04 日报与周报 | [本机草稿与增量](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/brief.ts#L468) | 带入本人已确认的补验、退回和签收，机器动作单列 |
| 05 GitLab 深度集成 | [审核、讨论、差异和流水线](../TASK_0005/versions/0.3-workspace.md#执行过程) | 多 MR 范围确认，签收前可复查讨论与审批 |
| 06 Jenkins 构建 | [预设、参数核对、环境与历史](../../README.md#jenkins-构建管理) | 关联失败与后续成功构建，需核对版本、Job、环境后再建议关闭跟进 |
| 07 多仓库工作区 | [本地检查、目录和服务](../../README.md#研发工作区) | 一次展示本机提交、审核提交、构建提交的差异和时间 |
| 08 自动化规则 | [六类规则、模拟、执行记录](../../README.md#自动化) | 给出“为什么没有提醒”，支持从变更生成待复查建议 |
| 09 禅道任务管理 | [只读同步及本机跟进](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/workspace.ts#L47) | 标出来源时间和逾期责任，区分当前任务与历史状态 |
| 10 服务健康 | [服务及通知记录](../../README.md#工作台和任务概览) | 展开某个账号异常影响的需求、任务和待验收节点 |
| 11 快捷操作 | [命令面板和可选快捷键](../../README.md#自动化) | 支持按计划、运行、角色、技能和模板名称定位 |
| 12 备份恢复 | [配置 JSON、迁移前保护](../../README.md#数据与权限) | 完整的选择性迁移和恢复演练仍待交付，提前做清单 |
| 13 项目知识库 | [需求资料、链接和对话](../../README.md#研发工作区) | 把已确认的差异依据绑定适用版本，先不做独立知识平台 |
| 14 个人统计 | [待审、构建和缺陷等本机统计](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/brief.ts#L365) | 增加待补证时长、重查原因和样本范围，不做个人产出排名 |
| 15 智能体编排 | [角色、部分技能、画布、子流程、验收与回放](../../README.md#智能体编排) | 优先补齐要求映射、角色样例和反馈可比性 |

**周边能力保持克制。** [钉钉](../../README.md#钉钉消息)与 [Telegram](../../README.md#telegram-bot)继续承担消息入口。建议增加“手动关联到已有需求”，默认只记来源与本人备注，不长期保存消息正文。对话继续复用已有[供应商与模型设置](../../README.md#模型与集成)。未验证真实监听、外发和模型效果。
