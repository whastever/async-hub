# TASK_0007 · 操作手册交付记录

[任务总览](../TASK_0007.md) · [功能和验收节点](milestones.md) · [手册首页](../operation%20manual/README.md)

## 01 · 读者与维护范围

在 `3bf05f0` 汇总七版验收后开始编写。手册按「我要做什么」组织。以 1.0.0 中文桌面版为基准，保留 Markdown 分章，HTML 由同一套章节生成，版本交付记录与用户操作分开。

按导航与监控、研发与构建、自动化与消息、模型与对话、智能体与画布、运行与签收、迁移与运维分批核对。每组检查按钮、输入、完成标志、容易混淆的状态和失败后的恢复路径。截图使用隔离样例，禁止从个人日常实例采集。真实服务和支持平台范围沿用[交付记录](1.0/platforms.md)。

## 02 · 图示核验和操作反馈

先用 `guide-start guide-task guide-tour guide-settings guide-history` 取得 17 张隔离界面图。核对发现配置规则和备份页面的复选框挤掉说明，已修复并补上尺寸断言，见 [1.0 节点 18](1.0/verification.md#18--备份与审核选项可读性)。日常验证和维护配图共用脚本，只接受本轮隐藏窗口，不读取真实账号。选择配图后与对应章节一并纳入版本。

## 03 · 编排与签收配图

在已有业务断言处增加显式采集点。隔离桌面通过 `071-history 074-home 08-merge 08-delivery 08-search 08-notice 08-assets 09-source 09-suggest 09-trials 09-feedback 09-compare 09-upgrade 09-reuse 09-trace 09-recheck 09-exception 09-groups 10-fields 10-update` 的界面复核。仅启用 `--manual` 时输出。模型和构建证据取自本机回环示例。`072-draft` 捕获到保存后立即转换超长草稿的时序问题，单独修正。

## 04 · 启动、导航与首次演练

写入 [01 启动与菜单](../operation%20manual/01-start.md)和[02 本机示例](../operation%20manual/02-example.md)。在 `ca337ca` 构建上以 `node --import tsx scripts/next-smoke.mjs --manual guide-example` 从空库实际点击仅检查、预览、启动，提交和复核三项证据，核对等待依赖、交接四个字段、进度 100%、通过及签收人。未接入企业服务。8 张图和 12 个手册相对链接检查通过，补齐 [节点 18–20](milestones.md#10) 的提交对照。

## 05 · 工作台与监控

补充[工作台与个人待办](../operation%20manual/03-desk.md)、[服务认证与定时检查](../operation%20manual/04-monitors.md)。按工作台聚合、监控编辑器和协议校验核对提醒计数、失败构建跟进窗口、连接引用、查询计划、试查与基准的区别。图取自本轮隔离桌面。累计 5 个页面、25 个相对链接、16 张图片校验通过。

## 06 · 提醒与研发工作区

新增[提醒时间线](../operation%20manual/05-notices.md)、[需求和关联](../operation%20manual/06-workspace.md)、[报告与研发统计](../operation%20manual/07-assistant.md)。按 notices、reminders、delivery、workspace、activity 和 brief 核对状态转移、人工归属、统计分母与材料外发。隔离执行 `node --import tsx scripts/next-smoke.mjs --manual guide-work` 通过，核实编辑关联、查看统计及两种空白服务表单，无真实连接。手册累计 8 页、45 处相对链接、27 张图片通过检查。

## 07 · Jenkins 构建

[构建操作](../operation%20manual/08-jenkins.md)按测试预设、环境映射、核对页、状态判断和版本排障展开。新增 `guide-build`，修正初始化时误传新账号 ID 后，隐藏窗口连接回环 Jenkins，通过目录、三类字段、保存预设、重开回填、临时选择 prod、提交禁用和返回保值断言。模拟服务收到的全部请求均为 GET，未提交构建。手册累计 9 页、54 个链接、33 张图校验通过。

## 08 · 自动化与通知偏好

新增[自动化](../operation%20manual/09-automation.md)，按规则输入、事件判断和主进程服务核对模板触发与跳过、模拟和启用、私聊授权、本地脚本与端口检查。补充[通知时段配图](../operation%20manual/05-notices.md)并删除无代码依据的冷却描述。隐藏执行 `guide-receivers` 通过，临时引用未配置任何接收类型，确认无 DWS 监听状态。未启动项目服务、注册系统快捷键或发送通知。累计 10 页、62 个链接、37 张图。

## 09 · 钉钉和 Telegram

编写[钉钉接收](../operation%20manual/10-messages.md)和[Telegram 交互](../operation%20manual/11-telegram.md)。根据收件模块、转发队列、命令处理和机器人模型绑定代码核对静默恢复、已读范围、引用过期、群聊确认与停止条件。采用 `guide-receivers` 的停用账号和 `guide-work` 空白表单，不含真实会话、令牌或配对命令。未在企业账号实发、实收。累计 12 页、71 个链接、40 张图。

## 10 · 模型与对话

完成[供应商配置](../operation%20manual/12-models.md)、[项目对话和计划转入](../operation%20manual/13-chat.md)。新增隐藏用例 `guide-chat`，回环接口验证获取目录、加入一个模型、设置显示名、保存、检查目录、项目内计划、原文六段、两项验收及落库。实测检查目录期间未发生生成请求，全程唯一一次生成使用本机演示模型。核对草稿保存后编排未被创建。未连接真实供应商、Codex 登录或计费接口。累计 14 页、83 个链接、46 张图。

## 11 · 智能体与 Skill

补充[角色分工与反馈](../operation%20manual/14-agents.md)和[技能依赖及升级](../operation%20manual/15-skills.md)。新增隐藏 `guide-roles` ，从空库创建退款复核人、导入同文技能、选择跨端对照作为直接前置，并回读三级依赖路径。挂载后由技能检索执行者并拖入空白画布，验证技能初始未选、手动勾选可展开依赖、角色只挂一个根技能且没有运行记录。对照、试运行、反馈与升级沿用本轮 `09-compare 09-trials 09-feedback 09-upgrade` 实测图。累计 16 页、96 个链接、55 张图。

## 12 · 任务拆解与自由画布

完成[任务拆解](../operation%20manual/16-planning.md)与[连线和交接](../operation%20manual/17-canvas.md)。沿用草稿、采纳及发送前预览的实测图片。对正文 JSON 执行 `readSuggestions` 和 `reviewSuggestions`，验证有必需主任务时没有检查项，只有参考任务时会提示缺口。隐藏用例 `guide-canvas` 从空白画布批量生成三项，按两条线分别交接事实和判断，反向连线被拒绝。检查通过后保存，回读直接依赖和映射各两项，运行数为零。补拍预算区。累计 18 页、114 个链接、65 张图。

## 13 · 提测范围与取证授权

新增[提测和授权](../operation%20manual/18-release.md)。补录 `08-merge` 的范围、主目标和共享构建三步，隐藏复跑通过。保存后读取两项审核、一项构建、无范围缺口、无运行。沿用 `09-groups` 本地演示的部分选中界面，对照权限分组实现核对按组同意、补授权和失败日志的边界。累计 19 页、123 个链接、69 张图。

## 14 · 人工举证、错版补验和签收

补充[节点状态与举证](../operation%20manual/19-run.md)和[组合验收与回放](../operation%20manual/20-verify.md)。新增 `guide-evidence` 隐藏桌面用例，验证暂停与继续、实际填写三个表单、构建 #8 单项通过而版本不匹配、只重跑 #9 后报告通过。逐字段对照审核和缺陷节点未变，构建保留两次尝试，#43 仍提示待验证。回放前后两份结论一致，回放不改本轮报告。补录 `09-trace 09-recheck` 的下游影响与复查恢复画面。回环服务返回失败时阻止签收且原报告不变，恢复成功后再次确认并读取具名签收，全程复查只 GET、不取控制台日志。沿用 `09-reuse 09-exception` 配图。累计 21 页、146 个链接、81 张图。
