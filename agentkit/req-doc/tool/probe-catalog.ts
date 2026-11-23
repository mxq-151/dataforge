/**
 * probe-catalog：S0 之前的可选数据探索。
 *
 * 用途：用户只给库名、主题词或关键词（如「先看一眼 test_db 里这 25 张表的业务主题」）时，
 * 先摸清平台真实有什么，**不建业务 run、不生成任何交付文档**。
 *
 * 证据落在机器级 procs 的 `probes/<probeId>/`，不占 `runs/` 与 `activeByKit`。
 * 用户确认业务名后，把 `probeId` 传给 `data-inventory` 复用证据。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  MAX_TABLES_DEFAULT,
  MAX_TABLES_LIMIT,
  collectInventory,
  inventoryPayload,
  normalizeKeywords,
} from "../lib/inventory"
import {
  MAX_PROBES,
  PROBE_TTL_DAYS,
  newProbeId,
  probeDir,
  probeEvidencePath,
  pruneProbes,
  writeProbe,
} from "../lib/probes"
import { toolResult } from "../lib/result"
import { writeJsonAtomic } from "../lib/constants"

export default tool({
  description:
    "临时数据探索（probe 模式）：只按库名/主题词/关键词检索资产目录，证据写入 procs 的 probes/<probeId>/；"
    + "不建业务 run、不写 docs、不生成交付映射，也不占用 activeByKit。用户确认业务名后把 probeId 传给 data-inventory 复用。"
    + "只读且同样有界（检索≤3、表≤8、HTTP≤14），失败显式降级，禁止编造。",
  args: {
    keywords: z.array(z.string().min(1)).min(1).max(5).describe("探索关键词，如库名、业务主题、表名的一部分"),
    databaseName: z.string().optional().describe("库名；会作为首选检索词，并记入 probe 清单"),
    topic: z.string().optional().describe("主题域（可选），用于缩小范围与留痕"),
    maxTables: z
      .number()
      .int()
      .min(1)
      .max(MAX_TABLES_LIMIT)
      .optional()
      .describe(`最多读取多少张表，默认 ${MAX_TABLES_DEFAULT}，上限 ${MAX_TABLES_LIMIT}`),
    includeQuality: z.boolean().optional().describe("是否读取质量摘要，默认 true"),
    includePreview: z.boolean().optional().describe("是否读取样例预览聚合，默认 false"),
    env: z.string().optional().describe("仅在用户明确指定环境时传；env 按库名后缀过滤"),
    note: z.string().max(300).optional().describe("本次探索的用途备注，仅留痕"),
  },
  async execute(args, context) {
    const root = context.directory
    const keywords = normalizeKeywords([args.databaseName, ...(args.keywords ?? [])])
    if (keywords.length === 0) {
      return JSON.stringify({
        ok: false,
        code: "E_PROBE_BAD_REQUEST",
        status: "bad_request",
        message: "至少给一个 keyword 或 databaseName",
        hint: "用库名/主题词/业务词再试；不要用空关键词建 probe。",
      })
    }

    // 先清理，再建新 probe：最多保留 20 个、超过 7 天的删除。
    const cleanup = pruneProbes(root)
    const probeId = newProbeId()
    const evidencePath = probeEvidencePath(root, probeId)

    const collected = await collectInventory({
      keywords,
      businessName: "",
      requestText: args.note ?? "",
      env: args.env,
      maxTables: args.maxTables,
      includeQuality: args.includeQuality,
      includePreview: args.includePreview,
    })
    const full = collected.full
    writeJsonAtomic(evidencePath, full)
    writeProbe(root, {
      probeId,
      keywords,
      databaseName: args.databaseName ?? null,
      topic: args.topic ?? null,
      env: args.env ?? null,
      note: args.note ?? null,
      status: full.status,
      evidencePath,
      tableCount: full.stats.tableCount,
      indicatorCount: full.stats.indicatorCount,
    })

    const payload = inventoryPayload(full)
    return toolResult({
      ok: payload.status === "ok" || payload.status === "partial",
      probeId,
      probeRoot: probeDir(root, probeId),
      evidencePath,
      file: evidencePath,
      status: payload.status,
      source: payload.source,
      env: payload.env,
      keywords: payload.keywords,
      stats: payload.stats,
      tables: payload.tables,
      indicators: payload.indicators,
      quality: payload.quality,
      previews: payload.previews,
      evidence: payload.evidence,
      errors: payload.errors,
      gaps: payload.gaps,
      requirements: payload.requirements,
      cleanup: { deleted: cleanup.deleted, kept: cleanup.kept.length, ttlDays: PROBE_TTL_DAYS, maxProbes: MAX_PROBES },
      createdBusinessRun: false,
      generatedDocs: false,
      note:
        "这是临时探索，未创建业务 run、未生成任何交付文档。"
        + "把候选表/指标/质量摘要展示给用户；确认业务名后再走 extract-context，并在 S0.5 把 probeId 传给 data-inventory 复用证据。",
    })
  },
})
