/**
 * code-plan：登记结构化编码计划，并按表白名单与文档指标编码机械校验。
 *
 * 表白名单 = 发布版资产清单（code-context 已并入缓存；缓存为空时本工具补拉一次）
 * ∪ 文档设计表（ctx.input.expectedTables 交接 + designTables 参数显式登记）。
 * - expectedTables 已交接：plan.tables 越界 → toolFail(E_TABLE_NOT_DECLARED)，
 *   ok=false 状态不推进，模型必须改计划；
 * - 未交接：越界只给 warning（设计期新表不在发布版资产里是正常情况），
 *   避免裸跑被硬卡死。
 *
 * 指标对齐：plan.metrics ⊆ 文档第 5 章指标编码（code-load-doc 提取缓存）——
 * 文档里没有的指标 → E_METRIC_NOT_DECLARED；文档没有指标编码时跳过并警告。
 */
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import { successObjectSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolDefinition } from "../../types"
import { requireNonEmpty } from "../../../shared/lib/context"
import { toolFail } from "../../../shared/lib/http"
import {
  designModelTables,
  fetchPublishedTables,
  getWhitelist,
  mergeWhitelist,
  stringArrayFrom,
  tableViolations,
} from "../lib/whitelist"
import {
  declaredDesignTables,
  metricChangesFromLedger,
  plannedScopeHash,
  readVerifiedDocLedger,
  workspaceScopeHash,
} from "../lib/doc-ledger"
import {
  validateRequirementCoverage,
  type RequirementCoverage,
} from "../lib/requirement-coverage"
import { isAllowedPlanPath } from "../../../shared/code-artifact/code-structure"
import { isProcessingMode, processingModeFileIssues, recommendSparkStyle, type ProcessingMode } from "../lib/processing-mode"

export const planTool: ToolDefinition<
  {
    tables: string[]
    metrics: string[]
    steps: string[]
    designTables?: string[]
    requirementIds?: string[]
    requirementCoverage?: RequirementCoverage[]
    files?: string[]
    planReportRequired?: boolean
    noWorkBasis?: string | null
  },
  Record<string, unknown>
