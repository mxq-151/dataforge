---
description: 触发数仓开发流程（G1 装载本体快照 → G2 交付契约 → G3 DDL/ETL/设计文档 → dw-check 门禁 → 收尾）
agent: dw-orchestrator
subtask: false
---

# 任务

基于 dataforge 本体发布快照与 req-doc handoff v2，为指定主题域生成数仓交付产物：交付契约、ODS/DM DDL、指标查询草案、6 章设计说明书，并在 G3 通过后冻结契约。

**只读本体**：不 commit、不建快照、不发布、不审批。

## 用户输入

用户输入：`$ARGUMENTS`

严格按 `dw-orchestrator` 状态机，不跳 Gate。解析规则：

- `--req requirement-docs/{domain}`：主题域目录（前端标准输入）。
- `--project <projectKey>` / `--domain <domainCode>`：没有 handoff 时的显式输入。
- `--snapshot <snapshotId>` / `--generation <generationId>`：钉住数据版本。
- 其余自由文本视为补充说明，不当作域码。

## 执行

1. **G1**：`dw-dataset`。`E_HANDOFF_MISSING` 时提示先完成「需求编写」并 finalize；`E_DATASET_UNGATED` / `E_DATASET_UNUSABLE` 直接停止并原样转述。
2. **G2**：`dw-contract`，先 `dryRun=true` 展示 `counts`、`blockingGaps`、`blockingQuestions`；有阻断时停下等用户决策。
3. **G3**：依次 `dw-ddl`、`dw-spec`，把 `warnings` 与需人工展开的指标原样展示；再 `dw-check({ checkGraph: true })`。
4. **收尾**：`pass=true` 才能 `dw-finalize`；`pass=false` 时逐条修正后重跑 `dw-check`。

## 汇报

- 数据版本与数据集状态（snapshotId / instanceVersion / releaseVersion / status / gating）。
- 产物绝对路径：contractPath、ddlPaths、etlPath、designDocPath、reviewPath。
- 阻断项（若有）、提示项、推导值、契约是否冻结。
- 不宣称 ETL 可执行：调度与落库方式仍需平台确认。
