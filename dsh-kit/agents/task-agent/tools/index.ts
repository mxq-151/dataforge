/**
 * task-agent 的 18 个诊断工具（复用 task-agent/lib 的确定性实现，包成新契约）。
 */
import { z } from "zod"
import type { ToolDefinition, ToolContext } from "../../types"
import type { LegacyToolDefinition } from "../../../shared/legacy-tool"
import { successObjectSchema, ToolIssueSchema } from "../../../shared/lib/tool-output-contract"

import teleResolve from "./tele-resolve"
import teleCapabilities from "./tele-capabilities"
import teleLogs from "./tele-logs"
import teleMetrics from "./tele-metrics"
import teleExceptions from "./tele-exceptions"
import teleInstances from "./tele-instances"
import teleLineage from "./tele-lineage"
import teleUpstream from "./tele-upstream"
import teleTaskDefinition from "./tele-task-definition"
import teleKafkaOffsets from "./tele-kafka-offsets"
import teleConfig from "./tele-config"
import teleCompare from "./tele-compare"
import localUpstreamContext from "./local-diag-upstream-context"
import localCheckEvidence from "./local-common-check-evidence"
import localRecordEvidence from "./local-common-record-evidence"
import localBudget from "./local-common-budget"
import localSaveReport from "./local-diag-save-report"
import localUnsupportedReport from "./local-diag-unsupported-report"

const STRICT_OUTPUTS: Record<string, z.ZodType> = {
  "tele-capabilities": successObjectSchema({
    runId: z.string().min(1),
    diagnosable: z.enum(["full", "partial", "none"]),
  }),
  "local-common-check-evidence": successObjectSchema({
    runId: z.string().min(1),
    pass: z.boolean(),
    issues: z.array(ToolIssueSchema),
    auditPath: z.string().min(1),
  }),
}

function wrap(name: string, legacy: LegacyToolDefinition): ToolDefinition {
  return {
    name,
    description: legacy.description,
    inputSchema: z.object(legacy.args),
    outputSchema: STRICT_OUTPUTS[name] ?? z.any(),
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
