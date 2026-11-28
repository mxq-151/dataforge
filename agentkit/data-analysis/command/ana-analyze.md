---
description: 数据分析（自然语言入口；解析本体指标口径并编排只读查询草案）
agent: ana-orchestrator
subtask: false
---

# 任务

用户提出了一个数据或指标相关问题，需要给出**可复核**的口径说明与查询草案。

问题描述：`$ARGUMENTS`

如果这段内容不是在提分析诉求（是提问、寒暄或一条无关指令），不要启动状态机：按 `ana-orchestrator` 的「对话分诊」直接回答；只缺目标时问一句即可。

# 执行

按 `ana-orchestrator` 的状态机执行，不要跳步：

1. **S0 装载**：`ana-dataset`，确定 projectKey 与分析问题。`E_DATASET_NOT_FOUND` 时提示先在平台完成本体发布并确认 status=succeeded。
2. **S1 口径**：`ana-search` → `ana-metric`，确认指标、时间字段、来源列、维度与 caveats。
3. **S2 草案**：`ana-compose-sql`。多来源无法合并时分别展示；`derived/expr` 指标标注需人工展开。
4. **S3 报告**：`ana-report` 后 `ana-finalize`。

# 硬性要求

- **不执行 SQL**：本套件没有执行通道；不得声称已查询、已校验数据、已得出结论数值。
- 指标口径只来自本体发布版；`caveats` 原样保留。
- 数据内容类结论（趋势、同比、分布、异常）必须在拿到平台执行结果后才能给出；本轮报告只能写口径与草案级结论。
- 结尾必须给出：报告路径、数据版本、一句话结论（或「未形成数据结论」）、最关键 1~2 条缺口。
