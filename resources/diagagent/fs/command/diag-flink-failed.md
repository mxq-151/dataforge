---
description: 诊断 Flink 任务失败
agent: diag-orchestrator
subtask: false
---

# 任务

诊断一个 Flink 任务的**失败**问题。

引擎已预设为 `flink`、诊断类型已预设为 `FAILED`——**不要**改成其它引擎或其它类型。

任务引用：`$ARGUMENTS`

如果 `$ARGUMENTS` 为空，先向用户要「任务实例 ID / applicationId / jobId / taskType」中的任意一个，不要自己猜，也不要从最近的任务里挑一个。

# 执行

按 `diag-orchestrator` 的顺序执行：

1. **S0**：`diag_resolve_target`，带 `engine="flink"` 收窄候选；只有 taskInstanceId 时必须带 `taskType`。
2. **S1**：`diag_capabilities({ engine:"flink", mode:"FAILED", target })` → 拿 `runId`。
3. **S1.5**：`diag_upstream_context({ runId })`，只调一次。
4. **S1.8**：派发 `diag-flink`（runId 必传）。
5. **S6**：`diag_save_report({ runId })`。

# 硬性要求

- 日志优先：先取 `exceptions/query` 异常摘要，再定位「最后一次成功事件」，最后按相位补指标。禁止一上来就看指标或只说「无异常」。
- 结论级别不得超过 `capabilities.json` 里该引擎的 `ceiling`。
- 拿不到证据就输出「无法定位」，不得给出没有 `gap` 支撑的建议。
- 若没有任何引擎通道：不要反复尝试；`ds-task-*` 可用时补调度侧结论并注明来源，否则由引擎 agent 输出 `UNRESOLVED` + 缺口。
