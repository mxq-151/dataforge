---
description: 诊断 Spark 任务失败
agent: diag-orchestrator
subtask: false
---

# 任务

诊断一个 Spark 任务的**失败**问题。

引擎已预设为 `spark`、诊断类型已预设为 `FAILED`——**不要**改成其它引擎或其它类型。

任务引用：`$ARGUMENTS`

如果 `$ARGUMENTS` 为空，先向用户要「任务实例 ID / applicationId / jobId / taskType」中的任意一个，不要自己猜，也不要从最近的任务里挑一个。

# 执行

按 `diag-orchestrator` 的顺序执行：

1. **S0**：`diag_resolve_target`，带 `engine="spark"` 收窄候选；只有 taskInstanceId 时必须带 `taskType`。
2. **S1**：`diag_capabilities({ engine:"spark", mode:"FAILED", target })` → 拿 `runId`。
3. **S1.5**：`diag_upstream_context({ runId })`，只调一次。
4. **S1.8**：派发 `diag-spark`（runId 必传）。
5. **S6**：`diag_save_report({ runId })`。

# 硬性要求

- 日志优先：先取 `ds-task-stdout`（确认 `deployMode`、提交命令、`exitStatusCode`），再取 `yarn-am`（stdout）与 `yarn-generic`（stderr，executor 异常栈），最后补 `failures` 指标。禁止一上来就看指标或只说「无异常」。
- 日志必须取到尾部：`limit` 是单页行数，工具会自动续页；`truncated=true` 且带 `resumeCursor` 时继续取，不得在截断处下根因结论。
- 不要把 `Container from a bad node` 当节点故障；exit 143 / `Killed on request` 可能是 `-XX:OnOutOfMemoryError='kill %p'` 导致的 JVM 自尽，必须在 YARN stderr 搜 `OutOfMemoryError`。
- `deployMode` 未确认时写 `unknown`，不要默认 `cluster`；client 模式下 DS stdout 就是 driver 日志。
- 结论级别不得超过 `capabilities.json` 里该引擎的 `ceiling`。
- 拿不到证据就输出「无法定位」，不得给出没有 `gap` 支撑的建议。
- 若是校验/门禁类失败（`VALIDATION_FAILED` / `exitStatusCode≠0` 且应用 SUCCEEDED）：按 `diag-spark` 的「校验 / 门禁类失败」一节执行，先判断上游写入侧是否停写（DS 上游任务状态 / Kafka offset 增量 / 最后分区与生产停止时刻是否重合），禁止用「分钟窗口未闭合」直接收口。
- 若没有任何引擎通道：不要反复尝试；`ds-task-*` 可用时补调度侧结论，否则由引擎 agent 输出 `UNRESOLVED` + 缺口。
