---
description: 只跑确定性校验（代码头/DDL/DAG/DQC/Python/JVM/文档），不生成、不改契约
agent: dw-orchestrator
subtask: false
---

# 任务

只做校验，不生成任何产物。用户输入：`$ARGUMENTS`（可含 `--run-id <id>`；缺省取 active run）。

## 执行顺序

1. `dw_state status` 确认 run 与契约是否存在；不存在直接报缺失，不启动生成。
2. `dw_contract { action:"validate", runId, checkRegistry:true }`（可按需 `checkSources:true`）。
3. `dw_header { action:"check_all", runId, write:true }`。
4. `dw_ddl_check { runId, ddlPath:"ddl" }`。
5. `dw_dep_check`。
6. `dw_python_check { dir:"code" }`。
7. `dw_jvm_check { dir:"code" }`。
8. `dw_quality_check { runId }`。
9. `dw_docs { action:"check", runId }`（只校验，不渲染）。

## 判定

- 每项输出 `pass|fail|unverified`；任一项 fail 或 unverified 都算校验未通过。
- 不调用任何生成类工具（`dw_scaffold write`、`dw_state register`、`dw_submit_*`）。
- 不修改代码/契约/文档；只把失败原因回传，由用户决定是否 `/dw-build --resume`。

## 回报（≤20 行）

逐项状态表 + 失败摘要（≤3 条/项）+ 报告路径（lint/ddl/quality）+ 结论。
