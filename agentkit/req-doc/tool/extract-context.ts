/**
 * S0：抽取目标文档上下文 → run 目录下的 context.json
 * 只回传摘要（标题树、已有指标名、缺失章节），不回传正文，避免把旧文档塞进上下文。
 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { checkBusinessName } from "../lib/business-name"
import { refreshRunState } from "../lib/run-state"
import { budgetNote, initBudget } from "../lib/budget"
import { normalizeHost, procsRoot, runRoot } from "../../shared/lib/procs"
import { toolFail, toolOk } from "../lib/result"
import {
  CHAPTERS,
  appendRunEvent,
  isSafeReqRunId,
  newReqRunId,
  nowIso,
  readRunState,
  workPath,
  writeJsonAtomic,
  writeRunState,
} from "../lib/constants"
import { readExistingDoc } from "../lib/doc-files"
import { probeKeywordsFromInput, runProbe } from "../lib/probe-run"

/** 需求描述上限：避免用户粘贴整篇文档把后续 prompt 撑爆。 */
const REQUEST_TEXT_MAX = 4000

/** 上一轮推断产物：新一轮 S0 必须清掉，防止旧证据给新业务背书。 */
const STALE_WORK_FILES = ["data-inventory.json", "goals.json", "goal-selection.json"]

function normalizeRequestText(raw?: string): { text: string; truncated: boolean } {
  const text = (raw ?? "").replace(/\r\n?/g, "\n").trim()
  if (!text) return { text: "", truncated: false }
  if (text.length <= REQUEST_TEXT_MAX) return { text, truncated: false }
  return { text: `${text.slice(0, REQUEST_TEXT_MAX)}\n…（已截断）`, truncated: true }
}

function clearStaleWorkFiles(root: string): void {
  for (const name of STALE_WORK_FILES) {
    fs.rmSync(workPath(root, name), { force: true })
  }
}

