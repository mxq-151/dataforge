---
description: 数仓交付校验（四向一致性复核；不写回、不发布）
agent: dw-orchestrator
subtask: false
---

# 任务

用户请求：

`$ARGUMENTS`

# 执行

只做只读复核，不写资产、不 reopen：

1. 用 `runId` 读取当前冻结 contract 与既有产物。
2. 调 `dw-test`（static）与 `dw-check`，检查需求条目覆盖、DDL/代码反向解析、ruleId 绑定与 join 闭合。
3. 如已存在写回回执，读取并核对 `pendingApproval`/`failed`，但**不执行** `dw-writeback`。
4. 返回 verdict（pass/fail）、blockers、warnings、reportPath。

禁止用旧 review 当本次结论；不得 approve/publish。
