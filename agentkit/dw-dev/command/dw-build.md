---
description: 数仓开发：handoff v3 → 契约 → DDL/ETL/设计文档 → 四向校验 → 可选写回 → handoff v1
agent: dw-orchestrator
subtask: false
---

# 任务

用户请求：

`$ARGUMENTS`

# 执行

按 G0–G7 顺序调用工具，不跳步、不手写产物：

1. `dw-intake` 校验 handoff v3。若返回 `E_HANDOFF_PUBLISH_VERSION_MISSING`，明确请用户提供版本；不得改用当前发布版。
2. `dw-context` → `dw-align`：绑定到源表/字段/指标/规则；join 必须 RESOLVED。
3. `dw-model` → `dw-contract`：覆盖度 100%、引用闭合、C/Q 带 `ruleId` 后才冻结。
4. `dw-ddl` → `dw-codegen`：只从冻结 contract 生成。
5. `dw-test` → `dw-check`：有 blocker 就回到 G2/G4，不绕过。
6. 写回默认**不执行**。只有用户明确要求且审阅 manifest 后，才 `dw-writeback({confirm:true})`；
   语义资产只 draft，DataTask/LineageEdge 才 machine-commit；永不 approve/publish。
7. `dw-finalize` 生成 handoff v1。

汇报：结论、产物路径、覆盖度、写回状态（pendingApproval）、warning。不出现发布版号。
