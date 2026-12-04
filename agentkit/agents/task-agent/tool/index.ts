/**
 * task-agent 的 18 个诊断工具（继承 task-diag 的确定性实现，包成新契约）。
 */
import { z } from "zod"
import type { ToolDefinition, ToolContext } from "../../types"
import type { LegacyToolDefinition } from "../../../shared/lib/opencode"

import teleResolve from "../../../task-diag/tool/tele-resolve"
import teleCapabilities from "../../../task-diag/tool/tele-capabilities"
import teleLogs from "../../../task-diag/tool/tele-logs"
import teleMetrics from "../../../task-diag/tool/tele-metrics"
import teleExceptions from "../../../task-diag/tool/tele-exceptions"
import teleInstances from "../../../task-diag/tool/tele-instances"
import teleLineage from "../../../task-diag/tool/tele-lineage"
import teleUpstream from "../../../task-diag/tool/tele-upstream"
import teleTaskDefinition from "../../../task-diag/tool/tele-task-definition"
import teleKafkaOffsets from "../../../task-diag/tool/tele-kafka-offsets"
import teleConfig from "../../../task-diag/tool/tele-config"
import teleCompare from "../../../task-diag/tool/tele-compare"
import localUpstreamContext from "../../../task-diag/tool/local-diag-upstream-context"
import localCheckEvidence from "../../../task-diag/tool/local-common-check-evidence"
import localRecordEvidence from "../../../task-diag/tool/local-common-record-evidence"
import localBudget from "../../../task-diag/tool/local-common-budget"
import localSaveReport from "../../../task-diag/tool/local-diag-save-report"
import localUnsupportedReport from "../../../task-diag/tool/local-diag-unsupported-report"

function wrap(name: string, legacy: LegacyToolDefinition): ToolDefinition {
  return {
    name,
    description: legacy.description,
    inputSchema: z.object(legacy.args),
    outputSchema: z.any(),
    timeoutMs: 180_000,
    async execute(input, ctx: ToolContext) {
      return legacy.execute(input, {
        sessionID: ctx.sessionId,
        messageID: "",
        agent: ctx.agentId,
        directory: ctx.workspace,
        worktree: ctx.workspace,
        signal: ctx.signal,
      })
    },
  }
}

export const taskTools: ToolDefinition[] = [
  wrap("tele-resolve", teleResolve as unknown as LegacyToolDefinition),
  wrap("tele-capabilities", teleCapabilities as unknown as LegacyToolDefinition),
  wrap("tele-logs", teleLogs as unknown as LegacyToolDefinition),
  wrap("tele-metrics", teleMetrics as unknown as LegacyToolDefinition),
  wrap("tele-exceptions", teleExceptions as unknown as LegacyToolDefinition),
  wrap("tele-instances", teleInstances as unknown as LegacyToolDefinition),
  wrap("tele-lineage", teleLineage as unknown as LegacyToolDefinition),
  wrap("tele-upstream", teleUpstream as unknown as LegacyToolDefinition),
  wrap("tele-task-definition", teleTaskDefinition as unknown as LegacyToolDefinition),
  wrap("tele-kafka-offsets", teleKafkaOffsets as unknown as LegacyToolDefinition),
  wrap("tele-config", teleConfig as unknown as LegacyToolDefinition),
  wrap("tele-compare", teleCompare as unknown as LegacyToolDefinition),
  wrap("local-diag-upstream-context", localUpstreamContext as unknown as LegacyToolDefinition),
  wrap("local-common-check-evidence", localCheckEvidence as unknown as LegacyToolDefinition),
  wrap("local-common-record-evidence", localRecordEvidence as unknown as LegacyToolDefinition),
  wrap("local-common-budget", localBudget as unknown as LegacyToolDefinition),
  wrap("local-diag-save-report", localSaveReport as unknown as LegacyToolDefinition),
  wrap("local-diag-unsupported-report", localUnsupportedReport as unknown as LegacyToolDefinition),
]
