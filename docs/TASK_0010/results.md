# TASK_0010 · 2026-12-22 场景结果

[任务总览](../TASK_0010.md) · [任务状态](tasks.md) · [逐项操作、判据和实测命令](acceptance.md) · [原始基线](../TASK_0009/acceptance.md)

本表汇总阶段 5 的原记录和从 6A-0 到 T8.6 的逐项验收。78 个主场景中，55 项通过列明的本机或替身验证，21 项仅部分范围通过，2 项安装包场景受阻。表中「限域」表示部分目标尚未验证或受阻。每行末列可回查分项依据，分项通过不代表全部平台通过。复验时先读对应记录中的样本、限制和历史失败，再用所列命令复核受影响路径。

## 样本和运行范围

- **原 MR 样本**　沿用 [MR !42 的 S1、S2 与折叠变体](../TASK_0009/acceptance.md#首个交付样例)。本次 [S1 固定回放](acceptance.md#task8-4) 完成 4/4，引用正确 3/3。历史真实生成只见原记录。另在临时文件和回环服务中分别复核补丁、委派与事件。缺少 L3，未完成[原三段联合演练](../TASK_0009/acceptance.md#最终端到端演练)的真实隔离测试。
- **新画布样本**　按[消息中心演练](../operation%20manual/13-chat.md#消息中心演练)逐项确认推送、补偿、提示文案和根任务。单库 4 次开始、复核、根签收、交付 V1 并提取模板见 [T6.6](acceptance.md#task6-6)。找回原话、变更传播、V1.1、协作和迁移另以独立夹具核验。D1 识别 4/4，负例组保留一次误采纳、一次纠正、一项失败及一项缺测。未将多套夹具当作一次连续实机演练。
- **本机**　macOS arm64、Node.js 22.23.2，使用当前工作树、隔离 SQLite、临时文件、隐藏 Electron 实例。桌面验证覆盖开发构建，未实测签名安装包、系统钥匙串、真实通知或物理断电。回环模型、离线评审、模拟时钟和私聊发送替身仅证明对应输入与状态。真实账号、企业服务、Telegram、外部模型和账单未联调。需获准后使用专用账号与相同样本独立复验，记录实际接收方和费用。
- **Windows**　延续暂不实测的范围。取得独立环境后，先以同一临时资料复验画布、停用、备份与旧流程，再核对安装及平台组件。Linux 来宾不能代替任一宿主桌面验收。
- **L3**　macOS 和 Windows 均未开放。T5.7、T5.8、T5.12 仍受阻。按 [EXP-06 复验条件](../TASK_0009/experiments.md#exp06-retest)取得获准组件和测试环境，逐宿主验证安装、隔离、回收与撤权，重验 A10、A34、A35、A42～A54 及 T7.5 所需的自动测试。此前保留人工补验和拒绝命令路径。

## 主场景

| 场景 | 结果 | 本次核实与限制 | 任务证据 |
| --- | --- | --- | --- |
| A01 兼容与迁移 | 通过 | 旧对话与计划另存保留原件，同名资料按身份选取，备份回滚见 T8.5 | [T6.1](acceptance.md#task6-1) [T6.7](acceptance.md#task6-7) |
| A02 执行边界 | 通过 | 旧卡、过期或改换来源不能开始，跨画布重复预留被拒 | [T6.3](acceptance.md#task6-3) |
| A03 并发与费用 | 通过 | 共享额度在调度前预留，重复动作去重，缺价格单列 | [T7.2](acceptance.md#task7-2) |
| A04 只读评审 | 通过 | 原三入口和画布报告能回查对应运行，按只读范围验 | [T6.6](acceptance.md#task6-6) |
| A05 缺证与漂移 | 通过 | 独立验证绑定成果版，跨项旧证、缺证和缺签收均拦截 | [T6.12](acceptance.md#task6-12) |
| A06 暂停与恢复 | 通过 | 暂停、重启与人工接管保留代次，未知结果待核实 | [T6.3](acceptance.md#task6-3) |
| A07 技能来源 | 通过 | 正式路径固定技能版本，缺失时阻止沿用 | [T6.14](acceptance.md#task6-14) |
| A08 选择和停用 | 通过 | 预览后能力失效需重新核对，历史保留 | [T6.3](acceptance.md#task6-3) |
| A09 工具与补读 | 通过 | 讨论许可不授予执行工具，正式运行另行核准 | [T6.3](acceptance.md#task6-3) |
| A10 本地开发 | 限域 | 临时文件应用和索引回读通过，真实隔离测试受阻 | [T5.1](acceptance.md#stage5-results) [T5.2](acceptance.md#stage5-results) [T5.5](acceptance.md#stage5-results) [T5.4](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A11 知识隔离 | 通过 | 同名项目及父子范围隔离，来源撤销后旧预览不可用 | [T6.8](acceptance.md#task6-8) |
| A12 记忆生命周期 | 通过 | 旁支不自动写入长期依据，已删除来源不能靠摘要重新引入 | [T6.8](acceptance.md#task6-8) |
| A13 混合流程 | 通过 | 人工、规则、固定流程和离线评审逐项开始，独立流程对照保留 | [T6.1](acceptance.md#task6-1) [T6.2](acceptance.md#task6-2) [T6.3](acceptance.md#task6-3) [T6.14](acceptance.md#task6-14) [T6.6](acceptance.md#task6-6) |
| A14 局部重跑 | 通过 | 只重验实际依赖，独立签收及旧版可查 | [T6.2](acceptance.md#task6-2) [T6.4](acceptance.md#task6-4) [T6.14](acceptance.md#task6-14) [T6.6](acceptance.md#task6-6) |
| A15 委派与预算 | 通过 | 校验子项授权、共享额度和回环请求，改派保留历史账单 | [T7.1](acceptance.md#task7-1) [T7.2](acceptance.md#task7-2) [T7.4](acceptance.md#task7-4) |
| A16 并行与补证 | 限域 | 混合人工与回环回执逐项补证，补丁组合重验，L3 未测 | [T7.3](acceptance.md#task7-3) [T7.5](acceptance.md#task7-5) |
| A17 自动触发 | 通过 | 模拟无派发，定时或事件只建立草稿或建议，重投去重 | [T8.1](acceptance.md#task8-1) [T8.2](acceptance.md#task8-2) |
| A18 评估口径 | 通过 | 正式、讨论、试跑、探索、复用、调整、委派分组，拒绝与采纳重投计 1/2 | [T8.3](acceptance.md#task8-3) [补验](acceptance.md#task8-6) |
| A19 上线与停用 | 限域 | 本机加密迁移、只读查询和停用后旧流程通过，Windows 待测 | [T8.5](acceptance.md#task8-5) [T8.6](acceptance.md#task8-6) |
| A20 行动解析 | 通过 | 含糊、截断、参数越界和引用命令均不直接执行 | [T6.15](acceptance.md#task6-15) |
| A21 崩溃窗口 | 通过 | 预览重投、写入竞争和未结回执按原代次处理，未做物理断电 | [T6.3](acceptance.md#task6-3) |
| A22 模型能力 | 通过 | 回环接收方切换需重新确认，咨询未获得执行许可 | [T6.8](acceptance.md#task6-8) |
| A23 结果外发 | 通过 | 回环收包中排除项未出现，拒绝摘要无投递 | [T6.8](acceptance.md#task6-8) |
| A24 饱和调度 | 通过 | 等待决定不占执行槽，排队时重核上级额度 | [T6.3](acceptance.md#task6-3) [T7.2](acceptance.md#task7-2) |
| A25 关闭与恢复 | 通过 | 同库重启待核实动作不重发，未开始项保持等待 | [T6.16](acceptance.md#task6-16) [T7.2](acceptance.md#task7-2) |
| A26 角色流转 | 通过 | 路径副本仅带结构和版本，需重新指定目标与执行身份 | [T6.14](acceptance.md#task6-14) |
| A27 长上下文 | 通过 | 超长输入显示省略项，按实际发送片段记录依据 | [T6.8](acceptance.md#task6-8) |
| A28 计划与停止 | 通过 | 只采纳选中改动，在途变更先处理原尝试 | [T6.11](acceptance.md#task6-11) |
| A29 任务提醒 | 限域 | 站内推荐可暂缓、找回和定位，未实测操作系统通知点击 | [T6.16](acceptance.md#task6-16) [T6.13](acceptance.md#task6-13) |
| A30 质量样本 | 通过 | S1 评审回放与 D1 对话识别独立统计，缺测不补零 | [T8.3](acceptance.md#task8-3) [T8.4](acceptance.md#task8-4) |
| A31 技能兼容 | 通过 | 不兼容技能阻止沿用，未准入脚本保持关闭 | [T6.14](acceptance.md#task6-14) |
| A32 记忆传播 | 通过 | 受控引用失效保留断开提示，换机不恢复许可 | [T6.8](acceptance.md#task6-8) [恢复](acceptance.md#task8-5) |
| A33 补丁与冲突 | 限域 | 本机文件冲突、部分写入和回读通过，未做实际跨卷及硬断电 | [T5.1](acceptance.md#stage5-results) [T5.2](acceptance.md#stage5-results) |
| A34 平台隔离 | 限域 | 不满足隔离条件时拒绝启动，真实隔离受阻 | [T5.3](acceptance.md#stage5-results) [T5.4](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A35 测试有效性 | 限域 | 测试目标、依赖或选择集变更需重验，真实来宾待验 | [T5.5](acceptance.md#stage5-results) [T5.11](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) [T7.5](acceptance.md#task7-5) |
| A36 画布调试 | 通过 | 模拟副本的断点、单步和换值未改变正式验收 | [T6.1](acceptance.md#task6-1) [T6.11](acceptance.md#task6-11) [T6.5](acceptance.md#task6-5) |
| A37 动态失效 | 通过 | 按实际消费的字段和摘要传播失效，无关项证据及期限保留 | [T6.4](acceptance.md#task6-4) [T6.6](acceptance.md#task6-6) |
| A38 结论冲突 | 通过 | 必需子项冲突阻止父级通过，人工处理后重新核验 | [T7.3](acceptance.md#task7-3) [T7.4](acceptance.md#task7-4) |
| A39 自动复核 | 通过 | 模板、接收范围、有效期和投递额度变化转待处理，未自动签收 | [T8.2](acceptance.md#task8-2) |
| A40 跨模型对照 | 限域 | 同题固定回放、规则及错误对照通过，未作真实多模型对比 | [T8.4](acceptance.md#task8-4) [T8.6](acceptance.md#task8-6) |
| A41 容量与恢复 | 限域 | 真实超限文件和容量不足注入通过，未耗尽物理盘，未换机实测 | [T8.5](acceptance.md#task8-5) [T8.6](acceptance.md#task8-6) |
| A42 平台预检 | 限域 | 缺组件、错架构与过期证明均拦截，未安装真实组件 | [T5.3](acceptance.md#stage5-results) [T5.7](acceptance.md#stage5-results) [T5.8](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A43 输入与基线 | 限域 | 本机输入清单排除越界与重名，未传入真实来宾 | [T5.6](acceptance.md#stage5-results) [T5.9](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A44 离线依赖 | 限域 | 清单和离线依赖漂移检查通过，未构建来宾依赖包 | [T5.6](acceptance.md#stage5-results) [T5.9](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A45 macOS 安装包 | 受阻 | macOS 缺获准镜像和辅助程序，未测试签名安装及升级 | [T5.7](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A46 Windows 安装包 | 受阻 | 无 Windows 测试机，未测安装、Hyper-V 与回收 | [T5.8](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A47 许可与入口一致性 | 限域 | 独立、画布、协作及后台入口均受许可限制，真实 L3 关闭 | [T6.3](acceptance.md#task6-3) [T5.6](acceptance.md#stage5-results) [T5.4](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) [T7.5](acceptance.md#task7-5) [T8.2](acceptance.md#task8-2) |
| A48 文件与网络边界 | 限域 | 替身拒绝共享目录和异常通道，真实网络与文件探针受阻 | [T5.7](acceptance.md#stage5-results) [T5.8](acceptance.md#stage5-results) [T5.9](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A49 资源上限 | 限域 | 模拟超限阻止采纳，未实测资源强制约束 | [T5.10](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A50 进程与生命周期 | 限域 | 取消、超时及模拟休眠按状态清理，未实测来宾进程树 | [T5.10](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A51 崩溃与清理 | 限域 | 同库恢复不重发，清理失败冻结，未中断真实监督进程 | [T5.10](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A52 产物与外发 | 限域 | 伪造或截断回执拦截，回传只验发送替身 | [T5.11](acceptance.md#stage5-results) [T5.4](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A53 测试真实性 | 限域 | 零用例、缺报告和改版不能沿用通过，真实测试受阻 | [T5.5](acceptance.md#stage5-results) [T5.11](acceptance.md#stage5-results) [T5.4](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A54 能力撤销 | 限域 | 版本和授权漂移使旧许可失效，真实升级与撤权待验 | [T5.3](acceptance.md#stage5-results) [T5.12](acceptance.md#stage5-results) |
| A55 渐进式需求拆解 | 通过 | 选轮建需求、同名隔离、两级拆解和重复确认通过，远期缺口可保留 | [T6.1](acceptance.md#task6-1) [T6.7](acceptance.md#task6-7) [T6.18](acceptance.md#task6-18) [T6.2](acceptance.md#task6-2) [T6.15](acceptance.md#task6-15) [T6.16](acceptance.md#task6-16) |
| A56 节点独立上下文 | 通过 | 父级约束保留，未选兄弟问答和旁支私聊在回环收包中零命中 | [T6.18](acceptance.md#task6-18) [T6.8](acceptance.md#task6-8) [T7.1](acceptance.md#task7-1) |
| A57 历史位置恢复 | 通过 | 从原轮次继续或编辑提问，历史可读，旧窗恢复被拒 | [T6.21](acceptance.md#task6-21) [T6.9](acceptance.md#task6-9) [T6.10](acceptance.md#task6-10) [T6.19](acceptance.md#task6-19) [T6.16](acceptance.md#task6-16) [T6.20](acceptance.md#task6-20) [T8.4](acceptance.md#task8-4) [T8.5](acceptance.md#task8-5) |
| A58 探索分支 | 通过 | 两路探索分开，只采纳一侧结论，另一侧冲突拦截 | [T6.10](acceptance.md#task6-10) [T6.19](acceptance.md#task6-19) [T6.15](acceptance.md#task6-15) [T6.4](acceptance.md#task6-4) |
| A59 决策与成果采纳 | 通过 | 原话、决定和成果可追踪，替代已验版本需重验 | [T6.9](acceptance.md#task6-9) [T6.10](acceptance.md#task6-10) [T6.19](acceptance.md#task6-19) [T6.15](acceptance.md#task6-15) [T6.12](acceptance.md#task6-12) [T6.4](acceptance.md#task6-4) |
| A60 动态调整计划 | 通过 | 调整勾选子集重查依赖、删改和要求覆盖，在途先处理原动作 | [T6.17](acceptance.md#task6-17) [T6.7](acceptance.md#task6-7) [T6.22](acceptance.md#task6-22) [T6.11](acceptance.md#task6-11) [T6.4](acceptance.md#task6-4) [T6.23](acceptance.md#task6-23) |
| A61 父子任务验收 | 通过 | 父项等待必需子项、指定成果验证和本人签收，缺证退回 | [T6.17](acceptance.md#task6-17) [T6.22](acceptance.md#task6-22) [T6.12](acceptance.md#task6-12) [T6.13](acceptance.md#task6-13) [T7.3](acceptance.md#task7-3) |
| A62 正式任务逐步推进 | 通过 | 人工和固定流程均逐项明确开始，推荐、试跑和规则未越过开始决定 | [T6.3](acceptance.md#task6-3) [T6.23](acceptance.md#task6-23) [T6.13](acceptance.md#task6-13) [T6.5](acceptance.md#task6-5) [T7.2](acceptance.md#task7-2) [T8.1](acceptance.md#task8-1) [T8.2](acceptance.md#task8-2) |
| A63 局部变更与重验 | 限域 | 只重验实际下游，独立文案保留原期限，L3 测试待验 | [T6.18](acceptance.md#task6-18) [T6.4](acceptance.md#task6-4) [T6.23](acceptance.md#task6-23) [T5.5](acceptance.md#stage5-results) [T7.5](acceptance.md#task7-5) |
| A64 完整需求生命周期 | 通过 | 消息中心四次明确开始并验收，交付、另开版本、提取模板及只读归档分段复核 | [T6.19](acceptance.md#task6-19) [T6.20](acceptance.md#task6-20) [T6.22](acceptance.md#task6-22) [T6.13](acceptance.md#task6-13) [T6.24](acceptance.md#task6-24) [T6.14](acceptance.md#task6-14) [T6.6](acceptance.md#task6-6) [T8.3](acceptance.md#task8-3) [T8.5](acceptance.md#task8-5) [T8.6](acceptance.md#task8-6) |
| A65 对话操作卡片 | 通过 | 预览、拒绝、重投、过期和歧义均有独立判定，开始卡与原报告可核对 | [T6.19](acceptance.md#task6-19) [T6.15](acceptance.md#task6-15) [T6.11](acceptance.md#task6-11) [T6.12](acceptance.md#task6-12) [T6.23](acceptance.md#task6-23) [T6.13](acceptance.md#task6-13) [T6.6](acceptance.md#task6-6) [T8.2](acceptance.md#task8-2) [T8.4](acceptance.md#task8-4) [T8.6](acceptance.md#task8-6) |
| A66 对话与画布同步 | 通过 | 对话草稿、画布焦点和原报告定位一致，旧引用缺失有提示 | [T6.2](acceptance.md#task6-2) [T6.16](acceptance.md#task6-16) [T6.20](acceptance.md#task6-20) [T6.13](acceptance.md#task6-13) [T6.6](acceptance.md#task6-6) [T7.4](acceptance.md#task7-4) [T8.5](acceptance.md#task8-5) [T8.6](acceptance.md#task8-6) |
| A67 恢复主线后连续讨论 | 通过 | 恢复后连续四轮含切换接收方及重启，排除的消息和附件零命中 | [T6.18](acceptance.md#task6-18) [T6.19](acceptance.md#task6-19) [T6.16](acceptance.md#task6-16) [T6.6](acceptance.md#task6-6) |
| A68 未标记原话检索 | 通过 | 近义检索命中两条未标记分支，明确选择前主线不变 | [T6.9](acceptance.md#task6-9) [T6.15](acceptance.md#task6-15) [T6.20](acceptance.md#task6-20) |
| A69 长期中断恢复 | 通过 | 模拟两周后重开，摘要、原位置及缺口可回查 | [T6.16](acceptance.md#task6-16) [T6.20](acceptance.md#task6-20) [T6.24](acceptance.md#task6-24) |
| A70 未开始时主动讨论 | 通过 | 开始前可咨询，外发单独计量，正式尝试数仍为零 | [T6.18](acceptance.md#task6-18) [T6.8](acceptance.md#task6-8) [T6.3](acceptance.md#task6-3) [T6.13](acceptance.md#task6-13) |
| A71 在途拆分与合并 | 通过 | 拆并检查未结资源和旧代次，转交为草稿，不继承通过 | [T6.17](acceptance.md#task6-17) [T6.11](acceptance.md#task6-11) [T6.12](acceptance.md#task6-12) [T6.23](acceptance.md#task6-23) |
| A72 组合等待循环 | 通过 | 父子、前置和组合等待环均拒绝，独立验证按指定版本放行 | [T6.17](acceptance.md#task6-17) [T6.11](acceptance.md#task6-11) [T6.12](acceptance.md#task6-12) [T6.14](acceptance.md#task6-14) |
| A73 多入口并发启动 | 通过 | 双连接竞争和卡片重投只建立一次尝试，旧窗被拒 | [T6.3](acceptance.md#task6-3) [T6.23](acceptance.md#task6-23) [T6.13](acceptance.md#task6-13) |
| A74 原始要求覆盖 | 通过 | 遗漏要求、缺证和签收缺口阻止交付，补齐再核对 | [T6.22](acceptance.md#task6-22) [T6.11](acceptance.md#task6-11) [T6.12](acceptance.md#task6-12) [T6.24](acceptance.md#task6-24) |
| A75 来源删除与撤权 | 通过 | 解除、撤权和中断恢复后无越权召回，保留受保护记录和消耗 | [T6.21](acceptance.md#task6-21) [T6.7](acceptance.md#task6-7) [T6.18](acceptance.md#task6-18) [T6.20](acceptance.md#task6-20) [T8.5](acceptance.md#task8-5) |
| A76 模型实际输入的影响 | 通过 | 实际发出的未引用决定也参与失效，未发字段不波及独立项 | [T6.18](acceptance.md#task6-18) [T6.4](acceptance.md#task6-4) |
| A77 已交付需求迭代 | 通过 | V1 与 V1.1 可独立回查，改推送不延长原文案期限 | [T6.4](acceptance.md#task6-4) [T6.24](acceptance.md#task6-24) [T6.6](acceptance.md#task6-6) |
| A78 大画布与长对话 | 通过 | 183 修订分三页无重漏，验证转换节点及条件上限，结构仍按整图核验 | [T6.2](acceptance.md#task6-2) [T6.20](acceptance.md#task6-20) [T6.25](acceptance.md#task6-25) [T6.6](acceptance.md#task6-6) |

## 跨阶段分项

[分项判据](acceptance.md#parts)按入口分别复核，以下 14 项不增加主场景计数。

| 分项 | 本机或替身结果 | 记录 |
| --- | --- | --- |
| A62.1 | 推荐、暂缓、重启没有代为开始 | [人工](acceptance.md#task6-13) |
| A62.2 | 画布第二项继续等待，独立流程保留原调度 | [固定流程](acceptance.md#task6-3) |
| A62.3 | 模拟断点和单步不提交正式验收 | [试跑](acceptance.md#task6-5) |
| A62.4 | 仅授权清单内的协作可派发，正式节点单独开始 | [委派](acceptance.md#task7-2) |
| A62.5 | 事件重投未新增正式运行，系统通知点击未实测 | [规则](acceptance.md#task8-2) |
| A65.1 | 引用和歧义不改计划，切换输入目标保留草稿 | [对话](acceptance.md#task6-15) |
| A65.2 | 仅采纳勾选差异，已发动作保留，转交需重验 | [正式操作](acceptance.md#task6-23) |
| A65.3 | 以开始请求号核对报告、修订与回执，重投不增加决定 | [回执](acceptance.md#task8-6) |
| A65.4 | 后台建议待本人处理，错误对照保留误采纳和纠正 | [对照](acceptance.md#task8-4) |
| A66.1 | 视图与位置恢复不混用草稿，迟到消息归原会话 | [位置](acceptance.md#task6-16) |
| A66.2 | 推荐另一项后原讨论保留，切换前没有代发 | [推荐](acceptance.md#task6-13) |
| A66.3 | 从原报告返回对应尝试，试跑不覆盖正式位置 | [联验](acceptance.md#task6-6) |
| A66.4 | 协作回执归子项，拒绝摘要不改变主对话 | [协作](acceptance.md#task7-4) |
| A66.5 | 受控来源显示引用缺口，停用后旧流程可独立启动 | [迁移](acceptance.md#task8-5) |
