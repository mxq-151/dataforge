/**
 * S0.5 数据摸底（业务 run 必跑、只读、有界）。
 *
 * 引擎已抽到 `lib/inventory.ts`；本文件只保留业务 run 的职责：
 * - 依赖 S0 建立的 active run，结果写 run 目录下的 `data-inventory.json`；
 * - 记业务预算、刷新派生状态；
 * - 可选复用临时探索 run 的 `probeId` 证据。
 *
 * 边界（写死在代码里，不指望模型记住远处的小字）：
 * - 只读：只走 `/api/asset/**` 与 `/api/metadata/indicators/**`，不写任何平台数据；
 * - 有界：检索 ≤5 次、表 ≤25 张、HTTP 调用总数 ≤32、单次 8s，预览 ≤2 张且默认关闭；
 * - 失败可降级：auth/unavailable/业务错误都落 status 与 gaps，不中断写作，也不编造；
 * - 预览只落聚合（行数/列名/空值数/去重数），**不落原始值**；
 * - 不默认传 env：env 按库名后缀过滤，无后缀库会被整体筛掉，容易误判成「没有数据」。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { workPath, writeJsonAtomic } from "../lib/constants"
import { refreshRunState } from "../lib/run-state"
import { budgetNote, spendAdvisory } from "../lib/budget"
import { toolFail, toolResult } from "../lib/result"
import {
  MAX_TABLES_DEFAULT,
  MAX_TABLES_LIMIT,
  collectInventory,
  inventoryPayload,
  normalizeKeywords,
} from "../lib/inventory"
import { isSafeProbeId, mergeProbeInventory, probeEvidencePath, readProbeInventory } from "../lib/probes"

export default tool({
  description:
    "S0.5 只读数据摸底：按业务词检索资产目录，读取相关表结构与负责人、已有指标、质量摘要，可选读取样例预览的聚合统计；"
    + "结果写入 run 目录下的 data-inventory.json。有界（检索≤5、单次最多 50 条候选、表≤25、HTTP≤32、单次8s），预览默认关闭、质量摘要默认开启；"
    + "按库枚举传 databaseName 走 retrieval 接口（可稳定列出库内表），成功后不再重复关键词检索；"
    + "超出限制会返回 candidates/truncation 标记；auth/unavailable/业务错误只降级不中断写作，禁止编造。可选 probeId 复用临时探索证据。",
  args: {
    businessName: z.string().min(1).describe("业务名称，作为首选检索词"),
    requestText: z.string().optional().describe("用户需求描述，仅用于落盘留痕，不直接当检索词"),
    keywords: z
      .array(z.string().min(1))
      .max(5)
      .optional()
      .describe("补充检索词（业务名之外，最多 2 个更稳），由编排器从需求描述提炼"),
    databaseName: z
      .string()
      .optional()
      .describe("按库枚举的库名（如 test_db）；走 /api/agent/retrieval/tables，能稳定列出库内表"),
    maxTables: z
      .number()
      .int()
      .min(1)
      .max(MAX_TABLES_LIMIT)
      .optional()
      .describe(`最多读取多少张表，默认 ${MAX_TABLES_DEFAULT}，上限 ${MAX_TABLES_LIMIT}`),
    includeQuality: z.boolean().optional().describe("是否读取质量摘要，默认 true"),
    includePreview: z.boolean().optional().describe("是否读取样例预览聚合，默认 false（依赖 Kyuubi 实际执行）"),
    env: z
      .string()
      .optional()
      .describe("仅在用户明确指定环境时传；env 按库名后缀过滤，无后缀库会被整体筛掉"),
    probeId: z
      .string()
      .optional()
      .describe("复用 probe-catalog 生成的临时探索证据（probeId）；业务名确认后传入即可"),
  },
  async execute(args, context) {
    const root = context.directory
    const keywords = normalizeKeywords([args.businessName, ...(args.keywords ?? [])])

    if (keywords.length === 0) {
      const message = "businessName 与 keywords 均为空，无法摸底"
      return toolFail("E00_INVENTORY_BAD_REQUEST", message, {
        // dw-dev 同款兼容：老调用方仍读 `error`，新调用方读 `message`。
        error: message,
        status: "bad_request",
        source: "asset-catalog",
        keywords,
        file: null,
        budget: budgetNote(root),
        note: "先向用户确认业务名称，再调用 data-inventory。",
      })
    }

    if (args.probeId && !isSafeProbeId(args.probeId)) {
      return toolFail("E_PROBE_INVALID", `probeId 非法：${args.probeId}`, {
        probeId: args.probeId,
        status: "bad_request",
        hint: "probeId 应形如 probe-<时间戳>-<随机串>；请从 probe-catalog 的返回值原样复制。",
      })
    }

    const collected = await collectInventory({
      keywords,
      databaseName: args.databaseName,
      businessName: args.businessName,
      requestText: args.requestText,
      env: args.env,
      maxTables: args.maxTables,
      includeQuality: args.includeQuality,
      includePreview: args.includePreview,
      spend: () => spendAdvisory(root, { calls: 1 }, "data-inventory"),
    })

    const full = collected.full
    let probe: unknown = null

    if (args.probeId) {
      const file = probeEvidencePath(root, args.probeId)
      const probeInventory = readProbeInventory(root, args.probeId)
      if (!probeInventory) {
        return toolFail("E_PROBE_NOT_FOUND", `找不到 probe 证据：${args.probeId}`, {
          probeId: args.probeId,
          path: file,
          hint: "probe 可能已被清理（默认保留 7 天、最多 20 个）。重新调用 probe-catalog，或去掉 probeId 按业务名重新摸底。",
        })
      }
      mergeProbeInventory(full, probeInventory, args.probeId, file)
      probe = (full as unknown as { probe?: unknown }).probe ?? { probeId: args.probeId, path: file }
    }

    const payload = inventoryPayload(full)
    writeJsonAtomic(workPath(root, "data-inventory.json"), full)
    refreshRunState(root)

    return toolResult({
      ok: payload.status === "ok" || payload.status === "partial",
      status: payload.status,
      source: payload.source,
      env: payload.env,
      keywords: payload.keywords,
      stats: payload.stats,
      candidates: payload.candidates,
      truncation: payload.truncation,
      tables: payload.tables,
      domains: payload.domains,
      indicators: payload.indicators,
      quality: payload.quality,
      previews: payload.previews,
      evidence: payload.evidence,
      errors: payload.errors,
      gaps: payload.gaps,
      requirements: payload.requirements,
      note: payload.note,
      file: workPath(root, "data-inventory.json"),
      budget: budgetNote(root),
      probe,
    }, { maxBytes: 64 * 1024 })
  },
})
