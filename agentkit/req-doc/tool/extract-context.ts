/**
 * S0：抽取目标文档上下文 → run 目录下的 context.json
 * 只回传摘要（标题树、已有指标名、缺失章节），不回传正文，避免把旧文档塞进上下文。
 */
import fs from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { checkBusinessName } from "../lib/business-name"
import { refreshRunState } from "../lib/run-state"
import { budgetNote, initBudget } from "../lib/budget"
import { normalizeHost, procsRoot, runRoot } from "../../shared/lib/procs"
import { toolFail, toolOk } from "../lib/result"
import {
  appendRunEvent,
  isSafeReqRunId,
  newReqRunId,
  nowIso,
  readRunState,
  workPath,
  writeJsonAtomic,
  writeRunState,
} from "../lib/constants"
import { readExistingDoc, renameDocBusinessName } from "../lib/doc-files"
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

/** 从 probe 结果推导占位业务名：主题优先，其次库名；都没有时用「待定」。 */
function placeholderBusinessName(
  payload: { truncation?: { databaseName?: string | null }; tables?: { ref?: string }[] },
  keywords: string[],
): string {
  const database =
    payload.truncation?.databaseName
    ?? keywords.find((item) => /^[A-Za-z][A-Za-z0-9_-]*_db$/i.test(item))
    ?? payload.tables?.[0]?.ref?.split(".")[0]
    ?? ""
  const topic = keywords.find(
    (item) =>
      /[\u4e00-\u9fa5]/.test(item)
      && item.length >= 2
      && !/^(你是谁|你好|您好|随便|帮我|帮忙|看看|看下|看一下|查一下|查下|我想|我要|需求|文档|表|库|主题|数据|开发需求|数据开发需求文档)$/.test(item),
  ) ?? ""
  const base = (topic || database).replace(/[\\/:*?"<>|\s]/g, "").slice(0, 20)
  return base ? `${base}数据需求` : "待定"
}

export default tool({
  description:
    "S0 上下文抽取：读取目标需求文档（若存在），输出标题树、已有指标名、已存在章节、需求描述到 run 目录下的 context.json；同时清理上一轮的推断产物。"
    + "businessName 可省略：会用 probe 的库名/主题生成占位名，没有线索则用「待定」，不因缺业务名中断；改名只重写章节首行标题，复用同一 run 与章节文件。",
  args: {
    businessName: z
      .string()
      .optional()
      .describe("业务名称，可省略；省略或无法识别时先用 probe 结果里的库名/主题生成占位名，没有线索则用「待定」"),
    requestText: z
      .string()
      .optional()
      .describe("用户的需求描述原文（业务名之后的全部内容），可为空；写入 context.json 供 S1 引用"),
    confirmed: z
      .boolean()
      .optional()
      .describe("仅在用户明确坚持「就用这个名字」时传 true；只跳过语义判定，路径/问句仍会被拦"),
    runId: z
      .string()
      .optional()
      .describe("续跑或业务改名时显式传入 run 目录下的 run.json 里的 runId；不传则按业务名匹配旧 run 或新建"),
  },
  async execute(args, context) {
    const root = context.directory
    const rawName = (args.businessName ?? "").trim()
    const verdict = rawName ? checkBusinessName(rawName, { confirmed: args.confirmed }) : null
    const explicitName = verdict?.ok ? verdict.name : ""

    const existingDocForName = readExistingDoc(root, explicitName || rawName || "待定")
    const existingName = existingDocForName.businessNameFromDoc

    let probe: Awaited<ReturnType<typeof runProbe>> | null = null
    let businessNameSource: "user" | "existing" | "probe" | "fallback" = "fallback"
    let businessName = explicitName

    // 已有文档时以文档里的名字为准：输入缺名/是探索句时不能把已有文档改名成占位名。
    if (existingName) {
      businessName = existingName
      businessNameSource = "existing"
    }

    // 没有业务名：先 probe，用库名/主题生成占位名；一条线索都没有时用「待定」，不中断流程。
    if (!businessName) {
      const clue = rawName || args.requestText || ""
      const keywords = probeKeywordsFromInput(clue)
      const databaseName = keywords.find((item) => /^[A-Za-z][A-Za-z0-9_-]*_db$/i.test(item))
      try {
        probe = await runProbe(root, {
          keywords,
          databaseName,
          note: [rawName, args.requestText].filter(Boolean).join("\n").slice(0, 300),
        })
        businessName = placeholderBusinessName(probe.payload, keywords)
        businessNameSource = "probe"
      } catch {
        businessName = placeholderBusinessName({}, keywords)
        businessNameSource = "fallback"
      }
    }

    // 显式给了新业务名：允许改名，只改合成文档的元数据行，复用同一个 run 和同一套域目录。
    let renamedFrom: string | null = null
    if (explicitName && existingName && explicitName !== existingName) {
      businessName = explicitName
      businessNameSource = "user"
      renamedFrom = existingName
      renameDocBusinessName(root, businessName)
    }

    const existingDoc = readExistingDoc(root, businessName)
    const exists = existingDoc.exists

    const requestedRunId = args.runId?.trim()
    if (requestedRunId && !isSafeReqRunId(requestedRunId)) {
      return toolFail("E00_BUSINESS_NAME_INVALID", `runId 非法：${requestedRunId}`, {
        runId: requestedRunId,
        reason: "runId 只能由字母、数字、下划线、连字符组成，长度 6-64",
        wroteContext: false,
      })
    }

    const existingRun = readRunState(root)
    // 身份是 runId：同一工作区已有 run 时续用，业务改名也只改标题，不生成第二套 run/文档。
    const runId = requestedRunId ?? (existingRun ? existingRun.runId : newReqRunId())
    const runIdSource = requestedRunId
      ? "requested"
      : existingRun
        ? "resumed"
        : "generated"
    const sameRun = Boolean(existingRun && existingRun.runId === runId)
    const previousBusinessNames =
      sameRun && existingRun
        ? [...new Set([
            ...(existingRun.previousBusinessNames ?? []),
            ...(renamedFrom ? [renamedFrom] : []),
            ...(existingRun.businessName !== businessName ? [existingRun.businessName] : []),
          ])]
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
      detail: { runIdSource, businessName, businessNameSource, renamedFrom, parentSessionId },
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
      businessNameSource,
      renamedFrom,
      probeId: probe?.probeId ?? null,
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
      businessNameSource,
      renamedFrom,
      probeId: probe?.probeId ?? null,
      probe: probe
        ? {
            probeId: probe.probeId,
            evidencePath: probe.evidencePath,
            status: probe.payload.status,
            keywords: probe.payload.keywords,
            stats: probe.payload.stats,
            truncation: probe.payload.truncation,
            candidates: probe.payload.candidates.length,
            cleanup: probe.cleanup,
          }
        : null,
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
      note:
        probe && ["unavailable", "unauthenticated", "forbidden", "auth"].includes(probe.payload.status)
          ? "probe 不可用：已按现有库名/主题线索生成占位名开跑；未核实项请登记第 9 章，之后可随时改名。"
          : exists
            ? "目标域文档已存在：S3 将按章增量合并，同名指标不覆盖，冲突会在 finalize-doc 报出。"
            : businessNameSource === "probe"
              ? "业务名由 probe 的库名/主题推导，仅用于章节标题；可直接续写，之后随时改名，不会产生第二套文档。"
              : businessNameSource === "fallback"
                ? "probe 不可用：已按现有库名/主题线索生成占位名（没有线索则为「待定」）开跑；不确定性请登记第 9 章，之后可随时改名。"
                : "目标域文档不存在：S3 将新建 requirement-docs/{domain}/ 下的合成文档。",
    })
  },
})
