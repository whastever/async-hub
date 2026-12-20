# 0.9 验收记录

[本版需求](README.md) · [变更记录](changes.md)

以[交付清单](README.md#交付清单)的场景为准。下方按实际执行记录环境、结果和限制。

## 01 · B1 从来源选择模板并审阅拆解

`node --import tsx --test --test-name-pattern='0.9 B1|0.7.2 草稿逐条|0.7.2 本版排除' tests/plan-suggestions.test.ts tests/seeds.test.ts` 4 项通过，`tsc --noEmit` 通过。删除 R2 能定位缺口，双端未补条件不能启动，自由计划无需模型便能出报告。临时构建 `scripts/next-smoke.mjs 09-source 072-plan 073-range` 三场景通过，覆盖切换、放弃、原文、保存和原提测路径。

## 02 · B1 逐项采纳与独立模型确认

`node --import tsx --test --test-name-pattern='0.9 B1 建议|0.6 模型只收到' tests/plan-suggestions.test.ts tests/flow.test.ts` 2 项与 `tsc --noEmit` 通过。覆盖手工布局、依赖环、交接类型、删减限制和越界字段。临时构建 `scripts/next-smoke.mjs 09-suggest` 通过。回环 HTTP 模型仅收到一次逐字核对的消息，无工具。调整了同时匹配按钮和状态提示的测试定位，验证读取、退回、采纳、撤销、重做和保存零运行。未调用真实模型。

## 03 · B2 按任务选择试运行样例

`node --import tsx --test --test-name-pattern='0.9 B2 每类' tests/role-feedback.test.ts` 核对 27 种组合、4 种人工角色、工具不兼容拒绝和零运行、零对话、零反馈。`tsc --noEmit` 和临时构建 `scripts/next-smoke.mjs 09-trials` 通过，逐个打开四个角色，改选样例时清除旧结果。

## 04 · B2 区分复核反馈与业务结果

`node --import tsx --test --test-name-pattern='0.9 B2|技能 只选节点|技能 等待举证|画布 取消保持' tests/role-feedback.test.ts tests/canvas.test.ts tests/flow.test.ts` 7 项通过，含正式反馈后 100 次试跑、100 条旧空索引、主动退回、取消、接管和三服务替身。`tsc --noEmit` 通过。隔离构建后 `scripts/next-smoke.mjs 09-feedback` 在隐藏窗口确认异议被采纳、分组及回到原节点。没有调用真实服务。

## 05 · B2 技能样例与路径对照

`node --import tsx --test --test-name-pattern='0.9 B2 技能对照|技能 依赖先行' tests/skill-upgrade.test.ts tests/canvas.test.ts` 2 项通过，`tsc --noEmit` 通过。隔离构建后隐藏运行 `09-compare` 通过，检查改写草稿只改变原词命中，手选通过仍显示本机不通过，未写入新版本。

## 06 · B2 引用范围与选择性升级

`node --import tsx --test --test-name-pattern='0.9 B2|技能 只选节点' tests/skill-upgrade.test.ts tests/canvas.test.ts` 4 项通过。覆盖选一留一、未知对象导致整组回滚、漏选角色、重放、引用变化、停用和旧版读取。`tsc --noEmit` 通过。隐藏窗口 `09-upgrade` 验证保存前查引用、保留编辑、保存后按旧版勾选、必要角色与成功数量，回读计划 v1 和 v2。

## 07 · B3 最小补验与复用边界

`node --import tsx --test --test-name-pattern='0.9 B3|改 H5 复用 Web|改单仓目标|原授权在预览|连续重新规划|节点坐标独立|后续任务只取得' tests/composition.test.ts tests/flow.test.ts tests/canvas.test.ts` 8 项通过。`tsc --noEmit` 通过。隔离构建后隐藏运行 `09-reuse`，在授权页只重取 H5 构建，回读 Web 仍引用原运行及有效期。

## 08 · B3 从差异定位证据与影响

`node --import tsx --test --test-name-pattern='0.9 B3 追溯|单端子流程使用|0.6 完整快照' tests/composition.test.ts tests/flow.test.ts` 3 项通过。`tsc --noEmit` 通过。隔离桌面 `09-trace` 用两端单项通过、汇合失败的退款示例，从差异回 H5 并定位画布，再从报告追到 Web，确认没有新运行。

## 09 · B4 独立保存签收前复查

`node --import tsx --test --test-name-pattern='0.9 B4|三仓全部满足|单项全部通过但|完整快照的新提交|0.9 B3 缺少|连续重新规划' tests/flow.test.ts` 7 项通过。`tsc --noEmit` 通过。请求替身覆盖选择范围、仅 GET、权限变化、审批撤回、零变一、构建不同、缺页、拒读、网络失败、重启及在途撤权。重启以同一临时库重建编排实例验证。未连接企业服务。

## 10 · B4 桌面签收与复核历史

`tsc --noEmit` 通过。隔离构建与隐藏桌面 `09-recheck` 通过。回环 HTTP 服务确认打开签收页零请求，发现构建由成功变失败时按钮禁用且原报告相同，恢复后再次核对才能签收。两次复查共 4 个 GET（各一次身份与构建），没有读取日志。仅使用临时凭据服务。

## 11 · B4 例外明细逐条签收

`node --import tsx --test --test-name-pattern='0.9 B4|允许差异需引用|单项全部通过但|三仓全部满足' tests/composition.test.ts tests/flow.test.ts` 6 项通过，覆盖漏项、重复、跨轮冒用、约定边界和旧记录。`tsc --noEmit` 通过。隐藏运行 `09-exception 09-recheck` 均通过，确认未勾选例外时不可提交，签收后仍为不通过，逐条意见可查。

## 12 · B5 只读分组与版本收尾

`node --import tsx --test --test-name-pattern='0.9 B5|缺少授权不能通过|三服务并行|模型节点须固定|原授权在预览' tests/flow.test.ts` 最终 6 项通过。首次切换讨论开关时测试遗漏同步必需条件，引擎拒绝不一致计划。改为跟随同一内置条件后通过。`tsc --noEmit`、隔离构建与隐藏桌面 `09-groups 09-reuse` 通过，核对分组选取、取消、部分选择、同组独立授权与失败日志默认关闭。本版服务和模型仅使用替身或本机回环。
