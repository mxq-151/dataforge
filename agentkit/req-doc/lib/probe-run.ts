/**
 * 执行一次临时探索 run（probe）：检索 + 有界详情 + 写 evidence + 清理。
 *
 * 供 `probe-catalog` 与 `extract-context` 的探索兜底复用，保证两条入口行为一致：
 * - 不建业务 run、不写 docs；
 * - 证据落 `probes/<probeId>/`；
 * - 创建后立刻 prune，保证目录总数不超上限。
 */
import { writeJsonAtomic } from "./constants"
import {
  MAX_TABLES_DEFAULT,
  MAX_TABLES_LIMIT,
  collectInventory,
  inventoryPayload,
  normalizeKeywords,
  type CollectInventoryResult,
} from "./inventory"
import {
  MAX_PROBES,
  PROBE_TTL_DAYS,
  newProbeId,
  probeDir,
  probeEvidencePath,
  pruneProbes,
  writeProbe,
  type ProbeManifest,
} from "./probes"

export type ProbeRunOptions = {
  keywords: string[]
  databaseName?: string
  topic?: string
  env?: string
  note?: string
  maxTables?: number
  includeQuality?: boolean
  includePreview?: boolean
}

export type ProbeRunResult = {
  probeId: string
  probeRoot: string
  evidencePath: string
  manifest: ProbeManifest
  payload: CollectInventoryResult["payload"]
  cleanup: { deleted: string[]; kept: number; ttlDays: number; maxProbes: number }
}

/** 关键词上限与 collectInventory 的检索预算保持一致。 */
export function probeKeywords(input: ProbeRunOptions): string[] {
  return normalizeKeywords([input.databaseName, input.topic, ...(input.keywords ?? [])])
}

export async function runProbe(root: string, options: ProbeRunOptions): Promise<ProbeRunResult> {
  const keywords = probeKeywords(options)
  if (keywords.length === 0) throw new Error("PROBE_KEYWORDS_EMPTY")

  const maxTables = Math.min(options.maxTables ?? MAX_TABLES_DEFAULT, MAX_TABLES_LIMIT)
  const collected = await collectInventory({
    keywords,
    databaseName: options.databaseName,
    businessName: "",
    requestText: options.note ?? "",
    env: options.env,
    maxTables,
    includeQuality: options.includeQuality,
    includePreview: options.includePreview,
  })

  const probeId = newProbeId()
  const evidencePath = probeEvidencePath(root, probeId)
  writeJsonAtomic(evidencePath, collected.full)
  const manifest = writeProbe(root, {
    probeId,
    keywords,
    databaseName: options.databaseName ?? null,
    topic: options.topic ?? null,
    env: options.env ?? null,
    note: options.note ?? null,
    status: collected.full.status,
    evidencePath,
    tableCount: collected.full.stats.tableCount,
    indicatorCount: collected.full.stats.indicatorCount,
  })

  // 先写后清：避免「先 prune 到 20 再新建」导致实际 21 个。
  const cleanup = pruneProbes(root)

  return {
    probeId,
    probeRoot: probeDir(root, probeId),
    evidencePath,
    manifest,
    payload: inventoryPayload(collected.full),
    cleanup: {
      deleted: cleanup.deleted,
      kept: cleanup.kept.length,
      ttlDays: PROBE_TTL_DAYS,
      maxProbes: MAX_PROBES,
    },
  }
}

const STOP_WORDS = new Set([
  "看下",
  "看一眼",
  "看看",
  "看一下",
  "查一下",
  "查下",
  "查查",
  "摸一下",
  "盘点",
  "梳理",
  "扫一遍",
  "过一遍",
  "列一下",
  "列出",
  "找出",
  "有哪些",
  "有多少",
  "几个",
  "几张",
  "里",
  "中",
  "内",
  "的",
  "表",
  "库",
  "数据库",
  "主题",
  "数据",
  "业务",
  "相关",
  "帮我",
  "请",
  "先",
  "麻烦",
])

/**
 * 从被判为探索的一句话里提取可检索的关键词。
 * 例：「看下 test_db 的表」→ `["test_db"]`；「看看订单相关表」→ `["订单"]`。
 */
export function probeKeywordsFromInput(raw: string): string[] {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(
      /^(先|请|帮我|麻烦|我想|我想要|想要)?\s*(看一眼|看看|看一下|看下|查一下|查下|查查|摸一下|摸一摸|盘点|梳理|扫一遍|过一遍|列一下|列出|找出)\s*/,
      "",
    )
    .replace(/(相关|的)?(表|库|指标|主题|数据)$/, "")
    .trim()

  const tokens = cleaned
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token))
    .filter((token) => {
      if (/[A-Za-z0-9_]/.test(token)) return true
      // 以这些词开头的长中文片段通常是「里有哪些表」之类，不是业务词。
      return !/^(看|查|摸|盘|梳|列|找|先|请|帮|麻烦|我|想|要|这|那|里|的|表|库|数据库)/.test(token)
    })

  const values = [...new Set(tokens)].slice(0, 5)
  if (values.length) return values
  const fallback = cleaned || String(raw ?? "").trim()
  return fallback ? [fallback.slice(0, 200)] : []
}
