/** metadata/query scope=targets 的纯映射：把服务端 TargetView 归一成解析候选。 */

export type TargetView = {
  serviceType?: string
  componentId?: string
  ref?: Record<string, string>
  name?: string
  state?: string
}

export type DiscoveredTarget = {
  engine: "spark" | "flink"
  refs: Record<string, string>
  name: string
  state: string
}

export function normalizeDiscoveredTargets(targets: TargetView[]): DiscoveredTarget[] {
  return targets
    .map((target) => {
      const engine = target.serviceType === "flink" ? "flink" : target.serviceType === "spark" ? "spark" : null
      if (!engine) return null
      const refs: Record<string, string> = { ...(target.ref ?? {}) }
      if (engine === "spark" && refs.applicationId && !refs.appId) {
        refs.appId = refs.applicationId
      }
      return {
        engine,
        refs,
        name: target.name ?? "",
        state: target.state ?? "UNKNOWN",
      }
    })
    .filter((target): target is DiscoveredTarget => target !== null)
}

/** exact / ambiguous / none；ambiguity 由调用方返回 D02，不允许自行挑第一条。 */
export function discoveredStatus(targets: DiscoveredTarget[]): "ok" | "ambiguous" | "none" {
  if (targets.length === 0) return "none"
  return targets.length > 1 ? "ambiguous" : "ok"
}
