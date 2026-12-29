# 本轮如何验证

[评审首页](../TASK_0006.md) · [7 步截图](walkthrough.md) · [可复制复现片段](reproduce.md) · [性能数值](engineering.md#r7-编排索引随全部历史增长)

**2026-12-20，Orbit 0.7.0，基线 `69fefd0`。** 本轮仅做评估与文档。没有向日常使用的配置、数据库和服务写入数据。下述结果用于证明具体路径存在或不成立，不代表线上发生频率。

## 环境和证据等级

| 方法 | 操作 | 能支持的判断 |
| --- | --- | --- |
| 隐藏桌面实测 | macOS，Node 22.23.2。用 `diff -qr` 核对临时副本中 apps、packages、scripts，`diff -q` 核对 package.json，评审开始时相同。沿用临时构建，用 [desktopTest](../../scripts/desktop-test.mjs) 另开空白配置和凭据替身 | 本次真实页面的入口、数字、控件和搜索结果。非打包版本。7 张图逐张检查，结束时关闭窗口、清理临时配置，未捕获页面异常 |
| 引擎或函数实测 | `node --import tsx` 运行临时样例，复用 [flowFixture](../../tests/flow/flow-fixture.ts) 的 SQLite 内存库、时钟与通知替身。使用自造 MR、任务和构建 | 证明数据转换、工作区查询、引擎状态和回调。提醒请求数不等于操作系统展示数 |
| 代码推演 | 核对当前渲染层、引擎与共享协议。多条试跑的首页位置由实测摘要和相同筛选表达式计算 | 不宣称对应的每种列表状态都已在桌面逐项点击 |
| 先前记录 | [0.2–0.7 实施及历史验证](../TASK_0005/verification.md#分版本验证) | 说明能力沿革，不计入本轮执行次数 |

使用 `git rev-parse HEAD` 定位代码，正文行号链接固定到该提交。产品评价以该版本的业务行为为准，未包含同期品牌视觉调整。

## 上一轮关键案例

| 输入 | 本轮输出 |
| --- | --- |
| [compare](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/engine.ts#L86) 对照同一 MR 的初次、增派审核、重复检查 | 首次 0 条、随后 1 条“新增审核”、再查 0 条 |
| 写入 GitLab 和禅道变化，取当前最大行号，再插入一条 GitLab 变化。调用 `readScope(1, 上限)` | 三条的已读值按写入顺序为真、假、假 |
| [prepareNotices](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/notices.ts#L29) 对 4 个任务提供同账号、同对象、同一新提交 | 1 次待投递、3 次已合并 |
| [detectEnvironment](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/packages/protocol/src/build.ts#L179) 分别传入 product-web-test、order-live、普通 Job 搭配 ENV=PRD | TEST、PROD、PROD。没有提交 Jenkins 构建 |

## 待办和提醒

- **R1**　通过 `putBuild` 写入一个失败构建，`follow` 设次日到期。另一个 Job 分别追加 0、99、100 次成功构建。时间前推一天加 3 秒，执行两次 `engine.tick()`。通知请求依次为 1、1、0，提醒标记均为真。最后一组原构建仍可查，修改跟进被拒绝。[完整对照](actions.md#r1-构建提醒滚出历史窗口)
- **R4**　启动单仓正式计划，暂不提交材料。每隔模拟 1 分钟完成一次 `C.web` 分支试跑，共 4 次。每次构建通过，整体待验证，已结束，待处理节点 0。按[工作台代码](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/desktop/src/renderer/flow-pages.tsx#L263)计算命中 5 次运行，前 4 条没有仍待 3 项举证的正式运行。在无其他单据的该样例里，“今日重点”返回空列表。
- **R4 超期**　单仓计划设置 1 分钟期限，用 `supply` 提供有效记录。报告通过、待确认。前推 61 秒，执行引擎检查。签收返回“报告已变化、超期或不可签收”，取消返回“本次执行已结束”，重跑提示授权已过期。基于原运行重建 v2，复用数 0，重新举证并签收。索引仍含 v1 待确认和 v2 已结束。
- **R5**　真实桌面用内置“合并前检查 · 示例”创建一次运行。回首页和全局搜索，见[第 6、7 步](walkthrough.md#6-返回工作台)。引擎读回 1 个计划、1 次运行。搜索分类“全部”输入“合并前检查”返回 0。

## 要求与范围

- **R2**　[示例原文](coverage.md#r2-草稿转换会遗漏条件)经 `parseSeed → taskSeed.parse → releasePlan`，补齐两仓、产品和需求编号。预览问题 0，按计划提交人工合格样例，报告通过、待确认。报告正文只含第二条必填要求。另取“需核对全部明细”重复 572 次再加“最后确认付款状态”，4,012 个字符保存在草稿中，生成节点的检查文本为 4,000 个字符，计划没有尾句。
- **R3**　将 [seedPlan](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/desktop/src/renderer/flow-editor.tsx#L34) 函数原样提取到临时 TypeScript 样例，保留函数体并调用项目原有 `newSubject`、`releasePlan` 和 `inspectPlan`。以一个需求、同一仓库、相同目标分支、两个不同的提交各执行一次正序与倒序输入。每次只有首个提交入选。该项未通过桌面绑定真实 MR。
- **R8**　以 `workSave` 保存合成需求，为单仓计划举证并签收。仅修改关联成员后，结果仍为已结束、通过、已签收。把需求编号从 5635 改至 5636 后，原运行暂停，当前报告和签收清空，保留失效说明。

## 组合验收对照

| 场景 | 操作及结果 |
| --- | --- |
| 构建成功但版本不符 | Web、H5 的人工原始检查都通过，给 `C.h5` 提供旧版本。组合判为不通过，例外节点为 `E`。具名接受例外后仍是不通过，构建角色反馈显示节点通过。只重查 `C.h5`，它与 `E`、`F` 各增加一次尝试，整体验收通过，历史保留旧结论 |
| 两端实测都成功但规则不一致 | 复用[双端夹具](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/tests/composition.test.ts#L33)中的构造方法。Web 举证必填，H5 非必填。两个单端通过，整体不通过。只变更 H5 版本，预览仅复用 `S.web`，影响范围为 `A、S.h5、E、F`。补齐一致证据后通过 |

## 智能体与技能

- **R6**　分别调用 4 个内置角色的 `flowTrial`，工具为人工举证。输入均是同一条 `web/test #12` 构建成功记录，本机判断均通过。将 MR 评审 v1 用于 GitLab 时解析为“证据核对、MR 评审”，用于 Jenkins 提示不适用。
- 单仓正式检查通过签收后有 6 条节点反馈。第 99 和第 100 次构建分支试跑后，`flowFeedback` 分别返回 6 与 0 条。按原运行 ID 读取 `flowUse` 仍有 6 条。由[查询窗口](https://github.com/whastever/async-hub/blob/69fefd0c718e40569102580cc6f485ebbe7136cd6dded29ccad88e31c248d42d/apps/engine/src/store.ts#L711)导致，记录没有被删除。
- 调用 `matchesFor` 对照内置代码评审和一个能力相同、有 1 条合成通过反馈的自定义角色，默认分工排在前面。只核实推荐依据，不把合成样例当作角色实际表现。

## 规模测量

单仓人工检查通过并签收，保留 1 个计划。使用 `Store.putRecord` 复制已结束的 `flowSummary`，每条更换 UUID 和时间，依次补至 100、1,000、5,000、10,000 条。没有复制报告正文。每档执行 `flowIndex` 和 `engine.tick()`，各预热 2 次，取之后 9 次的中位数，用 `Buffer.byteLength(JSON.stringify(index))` 单独计字节。[结果与限制](engineering.md#r7-编排索引随全部历史增长)

同一内存库调用 `export`，返回字段为 `version、connections、tasks、alerts`。未做实际换机恢复。

## 未覆盖范围

没有连接真实 GitLab、禅道、Jenkins、钉钉、Telegram、付费模型或系统钥匙串。未做系统通知到达率、真实网络与部署兼容、桌面长稳、安装包升级、Windows、完整无障碍或恢复演练。未运行全量业务测试，未修改业务实现。