> = {
  name: "code-plan",
  description:
    "登记结构化编码计划：涉及表、指标、实施步骤。tables 按白名单（发布版资产 ∪ 文档设计表）机械校验：expectedTables 已交接时越界表直接失败（E_TABLE_NOT_DECLARED）；metrics 按文档第 5 章指标编码对齐：不在文档中的指标直接失败（E_METRIC_NOT_DECLARED）；designTables 用于登记文档第 8 章声明的目标表。",
  inputSchema: z.object({
    tables: z.array(z.string()).min(1),
    metrics: z.array(z.string()).default([]),
    steps: z.array(z.string()).min(1),
    designTables: z
      .array(z.string())
      .optional()
      .describe("文档第 8 章声明的目标表（设计侧）；不在发布版资产清单里的表必须在这里登记"),
    requirementIds: z.array(z.string()).optional().describe("兼容字段：本轮覆盖的需求 ID；不能替代 requirementCoverage"),
    requirementCoverage: z.array(z.object({
      requirementId: z.string().min(1),
      plannedFiles: z.array(z.string()).default([]),
      implementationSymbols: z.array(z.string()).optional(),
    })).optional().describe("每个新增/变更指标、清洗、质检、设计项的实现映射；plannedFiles 必须属于本轮 files"),
    files: z.array(z.string()).optional().describe("本轮预计新增/修改的文件；零变更时传空数组并给 noWorkBasis"),
    planReportRequired: z.boolean().optional().describe("是否必须生成并校验 plans/plan-report.json，不得在 review 临时决定"),
    noWorkBasis: z.string().nullable().optional().describe("无待实现项且当前 hash 证据齐全时的依据"),
  }),
  outputSchema: successObjectSchema({
    tables: z.array(z.string()),
    metrics: z.array(z.string()),
    steps: z.array(z.string()),
    files: z.array(z.string()),
    scopeHash: z.string().min(1),
    docHash: z.string().min(1),
    planReportRequired: z.boolean(),
    processingMode: z.string(),
  }),
  async execute(args, ctx) {
    const warnings: string[] = []
    let whitelist = getWhitelist(ctx.sessionId)
    if (!whitelist || whitelist.tables.size === 0) {
      // code-context 被跳过或读取失败时兜底补拉一次；失败降级为警告。
      const fetched = await fetchPublishedTables(ctx)
      if (fetched.tables.length > 0) {
        whitelist = mergeWhitelist(ctx.sessionId, fetched.tables, false)
      }
      warnings.push(...fetched.warnings)
    }
    const docHash = ctx.guardFacts?.docHash
    if (typeof docHash !== "string" || !docHash) {
      return toolFail("E_STATE_FACTS", "code-plan 缺少已读取的 docHash；先执行 code-load-doc", {
        missing: ["docHash"],
      })
    }
    const docPath = typeof ctx.guardFacts?.docPath === "string"
      ? ctx.guardFacts.docPath
      : typeof (ctx.input as { docPath?: unknown } | undefined)?.docPath === "string"
        ? (ctx.input as { docPath: string }).docPath
        : undefined
    if (!docPath) {
      return toolFail("E_LEDGER_INCOMPLETE", "code-plan 缺少 docPath，无法建立第 5～8 章需求台账；先执行 code-load-doc", {
        missing: ["docPath"],
      })
    }
    const verified = readVerifiedDocLedger(ctx.workspace, docPath, docHash, {
      designModelPath: typeof ctx.guardFacts?.designModelPath === "string"
        ? ctx.guardFacts.designModelPath
        : undefined,
      designModelHash: typeof ctx.guardFacts?.designModelHash === "string"
        ? ctx.guardFacts.designModelHash
        : undefined,
    })
    if (!verified.ledger) {
      return toolFail(verified.code ?? "E_REQUIREMENT_MODEL_INVALID", verified.message ?? "需求模型校验失败，禁止建立编码计划", {
        issues: verified.issues,
        modelPath: verified.modelPath,
        docPath,
        repair: "请回到 docs-agent 修复/重建结构化需求模型并重新审查后执行 code-load-doc。",
      })
    }
    const ledger = verified.ledger
    // 始终从当前已验证模型/上一正式模型重算，不信任可能跨 run 残留的缓存或 facts。
    const metricChanges = metricChangesFromLedger(ledger)
    // 设计表只能来自第 8 章/落盘设计模型，或上游可信 expectedTables；
    // 模型显式 designTables 与文档不一致时直接拒绝夹带，不做合并。
    const expectedTables = [
      ...new Set([
        ...stringArrayFrom(ctx.input, "expectedTables"),
        ...stringArrayFrom(ctx.guardFacts, "expectedTables"),
      ]),
    ]
    const documentTables = declaredDesignTables(ledger ?? undefined)
    const modelPath = typeof ctx.guardFacts?.designModelPath === "string"
      ? ctx.guardFacts.designModelPath
      : undefined
    let modelTables: string[] = []
    if (modelPath) {
      try {
        const resolved = path.resolve(ctx.workspace, modelPath)
        const relative = path.relative(path.resolve(ctx.workspace), resolved)
        if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
          modelTables = designModelTables(JSON.parse(fs.readFileSync(resolved, "utf8")))
        }
      } catch {
        warnings.push("设计模型不可读，仅使用第 8 章表格与 expectedTables 确定 designTables")
      }
    }
    const declaredTables = [...new Set([...documentTables, ...modelTables])]
    const declaredNormalized = new Set([...declaredTables, ...expectedTables].flatMap((table) => {
      const lower = table.toLowerCase().replace(/[`"'\[\]]/g, "")
      return [lower, lower.split(".").pop() ?? lower]
    }))
    const smuggled = [...new Set(args.designTables ?? [])].filter((table) => {
      const normalized = table.trim().toLowerCase().replace(/[`"'\[\]]/g, "")
      const short = normalized.split(".").pop() ?? normalized
      return !declaredNormalized.has(normalized) && !declaredNormalized.has(short)
    })
    if (smuggled.length > 0) {
      return toolFail(
        "E_TABLE_NOT_DECLARED",
        `designTables 包含第 8 章/设计模型未声明的表：${smuggled.join("、")}；不得通过该参数扩大表白名单`,
        { smuggled, declaredTables, expectedTables },
      )
    }
    const designTables = [...new Set([...expectedTables, ...declaredTables])]
    if (designTables.length > 0) {
      whitelist = mergeWhitelist(ctx.sessionId, designTables, expectedTables.length > 0)
    }

    const tables = args.tables.map((item) => requireNonEmpty(item, "tables[]"))
    const metrics = args.metrics.map((item) => item.trim()).filter(Boolean)
    const steps = args.steps.map((item) => requireNonEmpty(item, "steps[]"))

    if (!whitelist || whitelist.tables.size === 0) {
      warnings.push("表白名单不可用（资产清单读取失败且未交接 expectedTables），跳过计划表校验")
    } else {
      const violations = tableViolations(tables, whitelist.tables)
      if (whitelist.strict && violations.length > 0) {
        return toolFail(
          "E_TABLE_NOT_DECLARED",
          `计划中的表不在白名单（发布版资产 ∪ 文档设计表）：${violations.join("、")}；改用白名单内的表，或在 designTables 登记文档第 8 章声明的目标表`,
          { tables, violations },
        )
      }
      if (violations.length > 0) {
        warnings.push(`以下表不在白名单（未通过 expectedTables 交接设计表，仅警告）：${violations.join("、")}`)
      }
    }

    // 指标对齐：plan.metrics ⊆ 当前模型第 5 章指标编码（排除 removed）。
    const docMetrics = new Set(ledger.requirements
      .filter((item) => item.type === "metric" && item.changeStatus !== "removed")
      .map((item) => item.id.toUpperCase()))
    if (docMetrics && docMetrics.size > 0) {
      const unknownMetrics = [...new Set(metrics.map((item) => item.toUpperCase()))].filter(
        (code) => !docMetrics.has(code),
      )
      if (unknownMetrics.length > 0) {
        return toolFail(
          "E_METRIC_NOT_DECLARED",
          `计划中的指标编码不在文档指标定义（第 5 章）中：${unknownMetrics.join("、")}`,
          { metrics, docMetrics: [...docMetrics] },
        )
      }
    } else if (metrics.length > 0) {
      warnings.push("文档未提取到指标编码，跳过指标对齐校验")
    }

    // 增量约束：只允许新增/调整指标进入本轮计划；未变更指标沿用现有代码，
    // 已删除指标不得继续实现，避免“增量需求触发全量重写”。
    if (metricChanges && metrics.length > 0) {
      const normalized = metrics.map((item) => item.toUpperCase())
      const unchanged = normalized.filter((code) => metricChanges.unchanged.includes(code))
      if (unchanged.length > 0) {
        return toolFail(
          "E_INCREMENTAL_METRIC_UNCHANGED",
          `增量编码不得重写未变更指标：${unchanged.join("、")}；只实现新增/调整指标，未变更指标沿用现有代码`,
          { metrics, unchanged, metricChanges },
        )
      }
      const removed = normalized.filter((code) => metricChanges.removed.includes(code))
      if (removed.length > 0) {
        return toolFail(
          "E_METRIC_DELETED",
          `指标已在设计文档标记删除：${removed.join("、")}；不得继续实现，删除代码由 code-write 按设计执行`,
          { metrics, removed, metricChanges },
        )
      }
    }

    const files = (args.files ?? []).map((file) => file.replace(/\\/g, "/").replace(/^\.\//, ""))
    // 处理模式只能来自集群技术栈或用户显式指定，不能由需求文档/模型自由选择。
    const inputMode = (ctx.input as { processingMode?: unknown } | undefined)?.processingMode
    const mode = ctx.guardFacts?.processingMode ?? inputMode
    if (!isProcessingMode(mode)) {
      return toolFail(
        "E_STACK_UNRESOLVED",
        "尚未确定 processingMode：先调用 code-stack 读取集群技术栈，或在运行输入中显式指定 processingMode",
        { processingMode: mode ?? null },
      )
    }
    const modeIssues = processingModeFileIssues(mode as ProcessingMode, files)
    if (modeIssues.length > 0) {
      return toolFail(
        "E_PROCESSING_MODE_MISMATCH",
        `计划文件与处理模式 ${String(mode)} 不一致：${modeIssues.join("；")}`,
        { processingMode: mode, files, issues: modeIssues },
      )
    }
    if (mode === "spark-sql" || mode === "spark-rdd") {
      const advice = recommendSparkStyle(steps)
      if (mode === "spark-sql" && advice.style === "rdd") {
        warnings.push(`计划步骤更符合 RDD 特征（${advice.reasons.join("、")}）；若确认 SQL 更易维护可继续，否则改用 spark-rdd`)
      }
      if (mode === "spark-rdd" && advice.style === "sql") {
        warnings.push(`计划步骤以结构化 ETL 为主（${advice.reasons.join("、")}）；优先考虑 spark-sql，RDD 仅用于 SQL 难以表达的场景`)
      }
    }
    // 计划文件路径必须实际可写：python/ 根目录、sqls/dim 等非法分层会让 review 永远缺文件。
    const invalidFiles = files.filter((file) => !isAllowedPlanPath(file))
    if (invalidFiles.length > 0) {
      return toolFail(
        "E_PLAN_FILE_PATH",
        `计划文件路径不合法：${invalidFiles.join("、")}；代码文件必须位于 sqls/<ods|dwd|dws|ads>/、python/<ods|dwd|dws|ads>/ 或 spark-app|flink-app/src/main/{java|scala}/{groupId}/<layer>/；计划报告固定为 plans/plan-report.json（由 harness 生成，不能 code-write）`,
        { files, invalidFiles },
      )
    }
    if (!ledger || ledger.complete === false) {
      return toolFail(
        "E_LEDGER_INCOMPLETE",
        "第 5～8 章需求台账缺失、为空或解析不完整，不能建立编码计划；请修复文档后重新执行 code-load-doc",
        {
          missingChapters: ledger?.missingChapters ?? [5, 6, 7, 8],
          emptyChapters: ledger?.emptyChapters ?? [],
          issues: ledger?.parseIssues ?? [],
          parseIssues: ledger?.parseIssues ?? [],
        },
      )
    }
    const zeroWorkCandidate = files.length === 0
    const coverage = validateRequirementCoverage({
      ledger,
      coverage: args.requirementCoverage,
      plannedFiles: files,
      requireAllRequirements: zeroWorkCandidate,
    })
    if (!coverage.ok) {
      return toolFail(
        coverage.issues[0]?.code ?? "E_REQUIREMENT_COVERAGE",
        `需求覆盖映射不完整或不合法：${coverage.issues.map((issue) => issue.message).join("；")}`,
        {
          missing: coverage.missing,
          unknown: coverage.unknown,
          duplicate: coverage.duplicate,
          emptyFiles: coverage.emptyFiles,
          invalidFiles: coverage.invalidFiles,
          invalidSymbols: coverage.invalidSymbols,
          invalidMappings: coverage.invalidMappings,
          required: coverage.required,
          issues: coverage.issues,
        },
      )
    }

    // 无必需项时也要证明既有实现仍在当前工作区且映射有真实锚点；
    // 首次计划阶段文件可能尚未生成，因此有本轮文件时由 finalize 重扫。
    if (files.length === 0) {
      if (coverage.mappings.length === 0) {
        return toolFail(
          "E_REQUIREMENT_COVERAGE",
          "空台账/空映射不能证明零工作；无新增变更时也必须映射全部未变更需求的既有实现文件",
          { missing: "all-requirements-or-ledger-incomplete" },
        )
      }
      const current = workspaceScopeHash(docHash, coverage.mappings.flatMap((item) => item.plannedFiles), ctx.workspace)
      // 计划阶段尚无本轮回执；noWork 的最终放行由 state.noWorkAllowed 核验，
      // 这里只拒绝明显不存在的映射文件，避免把空映射当作零工作证据。
      if (!current) {
        return toolFail(
          "E_REQUIREMENT_FILE_STALE",
          "零工作计划映射的文件不存在或不可读；不能用空 files/noWorkBasis 绕过覆盖",
          { mappings: coverage.mappings },
        )
      }
    }

    const requirementIds = coverage.mappings.map((item) => item.requirementId)
    const zeroWork = files.length === 0
    const scopeHash = plannedScopeHash(docHash, files, {
      tables,
      metrics,
      steps,
      requirementIds,
      requirementCoverage: coverage.mappings,
      designTables,
    })
    if (!scopeHash) {
      return toolFail("E_PLAN_FILE_PATH", "计划包含空路径、绝对路径或越界文件，无法计算范围指纹", {
        files,
      })
    }

    return {
      tables,
      metrics,
      steps,
      warnings,
      requirementIds,
      requirementCoverage: coverage.mappings,
      requiredRequirementIds: coverage.required,
      zeroWork,
      files,
      processingMode: mode,
      // 是否需要执行计划由实际作业形态决定；模型不能通过传 false 摘除该必需检查。
      planReportRequired: args.planReportRequired === true || /spark-app|flink-app|python|plans\//.test(files.join("\n")),
      noWorkBasis: args.noWorkBasis ?? null,
      scopeHash,
      docHash,
    }
  },
}

