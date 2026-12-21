# 1.0 验收记录

[本版需求](README.md) · [变更记录](changes.md)

以[交付清单](README.md#交付清单)的场景为准。下方按实际执行记录环境、结果和限制。

## 01 · 换机包文件格式

`node --import tsx --test --test-name-pattern='1.0 换机包' tests/portable-file.test.ts` 通过，`tsc --noEmit` 通过。临时目录内验证两份内容可读且无明文清单、权限、错误路径保留旧包、短口令和口令错误、头部及内容改变、截短及超限拒绝。未模拟真实磁盘写满或拔盘。

## 02 · 13 类资产的导出边界

`node --import tsx --test --test-name-pattern='1.0 换机清单|1.0 历史与证据' tests/portable-data.test.ts` 两项及类型检查通过。用双端退款、角色修订、构建规则、112 次历史构建、执行报告和附件核对默认和完整清单。只选附件无对话正文，只选对话无附件。未知版本、类别不符、注入字段和开启态任务均拒绝。

## 03 · 临时库演练与整批恢复

`node --import tsx --test --test-name-pattern='1.0 试恢复|1.0 恢复取消|1.0 同机保护|0.6 计划校验|1.0 换机清单' tests/restore.test.ts tests/flow.test.ts tests/portable-data.test.ts` 5 项及类型检查通过。临时 SQLite 复查旧版计划和角色修订、归档未进入业务表、取消、超时、重复导入、同名变化、缺失引用。向写任务和保护副本注入失败，分别验证整批回滚、阻止应用。重开原库与保护副本核对数据。

## 04 · 手动与周期备份、恢复接口和预设绑定

`node --import tsx --test --test-name-pattern='1.0 周期备份|1.0 桌面路径|Jenkins 场景预设' tests/portable-service.test.ts tests/builds.test.ts` 3 项和类型检查通过。新增不可写保护后复跑周期用例和类型检查通过。模拟系统凭据、时钟越过 8 天、重复触发、单次不改计划、失败与停用。完整临时文件读写、恢复、绑定、禁止提交缺参数预设、二次导出归档通过。系统凭据为替身。

## 05 · 桌面备份中心与只读资料

`node --import tsx scripts/next-smoke.mjs 10-transfer` 在临时副本通过。隐藏实例验证两份独立数据、输入不一致、取消选目录、周期启停、错误口令、预览取消后任务数仍为零、正式恢复、附件查阅和 Jenkins 重绑。窗口全程不可见且无渲染异常。系统凭据和对话框为替身。`node --import tsx --test --test-name-pattern='0.8 R9|1.0 桌面路径' tests/asset-list.test.ts tests/portable-service.test.ts` 3 项及类型检查通过。

## 06 · 历史清理规则与保留检查

`node --import tsx --test --test-name-pattern='1.0 清理' tests/retention.test.ts` 三项和类型检查通过。首次复制试跑时保留了原证据来源，导致两条均受保护。新增引用保护断言后换成独立证据，核对仅去掉无引用的试跑和索引。补充跟进复合身份保护后复跑清理预览通过。全程只在内存库移除临时记录。

## 07 · 清理预览界面

`tsc --noEmit` 及临时副本 `node --import tsx scripts/next-smoke.mjs 10-clean` 通过。隐藏窗口调整期限后旧确认失效，取消后三份构建不变。第二次确认保留两份工作区关联，移除一份独立记录并生成一份本机保护副本。

## 08 · 启动时保护残缺的规则队列

`node --import tsx --test --test-name-pattern='1.0 规则队列|0.5 两次相同|0.5 免打扰|0.5 工作日|1.0 换机清单' tests/automation.test.ts tests/portable-data.test.ts` 五项及类型检查通过。首次修订与既有审核检查方法重名，复测暴露后修正。隐藏诊断实例重新启动成功。

## 09 · 故障分类与诊断导出

`node --import tsx --test --test-name-pattern='1.0 诊断' tests/diagnostic.test.ts`、`tsc --noEmit` 和隔离副本 `node --import tsx scripts/next-smoke.mjs 10-diagnostic` 通过。核对网络、证书、权限、认证、格式分类与注入字段拒绝，过期票据不可用。取消一次后导出临时文件并逐字比对，测试用内部地址、任务名、错误内容、令牌和附件均未进入报告。

## 10 · 主动检查更新与安装包校验

`node --import tsx --test --test-name-pattern='1.0 更新|1.0 安装包' tests/updates.test.ts` 两项、`tsc --noEmit` 和临时副本 `node --import tsx scripts/next-smoke.mjs 10-update` 通过。检查数字版本比较、正式版筛选、来源及票据、缺摘要、无公开版、错误文件、替换与符号链接。桌面使用内存发布信息，拦截外部打开，确认打开界面零请求，摘要一致但签名失败时明确阻止安装。未访问真实发布资产、未上传、未安装。

## 11 · 重绑范围与验收提醒

新增用例 `1.0 重绑任务`，修复前因未拒绝启用而失败。修复后依次覆盖未认证、需求未绑定、查询过窄、完整范围四步，启用规则不会同时开启任务或外发。`tests/restore.test.ts` 和 `tests/automation.test.ts` 按名称复核 9 项通过，`tsc --noEmit` 通过。隐藏桌面 `10-transfer 08-notice` 通过，恢复后在 IPC 直接启用也会拒绝，已停用状态未变。

## 12 · 同机升级、失败恢复和重启

`tests/upgrade.test.ts`、历史迁移与保护用例按名称执行 8 项通过，`tsc --noEmit` 通过。模拟保护目录不可写和中途建索引失败，核对原库与副本的完整性、基准、回滚和独立副本恢复。隐藏桌面 `10-upgrade` 由真实工具进程依次返回迁移失败与库过新两个退出码。没有对用户原库操作，也未弹出原生错误框。

从 `69fefd0` 用 `git archive` 取 apps、packages、tests、package.json 和 tsconfig.json 到临时旧版目录，在其上级提供同一套 node_modules。`node --import tsx scripts/upgrade-070.mjs <旧版源码目录>` 通过。用 0.7.0 的 Store 和 Engine 写入测试库，1.0 连开两次只生成一份保护副本。任务、三条 MR 基准、预设和工作区关联保留，旧运行暂停、提交中变提交未确认、对话停止，未发出外部动作。此项验证数据库升级，不代表安装器覆盖升级。

## 13 · 从字段差异回到原始验收

`tests/composition.test.ts` 连同原始要求和复用相关用例按名称复核 14 项通过，`tsc --noEmit` 通过。初版为无关节点传入空指纹导致复用检查失败，统一使用可序列化的空集合后复测通过。隐藏桌面 `10-fields 09-trace 09-exception 072-plan` 通过。实际从草稿选择双端模板，回「目标与范围」填字段，保存后确认差异跳转到 R1 独立证据。

## 14 · 双端退款全程验收

`node --import tsx --test --test-name-pattern='1.0 联合验收' tests/refund-cycle.test.ts`、`tsc --noEmit` 通过。模拟账号和本机证据，实际写入、加密、读取并恢复到新建 SQLite 库，关闭并重开。

| 阶段 | 实际断言 |
| --- | --- |
| 范围 | 两条同仓 MR 未决时拒绝开始。显式合并后仍保留 3 条审核，仅有 2 个不同构建节点。 |
| 首次对照 | 两端实测各自通过，举证必填规则不同，关联 R1。整体不通过，工作台出现「核对例外或补验」，直接签收失败。 |
| 仅换 H5 | 复用 Web 和仅适用于 Web 的 R2，补验 H5 和整体 R1。签收后旧报告仍为不通过、标注替代，工作台待签为零。 |
| 正式提测 | 需求的跨端签收不自动覆盖提测。实际签收提测后仍提示 #43 待验证。日报仅选 2 条本人签收，再次追加不重复。 |
| 换机 | 计划版本数与包一致。模板、角色、三级技能顺序、验收行号、字段和历史差异可查。无认证、活动运行、构建、规则队列和旧授权，任务停用，直接预览旧计划被拒。 |

## 15 · 历史读取与反复恢复

隐藏桌面 `10-volume-1 10-volume-20 10-volume-220` 通过，均返回最近 100 条和两条未读。翻到 11–20 行并打开真实详情。参照[早期体量样本](../../TASK_0005/review/baseline.md#历史记录读取测量)，早期版本、数据和机器环境不完全相同，不计算提速倍数。

| 执行记录 | 状态中位 ms | 首十行布局中位 ms | 状态 JSON 字节 | SQLite 主文件字节 |
| ---: | ---: | ---: | ---: | ---: |
| 180 | 1.3 | 10.3 | 42,092 | 397,312 |
| 3,600 | 1.5 | 9.1 | 42,094 | 2,793,472 |
| 39,600 | 1.6 | 8.0 | 42,096 | 28,909,568 |

`tests/engine.test.ts` 新增 `1.0 持续运行`。模拟 52 次离线周期，各有两段相同故障、同账号重新认证、恢复与重复检查。共 209 次执行，156 段补查各连续发两次恢复信号，每段只读一次，104 个不同通知编号，末尾无待投递项。相关重试、重启、未确认提交等 9 项通过。`tsc --noEmit` 和 `node --check scripts/iteration-smoke.mjs` 通过。没有将模拟时间折算成真实连续运行时长。
