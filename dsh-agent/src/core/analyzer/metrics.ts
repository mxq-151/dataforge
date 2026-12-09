/** df-analyzer 指标（00 §9.2）：消费 .vds/events.jsonl（平台语义事件）产出指标与报告。
 * token 成本类指标依赖 dsh 会话日志（Trajectory），由 analyze 模式经 session-log 读取；
 * 本模块产出事件可推导的全部指标（循环效率/质量/人工干预/消耗分布）。
 */
import fs from "node:fs"
import path from "node:path"
import type { EventLog, PlatformEvent } from "../../sdk/event-log"

export interface AnalyzerMetrics {
  range: { from?: string; to?: string }
  versions: { total: number; agent: number; user: number; platform: number }
  patches: number
  blocksPatched: number
  /** 校验往返（draft.created + committed 次数近似；精确值由 dsh 会话日志补齐）。 */
  ontologyWrites: { drafts: number; commits: number }
  /** 手改/人工干预。 */
  humanIntervention: { userEdits: number; brokenBlocks: number; staleEntities: number; staleCleared: number }
  /** 质量信号。 */
  schemaSyncs: number
  releases: number[]
  /** 事件分布（type → count），用于消耗分布定位。 */
  eventCounts: Record<string, number>
}

function inRange(event: PlatformEvent, range: { from?: string; to?: string }): boolean {
  if (range.from && event.ts < range.from) return false
  if (range.to && event.ts > range.to) return false
  return true
}

export function computeMetrics(log: EventLog, range: { from?: string; to?: string } = {}): AnalyzerMetrics {
  const events = log.read().filter((e) => inRange(e, range))
  const counts: Record<string, number> = {}
  const metrics: AnalyzerMetrics = {
    range,
    versions: { total: 0, agent: 0, user: 0, platform: 0 },
    patches: 0,
    blocksPatched: 0,
    ontologyWrites: { drafts: 0, commits: 0 },
    humanIntervention: { userEdits: 0, brokenBlocks: 0, staleEntities: 0, staleCleared: 0 },
    schemaSyncs: 0,
    releases: [],
    eventCounts: counts,
  }
  const patchedBlocks = new Set<string>()
  for (const e of events) {
    counts[e.type] = (counts[e.type] ?? 0) + 1
    switch (e.type) {
      case "vds.version.committed": {
        metrics.versions.total += 1
        const author = String(e["author"] ?? "agent")
        if (author === "user") metrics.versions.user += 1
        else if (author === "platform") metrics.versions.platform += 1
        else metrics.versions.agent += 1
        break
      }
      case "vds.block.patched":
        metrics.patches += 1
        if (typeof e["blockId"] === "string") patchedBlocks.add(e["blockId"])
        break
      case "ontology.draft.created":
        metrics.ontologyWrites.drafts += Number(e["count"] ?? 1)
        break
      case "ontology.committed":
        metrics.ontologyWrites.commits += 1
        break
      case "watcher.artifact.edit":
        metrics.humanIntervention.userEdits += 1
        break
      case "watcher.block.broken":
        metrics.humanIntervention.brokenBlocks += 1
        break
      case "watcher.entity.stale":
        metrics.humanIntervention.staleEntities += 1
        break
      case "watcher.entity.stale.cleared":
        metrics.humanIntervention.staleCleared += 1
        break
      case "ontology.schema.synced":
        metrics.schemaSyncs += 1
        break
      case "ontology.released":
        if (typeof e["publishVersion"] === "number") metrics.releases.push(e["publishVersion"])
        break
    }
  }
  metrics.blocksPatched = patchedBlocks.size
  return metrics
}

export interface ForkPlan {
  /** 基于 dsh 会话重放（原生能力）；此处产出重放输入描述。 */
  baseRunId: string
  note: string
  replacements?: Record<string, unknown>
}

export function forkPlan(baseRunId: string, replacements?: Record<string, unknown>): ForkPlan {
  return {
    baseRunId,
    note: "使用 dsh 原生会话重放：以 baseRunId 的 Trajectory 输入重放，替换 prompt/工具策略/模型版本后对比 analyzer_report 三列指标",
    replacements,
  }
}

/** 回放对比报告（00 §9.3）：A/B 两份指标的三列对比。 */
export function compareReports(before: AnalyzerMetrics, after: AnalyzerMetrics): Record<string, { before: number; after: number; delta: number }> {
  const row = (b: number, a: number) => ({ before: b, after: a, delta: a - b })
  return {
    "versions.total": row(before.versions.total, after.versions.total),
    "patches": row(before.patches, after.patches),
    "ontologyWrites.drafts": row(before.ontologyWrites.drafts, after.ontologyWrites.drafts),
    "humanIntervention.userEdits": row(before.humanIntervention.userEdits, after.humanIntervention.userEdits),
    "humanIntervention.brokenBlocks": row(before.humanIntervention.brokenBlocks, after.humanIntervention.brokenBlocks),
  }
}

/** 事件文件定位（analyze 模式 CLI 报告入口也可用）。 */
export function defaultEventLogPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".vds", "events.jsonl")
}

export function readEventsFile(file: string): PlatformEvent[] {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as PlatformEvent)
}
