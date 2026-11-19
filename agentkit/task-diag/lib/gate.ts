/**
 * 校验/门禁类失败的「上游判定」上下文（纯函数，可单测）。
 *
 * 失败案例里真正的误判来源：把校验器日志里的 produced_total 绝对值当成「本批次产量」，
 * 又只拿到 1~2 个快照，就把「生产端停止」当成根因收口。
 *
 * 这里做两件确定性的事：
 * 1. 从校验器日志中抽取表/分区/时间窗/诊断字段与每次 offset 快照；
 * 2. 对快照做差分：绝对值是 topic **生命周期累计**，只有窗口内增量与逐分区增量能说明生产是否停止。
 */

export type OffsetSnapshot = {
  observedAt?: string
  producedTotal?: number
  consumedTotal?: number
  lagTotal?: number
  endOffsets: Record<string, number>
  committedOffsets: Record<string, number>
}

export type GateContext = {
  detected: boolean
  code?: string
  reason?: string
  table?: string
  partition?: string
  timeRange?: string
  expectedRowsFullMinute?: number
  expectedRowsMinimum?: number
  partitionExists?: boolean
  actualRows?: number
  knownPartitionCount?: number
  nearestPartitions: string[]
  topic?: string
  group?: string
  exitCode?: number
  snapshots: OffsetSnapshot[]
}

const TS_RE = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)/

function num(pattern: RegExp, text: string): number | undefined {
  const match = pattern.exec(text)
  if (!match) return undefined
  const parsed = Number(match[1])
  return Number.isFinite(parsed) ? parsed : undefined
}

function bool(pattern: RegExp, text: string): boolean | undefined {
  const match = pattern.exec(text)
  if (!match) return undefined
  return match[1].toLowerCase() === "true"
}

function pairMap(text: string): Record<string, number> {
  const out: Record<string, number> = {}
  const re = /\((\d+),(\d+)\)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    out[match[1]] = Number(match[2])
  }
  return out
}

function bracketList(text: string): string[] {
  const match = /nearest_partitions=\[([^\]]*)\]/.exec(text)
  if (!match) return []
  return match[1]
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * 解析校验器日志。可传多份日志（不同 DS 实例），快照按出现顺序合并。
 * 只要出现 VALIDATION_FAILED / VALIDATION_DIAGNOSTICS / READ_CHECK_FAILED 任一，即视为门禁失败。
 */
export function extractGateContext(lines: string[]): GateContext {
  const ctx: GateContext = { detected: false, nearestPartitions: [], snapshots: [] }

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue

    if (/VALIDATION_FAILED|VALIDATION_DIAGNOSTICS|READ_CHECK_FAILED/.test(line)) ctx.detected = true

    const codeMatch = /VALIDATION_FAILED\s+code=(\S+)/.exec(line)
    if (codeMatch) ctx.code = codeMatch[1]

    const reasonMatch = /VALIDATION_FAILED\s+code=\S+\s+reason=(.+)$/.exec(line)
    if (reasonMatch) ctx.reason = reasonMatch[1].trim()

    const tableMatch = /(?:VALIDATION_FAILED_DETAIL|VALIDATION_DIAGNOSTICS).*?\btable=(\S+)/.exec(line)
    if (tableMatch) ctx.table = tableMatch[1]

    const partitionMatch = /(?:VALIDATION_FAILED_DETAIL|VALIDATION_DIAGNOSTICS).*?\bpartition=(\S+)/.exec(line)
      ?? /partition=(\S+)\s+->/.exec(line)
    if (partitionMatch) ctx.partition = partitionMatch[1]

    const rangeMatch = /time_range=(\[[^\]]+\])/.exec(line)
    if (rangeMatch) ctx.timeRange = rangeMatch[1]

    const expectedFull = num(/expected_rows_full_minute=(\d+)/, line)
    if (expectedFull !== undefined) ctx.expectedRowsFullMinute = expectedFull
    const expectedMin = num(/expected_rows_minimum=(\d+)/, line)
    if (expectedMin !== undefined) ctx.expectedRowsMinimum = expectedMin

    const exists = bool(/partition_exists=(true|false)/, line)
    if (exists !== undefined) ctx.partitionExists = exists
    const rows = num(/actual_rows=(\d+)/, line)
    if (rows !== undefined) ctx.actualRows = rows
    const known = num(/known_partition_count=(\d+)/, line)
    if (known !== undefined) ctx.knownPartitionCount = known
    if (/nearest_partitions=/.test(line)) ctx.nearestPartitions = bracketList(line)

    const topicMatch = /kafka_topic=(\S+)/.exec(line)
    if (topicMatch) ctx.topic = topicMatch[1]
    const groupMatch = /kafka_group=(\S+)/.exec(line)
    if (groupMatch) ctx.group = groupMatch[1]

    const exit = num(/exitStatusCode[:=](\d+)/, line)
    if (exit !== undefined) ctx.exitCode = exit

    const produced = num(/produced_total=(\d+)/, line)
    if (produced !== undefined) {
      const tsMatch = TS_RE.exec(line)
      ctx.snapshots.push({
        observedAt: tsMatch ? tsMatch[1].replace(" ", "T") : undefined,
        producedTotal: produced,
        consumedTotal: num(/consumed_total=(\d+)/, line),
        lagTotal: num(/lag_total=(\d+)/, line),
        endOffsets: {},
        committedOffsets: {},
      })
    }

    if (/kafka_end_offsets=/.test(line)) {
      const snapshot = ctx.snapshots[ctx.snapshots.length - 1]
      const offsets = pairMap(line)
      if (snapshot) snapshot.endOffsets = offsets
    }
    if (/kafka_committed_offsets=/.test(line)) {
      const snapshot = ctx.snapshots[ctx.snapshots.length - 1]
      const offsets = pairMap(line)
      if (snapshot) snapshot.committedOffsets = offsets
    }
  }

  return ctx
}

