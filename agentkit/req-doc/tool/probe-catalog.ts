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
import { MAX_TABLES_DEFAULT, MAX_TABLES_LIMIT } from "../lib/inventory"
import { probeKeywords, runProbe } from "../lib/probe-run"
import { toolResult } from "../lib/result"

export default tool({
  description:
    "临时数据探索（probe 模式）：按库名/主题词/关键词检索资产目录，证据写入 procs 的 probes/<probeId>/；"
    + "不建业务 run、不写 docs、不生成交付映射，也不占用 activeByKit。用户确认业务名后把 probeId 传给 data-inventory 复用。"
    + "有界：检索≤5 次、单次最多 50 条候选、最多读取 25 张表详情、HTTP≤32；超出会返回 truncation 标记，失败显式降级，禁止编造。",
  args: {
    keywords: z.array(z.string().min(1)).min(1).max(5).describe("探索关键词，如库名、业务主题、表名的一部分"),
    databaseName: z.string().optional().describe("库名；会作为首选检索词，并记入 probe 清单"),
    topic: z.string().optional().describe("主题域（可选）；会参与检索并记入 probe 清单"),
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
    if (probeKeywords({ keywords: args.keywords, databaseName: args.databaseName, topic: args.topic }).length === 0) {
      return JSON.stringify({
        ok: false,
        code: "E_PROBE_BAD_REQUEST",
        status: "bad_request",
        message: "至少给一个非空 keyword、databaseName 或 topic",
        hint: "用库名/主题词/业务词再试；不要用空关键词建 probe。",
      })
    }

    const probe = await runProbe(root, {
      keywords: args.keywords,
      databaseName: args.databaseName,
      topic: args.topic,
      env: args.env,
      note: args.note,
      maxTables: args.maxTables,
      includeQuality: args.includeQuality,
      includePreview: args.includePreview,
    })
    const payload = probe.payload

    return toolResult({
      ok: payload.status === "ok" || payload.status === "partial",
      probeId: probe.probeId,
      probeRoot: probe.probeRoot,
      evidencePath: probe.evidencePath,
      file: probe.evidencePath,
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
      cleanup: probe.cleanup,
      createdBusinessRun: false,
      generatedDocs: false,
      note:
        "这是临时探索，未创建业务 run、未生成任何交付文档。"
        + "把候选表/指标/质量摘要展示给用户；确认业务名后再走 extract-context，并在 S0.5 把 probeId 传给 data-inventory 复用证据。",
    }, { maxBytes: 64 * 1024 })
  },
})