export default tool({
  description:
    "S0 上下文抽取：读取目标需求文档（若存在），输出标题树、已有指标名、已存在章节、需求描述到 run 目录下的 context.json；同时清理上一轮的推断产物。返回摘要而非正文。",
  args: {
    businessName: z.string().min(1).describe("业务名称；若被判为探索指令，会转成临时 probe，不创建业务 run"),
    requestText: z
      .string()
      .optional()
      .describe("用户的需求描述原文（业务名之后的全部内容），可为空；写入 context.json 供 S1 引用"),
    confirmed: z
      .boolean()
      .optional()
      .describe("仅在用户明确坚持「就用这个名字」时传 true；只跳过语义判定，探索指令/路径/问句仍会被拦"),
    runId: z
      .string()
      .optional()
      .describe("续跑或业务改名时显式传入 run 目录下的 run.json 里的 runId；不传则按业务名匹配旧 run 或新建"),
  },
  async execute(args, context) {
    const root = context.directory
    const verdict = checkBusinessName(args.businessName, { confirmed: args.confirmed })
    const businessName = verdict.ok ? verdict.name : args.businessName.trim()
    const existingDoc = readExistingDoc(root, businessName)
    const exists = existingDoc.exists

    // 同一工作区只保留一份需求文档：已有章节属于另一个业务时，不能悄悄建新 run 覆盖。
    if (existingDoc.businessNameFromDoc && existingDoc.businessNameFromDoc !== businessName) {
      return toolFail(
        "E16_DOC_BUSINESS_CONFLICT",
        `requirement-docs/ 已属于「${existingDoc.businessNameFromDoc}」，与本次「${businessName}」不同`,
        {
          businessName,
          existingBusinessName: existingDoc.businessNameFromDoc,
          docDir: "requirement-docs/",
          hint: "确认是否替换：先备份或移除 requirement-docs/ 下的章节文件，再重新执行。",
          wroteContext: false,
        },
      )
    }

    // 已有文档放行：历史文档名可能很怪（含问号、长句），续写/审查不该被拦；
    // 但含路径分隔符的名字永远不放行——那是越界写。
    const resumable =
      exists && path.basename(businessName) === businessName && !businessName.includes("..")

    // 工具层强制路由：被判为探索的输入不能建业务 run，直接生成临时 probe 证据。
    if (!verdict.ok && verdict.kind === "exploration" && !resumable) {
      const keywords = probeKeywordsFromInput(args.businessName)
      try {
        const probe = await runProbe(root, {
          keywords,
          note: [args.businessName, args.requestText].filter(Boolean).join("\n").slice(0, 300),
        })
        return toolFail(
          "E_PROBE_REQUIRED",
          "这是数据探索请求：已生成临时 probe 证据，未创建业务 run",
          {
            businessName: args.businessName,
            reason: verdict.reason,
            probeRequired: true,
            nextAction: "probe-catalog",
            probeId: probe.probeId,
            probeRoot: probe.probeRoot,
            evidencePath: probe.evidencePath,
            status: probe.payload.status,
            source: probe.payload.source,
            keywords: probe.payload.keywords,
            stats: probe.payload.stats,
            candidates: probe.payload.candidates,
            truncation: probe.payload.truncation,
            tables: probe.payload.tables,
            indicators: probe.payload.indicators,
            quality: probe.payload.quality,
            previews: probe.payload.previews,
            evidence: probe.payload.evidence,
            gaps: probe.payload.gaps,
            requirements: probe.payload.requirements,
            note: probe.payload.note,
            cleanup: probe.cleanup,
            createdBusinessRun: false,
            generatedDocs: false,
            wroteContext: false,
            hint:
              "未创建任何业务 run/文件。把候选表/指标/质量摘要展示给用户；"
              + "确认业务名后重新调用 extract-context，并在 S0.5 把 probeId 传给 data-inventory 复用证据。",
          },
          { maxBytes: 64 * 1024 },
        )
      } catch (error) {
        return toolFail("E_PROBE_REQUIRED", "这是数据探索请求，不能创建业务 run；probe 启动失败", {
          businessName: args.businessName,
          reason: verdict.reason,
          probeRequired: true,
          nextAction: "probe-catalog",
          keywords,
          probeError: error instanceof Error ? error.message : String(error),
          createdBusinessRun: false,
          generatedDocs: false,
          wroteContext: false,
          hint: "未创建业务 run。稍后重试 probe-catalog，或先向用户确认业务名后再走 S0。",
        })
      }
    }

    if (!verdict.ok && !resumable) {
      // 不写 run 目录下的 context.json：后续工具都以它为事实源，一旦落盘就会带着错误业务名继续跑。
      return toolFail(verdict.code, verdict.reason, {
        businessName: args.businessName,
        reason: verdict.reason,
        hint: verdict.hint,
        wroteContext: false,
      })
    }

    const requestedRunId = args.runId?.trim()
    if (requestedRunId && !isSafeReqRunId(requestedRunId)) {
      return toolFail("E00_BUSINESS_NAME_INVALID", `runId 非法：${requestedRunId}`, {
        runId: requestedRunId,
        reason: "runId 只能由字母、数字、下划线、连字符组成，长度 6-64",
        wroteContext: false,
      })
    }

    const existingRun = readRunState(root)
    const sameBusiness = existingRun?.businessName === businessName
    const runId =
      requestedRunId ?? (existingRun && sameBusiness ? existingRun.runId : newReqRunId())
    const runIdSource = requestedRunId
      ? "requested"
      : existingRun && sameBusiness
        ? "resumed"
        : "generated"
    const sameRun = Boolean(existingRun && existingRun.runId === runId)
    const previousBusinessNames =
      sameRun && existingRun && existingRun.businessName !== businessName
        ? [...new Set([...(existingRun.previousBusinessNames ?? []), existingRun.businessName])]
        : sameRun && existingRun
          ? existingRun.previousBusinessNames ?? []
          : []
    const parentSessionId =
      typeof context.sessionID === "string" && context.sessionID.trim() ? context.sessionID.trim() : null
    const runState = {
      runId,
      businessName,
      parentSessionId,
      parentSessionIdSource: parentSessionId ? ("tool-context" as const) : ("unavailable" as const),
      createdAt: sameRun && existingRun ? existingRun.createdAt : nowIso(),
      updatedAt: nowIso(),
      previousBusinessNames,
    }
    writeRunState(root, runState)
    appendRunEvent(root, {
      type: "run.start",
      refs: ["run.json", "inputs/context.json"],
      detail: { runIdSource, businessName, parentSessionId },
    })

    const titles = existingDoc.titles
    const present = existingDoc.chaptersPresent
    const names = existingDoc.metricNames
    const request = normalizeRequestText(args.requestText)

    // 新一轮 S0：先清掉上一轮的推断产物，再落本次上下文。
    clearStaleWorkFiles(root)

    const payload = {
      runId,
      runIdSource,
      projectRoot: root,
      host: normalizeHost(),
      procsRoot: procsRoot(root),
      runRoot: runRoot(root, runId),
      parentSessionId,
      parentSessionIdSource: runState.parentSessionIdSource,
      previousBusinessNames,
      businessName,
      docDir: "requirement-docs/",
      targetFile: "requirement-docs/",
      exists,
      source: existingDoc.source,
      extractedAt: nowIso(),
      requestText: request.text,
      requestTextTruncated: request.truncated,
      titleTree: titles,
      chaptersPresent: present,
      existingMetricNames: names,
      sizeBytes: existingDoc.sizeBytes,
    }
    writeJsonAtomic(workPath(root, "context.json"), payload)
    initBudget(root)
    refreshRunState(root, { resetFinalize: true })

    return toolOk({
      runId: payload.runId,
      runIdSource,
      projectRoot: payload.projectRoot,
      host: payload.host,
      procsRoot: payload.procsRoot,
      runRoot: payload.runRoot,
      contextPath: workPath(root, "context.json"),
      inventoryPath: workPath(root, "data-inventory.json"),
      goalSelectionPath: workPath(root, "goal-selection.json"),
      budgetPath: workPath(root, "budget.json"),
      statePath: workPath(root, "state.json"),
      parentSessionId,
      parentSessionIdSource: payload.parentSessionIdSource,
      previousBusinessNames,
      businessName: payload.businessName,
      docDir: payload.docDir,
      targetFile: payload.targetFile,
      exists,
      source: existingDoc.source,
      chaptersPresent: present,
      existingMetricCount: names.length,
      existingMetricNames: names.slice(0, 50),
      hasRequestText: Boolean(request.text),
      requestTextTruncated: request.truncated,
      titleTree: titles.slice(0, 40),
      budget: budgetNote(root),
      note: exists
        ? "目标章节文件已存在：S3 将按章增量合并，同名指标不覆盖，冲突会在 finalize-doc 报出。"
        : "目标章节文件不存在：S3 将新建 requirement-docs/ 下的 9 个章节文件。",
    })
  },
})
