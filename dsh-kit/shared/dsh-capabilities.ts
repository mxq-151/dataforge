/**
 * DSH 能力探测（特性检测，不写死版本号）。
 *
 * 迁移期间每个能力都对应一条 fallback 路径；探测失败必须走旧实现，不能假设
 * 新 API 一定存在。nativeStateGraph 在 DSH 0.2.2-rc.5 尚未提供，固定为 false。
 */
export interface DshCapabilities {
  /** 子 agent 支持 outputSchema，并在 result.structured 返回校验后的结果。 */
  structuredSubagentOutput: boolean
  /** 提供 sessionQuery.readSession/listSessions。 */
  sessionQuery: boolean
  /** 声明式状态图（阶段、转移、持久化、工具可见性）由 DSH 执行。 */
  nativeStateGraph: boolean
  /** 支持分段上下文注入且压缩后仍可重建。 */
  contextSections: boolean
}

interface CapabilityContext {
  subagents?: {
    getProvider?: (name: string) =>
      | { capabilities?: { outputSchema?: boolean } }
      | undefined
  }
  sessionQuery?: { readSession?: unknown }
  systemPrompt?: { section?: unknown; context?: unknown }
  on?: unknown
}

export function detectDshCapabilities(ctx: unknown): DshCapabilities {
  const api = (ctx ?? {}) as CapabilityContext
  const provider = api.subagents?.getProvider?.("spawn")
  return {
    structuredSubagentOutput: provider?.capabilities?.outputSchema === true,
    sessionQuery: typeof api.sessionQuery?.readSession === "function",
    nativeStateGraph: false,
    contextSections:
      typeof api.systemPrompt?.section === "function" && typeof api.on === "function",
  }
}

export function supportsStructuredSubagentOutput(ctx: unknown): boolean {
  return detectDshCapabilities(ctx).structuredSubagentOutput
}
