---
description: 任务智能诊断（自然语言入口，自动识别引擎与诊断类型）
agent: diag-orchestrator
subtask: false
---

# 任务

用户描述了某个数据任务的异常，需要定位原因。

现象描述：`$ARGUMENTS`

# 执行

按 `diag-orchestrator` 的完整状态机执行，不要跳步：

1. **S0**：`diag-resolve-target`。从描述与对话里提取 `taskInstanceId` / `applicationId` / `jobId` / 任务名 / 时间窗。
   - 解析不到唯一目标 → 反问用户，列出缺什么，**结束本轮**。
   - 有多个候选 → 列出候选让用户选，**结束本轮**。
2. **S1**：`diag-capabilities` → 拿 `runId` 与能力结论。
3. **S1.5**：`diag-upstream-context`（只调一次）。
4. **S1.6**：`mode=FAILED` 时评估 `validatorGate` 并记 `gateBasis`；`mode=SLOW` 跳过 S1.6 / S1.7。
5. **S1.7**：**仅** `validatorGate=true` 时调一次 `diag-upstream-evidence`。
6. **S1.75**：按条件评估是否派**前置** `diag-scheduler`（≤6 次）。
7. **S1.8**：`mode=SLOW` 时 `diag-get-baseline`（待实现；不可用时 `baselinePath=none` 并按 `BASELINE_MISSING` 降级）；`FAILED` 跳过。
8. **S2**：按引擎路由到对应 `diag-*` agent（带 `targetConfidence`）；未登记类型走 `diag-unsupported-report`。
9. **S2.5**：仅当引擎回传 `schedulerSideSuspected=true` 且 S1.75 未派过时，**后置**派一次 `diag-scheduler`；两者合计最多 1 次。
10. **S5.5**：复核（`diag-review` / `diag-check-evidence`）；`severity=fail` 时回退重做一次。
11. **S6**：`diag-save-report`。

# 判断诊断类型的规则

| 用户说法 | mode |
|---|---|
| 失败 / 挂了 / 报错 / 没跑出来 / 超时被 kill | `FAILED` |
| 变慢 / 比平时久 / 卡住 / 延迟高 / 积压 | `SLOW` |
| 数据不对 / 少了 / 重复（本套件只支持定位到"无法判定"或作业侧原因） | `FAILED`（并把数据类证据缺口写进 gaps） |
| 分区没有 / 数据没到 / 校验失败 | `FAILED`（校验/门禁类：必须先判断上游写入侧是否停写，禁止用"分钟窗口未闭合"直接收口） |

说不清就默认 `FAILED`，但在报告里注明"诊断类型由默认值推断"。

# 硬性要求

- 不要把所有引擎的排查逻辑混在一起；交给对应引擎 agent，你只做路由与汇总。
- 未登记引擎类型必须输出「该类型不可诊断」，不得硬套其它引擎的结论。
- 校验/门禁类失败（`VALIDATION_FAILED`、`exitStatusCode≠0` 且 Spark 应用 SUCCEEDED）：派发引擎 agent 时必须标 `validatorGate: true`，要求先用 DS 上游任务状态 / Kafka offset 增量证明写入侧是否停写；缺写入侧证据时只能到 L3，并在最终回复里向用户索要上游写入任务名或实例 ID。
- 结尾必须给出：报告路径、结论级别、一句话根因（或「无法定位」）、最关键 1–2 条缺口。
