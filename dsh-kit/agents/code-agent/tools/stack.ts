/**
 * code-stack：读取集群注册表，按 workloadType 选择 processingMode。
 *
 * 优先级：用户显式 processingMode > 集群计算能力 + workloadType > 阻断。
 * 实时 → Flink；批 → Spark；Kyuubi/Trino/Presto（即席查询）与
 * Doris/StarRocks/ClickHouse（报表存储）不作为处理引擎推荐。
 */
import { z } from "zod"
import { successObjectSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolDefinition } from "../../types"
import { requestJson, toolFail, toolOk } from "../../../shared/lib/http"
import {
  deriveStack,
  engineOfMode,
  isProcessingMode,
  isWorkloadType,
  PROCESSING_MODES,
  workloadOfMode,
  type ClusterInfo,
  type ProcessingMode,
  type WorkloadType,
} from "../lib/processing-mode"

interface ClusterListResponse {
  code?: number
  message?: string
  data?: ClusterInfo[]
}

export const stackTool: ToolDefinition<
  { processingMode?: string; workloadType?: WorkloadType; clusterName?: string },
  Record<string, unknown>
> = {
  name: "code-stack",
  description:
    "读取集群注册表（/api/cluster/list），按 workloadType 选择 processingMode：实时→Flink，批→Spark。优先级：用户显式指定 > 集群计算能力。Kyuubi/Trino/Presto 仅即席查询，Doris/StarRocks/ClickHouse 仅报表存储，均不作处理引擎。",
  inputSchema: z.object({
    processingMode: z
      .enum(PROCESSING_MODES)
      .optional()
      .describe("用户显式指定处理模式；缺省时按 workloadType + 集群能力推荐"),
    workloadType: z
      .enum(["batch", "streaming"])
      .optional()
      .describe("业务时效决定：批处理 batch，实时/流式 streaming；未传时可由 processingMode 反推"),
    clusterName: z.string().optional().describe("限定集群名；缺省取所有启用集群"),
  }),
  outputSchema: successObjectSchema({
    processingMode: z.string(),
    workloadType: z.string().nullable(),
    source: z.string(),
  }),
  maxResultBytes: 256 * 1024,
  maxResultChars: 128_000,
  async execute(args, ctx) {
    const input = (ctx.input ?? {}) as { processingMode?: unknown; workloadType?: unknown; clusterName?: unknown }
    const rawMode = args.processingMode ?? input.processingMode
    if (rawMode !== undefined && !isProcessingMode(rawMode)) {
      return toolFail("E_PROCESSING_MODE", `processingMode 不合法：${String(rawMode)}`, {
        allowed: [...PROCESSING_MODES],
      })
    }
    const rawWorkload = args.workloadType ?? input.workloadType
    if (rawWorkload !== undefined && !isWorkloadType(rawWorkload)) {
      return toolFail("E_WORKLOAD_TYPE", `workloadType 不合法：${String(rawWorkload)}；只允许 batch|streaming`)
    }
    const userMode: ProcessingMode | undefined = rawMode as ProcessingMode | undefined
    const inference = (ctx.guardFacts?.workloadInference ?? null) as
      | { workloadType?: WorkloadType | null; confidence?: string; batchScore?: number; streamingScore?: number; signals?: unknown[] }
      | null
    const workload: WorkloadType | null =
      (rawWorkload as WorkloadType | undefined) ??
      (userMode ? workloadOfMode(userMode) : null) ??
      (inference?.workloadType ?? null)
    const workloadSource: "user" | "inference" | "mode" | null =
      rawWorkload !== undefined
        ? "user"
        : inference?.workloadType
          ? "inference"
          : userMode
            ? "mode"
            : null
    const clusterName = args.clusterName ?? String(input.clusterName ?? "").trim()
    const warnings: string[] = []
    let clusters: ClusterInfo[] = []
    try {
      const response = await requestJson<ClusterListResponse>("/api/cluster/list")
      if (response.code !== undefined && response.code !== 200) {
        warnings.push(`集群注册表读取失败：${response.code} ${response.message ?? ""}`.trim())
      } else {
        clusters = Array.isArray(response.data) ? response.data : []
      }
    } catch (error) {
      warnings.push(`集群注册表不可用：${error instanceof Error ? error.message : String(error)}`)
    }
    const derived = deriveStack(clusters, workload, clusterName || undefined)
    if (userMode) {
      const supported = derived.capabilities.modes.includes(userMode)
      if (!supported) {
        warnings.push(`用户指定的 processingMode=${userMode} 不在当前集群计算能力中；按用户指定继续，请确认运行时支持`)
      }
      return toolOk({
        ok: true,
        source: "user",
        processingMode: userMode,
        workloadType: workload,
        workloadSource,
        workloadInference: inference,
        engine: engineOfMode(userMode),
        clusterName: clusterName || null,
        capabilities: derived.capabilities,
        reasons: derived.reasons,
        warnings,
      })
    }
    if (!workload) {
      return toolFail(
        "E_WORKLOAD_UNSPECIFIED",
        "尚未确定 workloadType：需求文档中没有可识别的业务时效（T+1/每日/小时级/实时/秒级等），请补充业务时效或直接指定 processingMode",
        { allowedWorkloads: ["batch", "streaming"], workloadInference: inference, capabilities: derived.capabilities, warnings },
      )
    }
    if (!derived.recommendedMode) {
      return toolFail(
        "E_STACK_UNRESOLVED",
        workload === "streaming"
          ? "未发现 Flink 流计算集群；Kyuubi/Trino/Presto 是即席查询，不能替代实时计算"
          : "未发现 Spark 批计算集群；即席查询/OLAP 存储不能替代批处理",
        { workloadType: workload, capabilities: derived.capabilities, warnings },
      )
    }
    return toolOk({
      ok: true,
      source: "cluster",
      processingMode: derived.recommendedMode,
      workloadType: workload,
      workloadSource,
      workloadInference: inference,
      engine: engineOfMode(derived.recommendedMode),
      clusterName: clusterName || null,
      capabilities: derived.capabilities,
      reasons: derived.reasons,
      warnings,
    })
  },
}
