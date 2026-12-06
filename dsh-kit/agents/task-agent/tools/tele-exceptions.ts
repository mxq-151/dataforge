/**
 * S2 引擎结构化异常摘要（当前只有 Flink）。
 *
 * 服务端契约：`POST /api/telemetry/v1/exceptions/query`
 * - target 必填 serviceType / componentId / hostId；Flink 用 flink.jobmanager 或 flink.taskmanager；
 * - ref.jobId 必填；`maxExceptions` / `maxConcurrentExceptions` / `includeStackTraces` 可选；
 * - 成功但没有异常时 `outcome=ok`、`resultState=empty`，不是 404；
 * - 触达上限时 `truncated=true` 且 `truncatedCode=RESULT_TRUNCATED`。
 *
 * 异常是结构化证据，不拍平成日志行；证据包单独落 `exceptions[]`。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import {
  BUDGET,
  CLUSTER_HOST,
  CODES,
  capabilitiesPath,
  profileOf,
} from "../lib/constants"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import {
  failureOf,
  telemetryQuery,
  type ConcurrentExceptionView,
  type ExceptionData,
  type ExceptionEntryView,
} from "../lib/telemetry"
import { assertEngine, loadScope, saveEvidencePack } from "../lib/scope"
import { spend } from "../lib/budget"
import { nowIso, readJson } from "../../../shared/lib/io"
import { clipText } from "../lib/signature"
import type {
  AgentCapabilityReport,
  EvidenceException,
  EvidencePack,
  Fact,
  Gap,
} from "../lib/schema"

const EXCEPTIONS_PATH = "/api/telemetry/v1/exceptions/query"

function toConcurrent(item: ConcurrentExceptionView): EvidenceException["concurrentExceptions"][number] {
  return {
    exceptionName: item.exceptionName ?? null,
    rootCause: item.rootCause ?? null,
    taskName: item.taskName ?? null,
    timestamp: item.timestamp ?? null,
    taskManagerId: item.taskManagerId ?? null,
    endpoint: item.endpoint ?? null,
    stackTrace: item.stackTrace ? clipText(item.stackTrace, 2000) : null,
    stackTraceTruncated: item.stackTraceTruncated,
    stackTraceChars: item.stackTraceChars,
  }
}

function toEvidence(item: ExceptionEntryView): EvidenceException {
  return {
    ...toConcurrent(item),
    serverTruncated: item.serverTruncated,
    failureLabels: item.failureLabels,
    concurrentExceptions: (item.concurrentExceptions ?? []).slice(0, 5).map(toConcurrent),
  }
}

export default tool({
  description:
    "S2：查询引擎结构化异常摘要（当前仅 Flink）。必须已有 runId 与 ref.jobId；异常写入证据包 exceptions[]，不返回整段 stacktrace。成功但无异常返回 empty=true，不等于作业没失败。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    componentId: z
      .string()
      .min(1)
      .optional()
      .describe("Flink 组件：flink.jobmanager（默认）或 flink.taskmanager"),
    maxExceptions: z.number().int().positive().max(20).optional().describe("最多返回的根异常数"),
    maxConcurrentExceptions: z
      .number()
      .int()
      .positive()
      .max(20)
      .optional()
      .describe("每条根异常保留的并发异常数"),
    includeStackTraces: z.boolean().optional().describe("是否返回 stacktrace，默认 true"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)
      assertEngine(scope, scope.engine)
      const profile = profileOf(scope.engine)
      if (!profile || !(profile.expectedEvidence ?? []).includes("exception_summary")) {
        return toolFail(
          CODES.CHANNEL_UNAVAILABLE,
          `引擎 ${scope.engine} 没有声明的结构化异常摘要。`,
          { gaps: profile?.gaps ?? [] },
        )
      }

      const capability = readJson<AgentCapabilityReport>(capabilitiesPath(root, args.runId))
      const declaredEvidence = capability?.evidence
      if (Array.isArray(declaredEvidence) && !declaredEvidence.includes("exception_summary")) {
        return toolFail(
          CODES.CHANNEL_UNAVAILABLE,
          "本次运行的能力表没有授权 exception_summary；不要继续尝试。",
          {
            requirements: ["需要该引擎的结构化异常摘要能力"],
          },
        )
      }

      const componentId = args.componentId || "flink.jobmanager"
      const jobId = scope.target?.jobId
      if (!jobId) {
        return toolFail(CODES.CHANNEL_UNAVAILABLE, "缺少 ref.jobId：异常摘要按 Flink jobId 查询。", {
          runId: args.runId,
          requirements: ["ref.jobId: Flink 作业 ID（32 位十六进制）"],
        })
      }

      const response = await telemetryQuery<ExceptionData>(
        EXCEPTIONS_PATH,
        {
          target: { serviceType: scope.engine, componentId, hostId: CLUSTER_HOST },
          ref: { jobId },
          maxExceptions: args.maxExceptions,
          maxConcurrentExceptions: args.maxConcurrentExceptions,
          includeStackTraces: args.includeStackTraces ?? true,
        },
        BUDGET.apiTimeoutMs,
      )

      const failure = failureOf(response)
      if (failure) {
        return toolFail(
          failure.outcome === "failed" ? CODES.QUERY_FAILED : CODES.CHANNEL_UNAVAILABLE,
          `异常摘要查询失败：${failure.code} ${failure.message}`,
          {
            runId: args.runId,
            jobId,
            componentId,
            outcome: failure.outcome,
            backendCode: failure.code,
            retryable: failure.retryable,
            requirements: failure.requirements,
            backend: failure.backend,
          },
        )
      }

      const data = response.data ?? {}
      const exceptions = (data.exceptions ?? []).map(toEvidence)
      const gaps: Gap[] = []
      for (const warning of data.warnings ?? []) {
        gaps.push({
          signal: "exception_summary",
          reason: [warning.code, warning.message].filter(Boolean).join(": ") || "异常摘要告警",
          code: warning.code ?? "BACKEND_WARNING",
          requirements: [],
        })
      }

      const facts: Fact[] = [
        { key: "exception.jobId", value: jobId, source: "exceptions.query" },
        { key: "exception.componentId", value: componentId, source: "exceptions.query" },
        { key: "exception.resultState", value: data.resultState ?? null, source: "exceptions.query" },
        { key: "exception.empty", value: Boolean(data.empty), source: "exceptions.query" },
        { key: "exception.exceptionCount", value: data.exceptionCount ?? exceptions.length, source: "exceptions.query" },
        {
          key: "exception.concurrentExceptionCount",
          value: data.concurrentExceptionCount ?? 0,
          source: "exceptions.query",
        },
        { key: "exception.truncated", value: Boolean(data.truncated), source: "exceptions.query" },
        { key: "exception.truncatedCode", value: data.truncatedCode ?? null, source: "exceptions.query" },
        { key: "exception.serverTruncated", value: Boolean(data.serverTruncated), source: "exceptions.query" },
        {
          key: "exception.requestedMaxExceptions",
          value: data.requestedMaxExceptions ?? args.maxExceptions ?? null,
          source: "exceptions.query",
        },
      ]

      const pack: EvidencePack = {
        runId: args.runId,
        engine: scope.engine,
        step: "s2-exceptions",
        fingerprintVersion: undefined,
        scan: {
          bytes: Buffer.byteLength(JSON.stringify(data), "utf8"),
          lines: 0,
          pages: 1,
          truncated: Boolean(data.truncated),
          degraded: gaps.length > 0,
          degradationReason: gaps.map((gap) => gap.reason).join("; ") || null,
        },
        signatures: [],
        metrics: [],
        exceptions,
        facts,
        gaps,
        createdAt: nowIso(),
      }

      const dedupeKey = [
        "exceptions",
        scope.engine,
        componentId,
        jobId,
        args.maxExceptions ?? "default",
        args.maxConcurrentExceptions ?? "default",
        args.includeStackTraces ?? true,
      ].join("|")
      const saved = saveEvidencePack(root, args.runId, "s2-exceptions", pack, dedupeKey)
      const spent = spend(root, args.runId, { calls: 1, bytes: pack.scan.bytes }, "s2-exceptions")

      return toolOk({
        runId: args.runId,
        jobId,
        componentId,
        resultState: data.resultState ?? null,
        empty: Boolean(data.empty),
        exceptionCount: data.exceptionCount ?? exceptions.length,
        concurrentExceptionCount: data.concurrentExceptionCount ?? 0,
        truncated: Boolean(data.truncated),
        truncatedCode: data.truncatedCode ?? null,
        serverTruncated: Boolean(data.serverTruncated),
        packPath: saved.path,
        reused: saved.reused,
        exceptions: exceptions.slice(0, 5).map((item) => ({
          exceptionName: item.exceptionName,
          rootCause: item.rootCause ? clipText(item.rootCause, 300) : null,
          taskName: item.taskName,
          timestamp: item.timestamp,
          taskManagerId: item.taskManagerId,
          endpoint: item.endpoint,
          concurrentCount: item.concurrentExceptions.length,
          stackTracePreview: item.stackTrace ? clipText(item.stackTrace, 500) : null,
        })),
        warnings: data.warnings ?? [],
        gaps,
        note: data.empty
          ? "服务端异常历史为空（可能从未失败或历史已清理），不等于作业没有失败；继续看指标与原始日志。"
          : "异常是结构化证据；引用时写 exceptionName / rootCause / taskName，不要编造行号。",
        budget: { callsLeft: spent.remaining.calls, bytesLeft: spent.remaining.bytes },
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
