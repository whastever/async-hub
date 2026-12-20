# 1.0 验收记录

[本版需求](README.md) · [变更记录](changes.md)

以[交付清单](README.md#交付清单)的场景为准。下方按实际执行记录环境、结果和限制。

## 01 · 换机包文件格式

`node --import tsx --test --test-name-pattern='1.0 换机包' tests/portable-file.test.ts` 通过，`tsc --noEmit` 通过。临时目录内验证两份内容可读且无明文清单、权限、错误路径保留旧包、短口令和口令错误、头部及内容改变、截短及超限拒绝。未模拟真实磁盘写满或拔盘。

## 02 · 13 类资产的导出边界

`node --import tsx --test --test-name-pattern='1.0 换机清单|1.0 历史与证据' tests/portable-data.test.ts` 两项及类型检查通过。用双端退款、角色修订、构建规则、112 次历史构建、执行报告和附件核对默认和完整清单。只选附件无对话正文，只选对话无附件。未知版本、类别不符、注入字段和开启态任务均拒绝。