/**
 * 合并两次校验器日志的解析结果。
 *
 * 真实案例中两个 offset 快照来自**不同 DS 实例**（131 在 00:09:44，133 在 00:10:36），
 * 单次 diag_collect_logs 只能拿到一个；必须按 observedAt 去重合并，否则永远只有一个快照。
 */
export function mergeGateContext(previous: GateContext | null, next: GateContext): GateContext {
  if (!previous) return next
  const merged: GateContext = {
    detected: previous.detected || next.detected,
    code: next.code ?? previous.code,
    reason: next.reason ?? previous.reason,
    table: next.table ?? previous.table,
    partition: next.partition ?? previous.partition,
    timeRange: next.timeRange ?? previous.timeRange,
    expectedRowsFullMinute: next.expectedRowsFullMinute ?? previous.expectedRowsFullMinute,
    expectedRowsMinimum: next.expectedRowsMinimum ?? previous.expectedRowsMinimum,
    partitionExists: next.partitionExists ?? previous.partitionExists,
    actualRows: next.actualRows ?? previous.actualRows,
    knownPartitionCount: next.knownPartitionCount ?? previous.knownPartitionCount,
    nearestPartitions: next.nearestPartitions.length > 0 ? next.nearestPartitions : previous.nearestPartitions,
    topic: next.topic ?? previous.topic,
    group: next.group ?? previous.group,
    exitCode: next.exitCode ?? previous.exitCode,
    snapshots: [],
  }
  const seen = new Set<string>()
  for (const snapshot of [...previous.snapshots, ...next.snapshots]) {
    const key = `${snapshot.observedAt ?? ""}|${snapshot.producedTotal ?? ""}|${JSON.stringify(snapshot.endOffsets)}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.snapshots.push(snapshot)
  }
  merged.snapshots.sort((a, b) => (a.observedAt ?? "").localeCompare(b.observedAt ?? ""))
  return merged
}

export type OffsetGrowth = {
  /** 快照数量；<2 时无法判断增长，growthAvailable=false。 */
  sampleCount: number
  growthAvailable: boolean
  windowSeconds?: number
  /** topic 生命周期累计值（绝对值，不能当成单次产量）。 */
  producedTotal?: number
  /** 窗口内 produced_total 增量。 */
  producedDelta?: number
  /** 逐分区 end-offset 增量（分区集合取并集，缺失按 0 计）。 */
  perPartitionDelta: Record<string, number>
  /** 两次以上快照的 produced_total 与 end offsets 都未增长。 */
  stalled: boolean | null
  observations: { observedAt?: string; producedTotal?: number }[]
}

function secondsBetween(a?: string, b?: string): number | undefined {
  if (!a || !b) return undefined
  const start = Date.parse(a)
  const end = Date.parse(b)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.max(0, Math.round((end - start) / 1000))
}

/**
 * 计算 offset 增长。stalled 只有在 ≥2 次快照且增量全为 0 时才为 true；
 * 单快照返回 null，禁止用「没增长」下结论。
 */
export function offsetGrowth(snapshots: OffsetSnapshot[]): OffsetGrowth {
  const observations = snapshots.map((item) => ({
    observedAt: item.observedAt,
    producedTotal: item.producedTotal,
  }))
  if (snapshots.length < 2) {
    return {
      sampleCount: snapshots.length,
      growthAvailable: false,
      producedTotal: snapshots[0]?.producedTotal,
      perPartitionDelta: {},
      stalled: null,
      observations,
    }
  }

  const first = snapshots[0]
  const last = snapshots[snapshots.length - 1]
  const perPartitionDelta: Record<string, number> = {}
  const partitions = new Set<string>([
    ...Object.keys(first.endOffsets),
    ...Object.keys(last.endOffsets),
  ])
  for (const partition of partitions) {
    perPartitionDelta[partition] = (last.endOffsets[partition] ?? 0) - (first.endOffsets[partition] ?? 0)
  }
  const producedDelta =
    first.producedTotal !== undefined && last.producedTotal !== undefined
      ? last.producedTotal - first.producedTotal
      : undefined
  const partitionGrowth = Object.values(perPartitionDelta).reduce((sum, item) => sum + item, 0)
  const stalled = (producedDelta ?? partitionGrowth) === 0 && partitionGrowth === 0

  return {
    sampleCount: snapshots.length,
    growthAvailable: true,
    windowSeconds: secondsBetween(first.observedAt, last.observedAt),
    producedTotal: last.producedTotal,
    producedDelta,
    perPartitionDelta,
    stalled,
    observations,
  }
}
