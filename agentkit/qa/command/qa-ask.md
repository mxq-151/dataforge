---
description: 问数（自然语言问题 → 指标口径 → 只读 SQL → 可解释答案）
agent: qa-orchestrator
subtask: false
---

# 任务

用户提出了一个数据/指标问题：

`$ARGUMENTS`

# 执行

按问数链路依次调用工具，不要跳步、不要手写 SQL：

1. `qa-scope({ question })` → 固定发布版，拿 `runId`；
2. `qa-retrieve({ runId, keywords })` → 召回指标/实体/表候选；歧义先澄清；
3. `qa-resolve({ runId, assetIds })` → 锁定指标契约与口径原文；
4. `qa-reason({ runId, entityCodes, values })` → 补全实体/关系/枚举（推理不可用则降级并声明）；
5. `qa-plan({ runId, timeRange, filters, groupBy, orderBy, limit })` → 生成 QueryPlan；
6. `qa-sql({ runId })` → 模板生成参数化只读 SQL；
7. `qa-validate({ runId })` → 静态校验，失败最多修复 2 轮；
8. `qa-run({ runId })` → 只读执行；
9. `qa-answer({ runId })` → 六段答案 + 证据回显。

任何一步返回错误码时，按 `qa-orchestrator` 的错误处理规则如实转述给用户；`E_PINNED_VERSION_EXPIRED` / `E_QA_PROJECTING` 不得静默换版本重试。最终答案必须包含：结论、口径原文与来源 assetId、SQL、数据范围（含 queryId/是否截断）、假设与限制、可继续追问。
