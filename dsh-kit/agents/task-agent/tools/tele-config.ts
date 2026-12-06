/**
 * S2.4 作业配置取证（Spark / Flink）。
 *
 * 深度归因不能只看异常栈：同一个 executor OOM，可能是 result 序列化、shuffle spill、
 * cache、聚合热点或 offHeap 不足。配置（executor memory / memoryOverhead / memoryFraction /
 * offHeap / serializer / shuffle partitions / AQE / maxResultSize）是区分这些机制的必需证据。
 *
 * 只读取 metadata/query scope=config，不返回敏感值；缺失的键表示作业未显式设置（使用默认值）。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { BUDGET, CODES, profileOf, runtimeTargetOf } from "../lib/constants"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import { failureOf, telemetryQuery, type ConfigEntryView, type MetadataData } from "../lib/telemetry"
import { assertEngine, loadScope, saveEvidencePack } from "../lib/scope"
import { spend } from "../lib/budget"
import { nowIso } from "../../../shared/lib/io"
import type { EvidencePack, Fact } from "../lib/schema"

const METADATA_PATH = "/api/telemetry/v1/metadata/query"

/** 默认关注键：覆盖 OOM / 慢任务最常见的放大因子。 */
const DEFAULT_KEYS: Record<string, string[]> = {
  spark: [
    "spark.executor.memory",
    "spark.executor.memoryOverhead",
    "spark.executor.cores",
    "spark.executor.instances",
    "spark.driver.memory",
    "spark.driver.maxResultSize",
    "spark.memory.fraction",
    "spark.memory.storageFraction",
    "spark.memory.offHeap.enabled",
    "spark.memory.offHeap.size",
    "spark.serializer",
    "spark.sql.shuffle.partitions",
    "spark.sql.adaptive.enabled",
    "spark.sql.adaptive.skewJoin.enabled",
    "spark.sql.autoBroadcastJoinThreshold",
    "spark.sql.files.maxPartitionBytes",
    "spark.default.parallelism",
  ],
  flink: [
    "jobmanager.memory.process.size",
    "taskmanager.memory.process.size",
    "taskmanager.memory.managed.size",
    "taskmanager.memory.network.min",
    "taskmanager.memory.network.max",
    "taskmanager.numberOfTaskSlots",
    "parallelism.default",
    "execution.checkpointing.interval",
    "state.backend",
  ],
}

function sectionsFor(engine: string): string[] {
  if (engine === "spark") return ["spark"]
  if (engine === "flink") return ["flink", "resources", "job"]
  return []
}

export default tool({
  description:
    "S2.4：读取作业配置（Spark/Flink），用于区分内存配置偏小、结果集/序列化放大、shuffle/cache/offHeap 等机制。不返回敏感值；缺失键表示未显式设置。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    keys: z
      .array(z.string().min(1))
      .max(60)
      .optional()
      .describe("要读取的配置键；缺省用该引擎的内存/序列化/shuffle/AQE 关键键"),
    sections: z
      .array(z.string().min(1))
      .max(10)
      .optional()
      .describe("配置 section；Spark 默认 spark，Flink 默认 flink/resources/job"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)
      assertEngine(scope, scope.engine)
      const profile = profileOf(scope.engine)
      if (!profile) {
        return toolFail(CODES.ENGINE_UNSUPPORTED, `未登记的引擎类型：${scope.engine}`)
      }
      const target = runtimeTargetOf(scope.engine)
      if (!target) {
        return toolFail(
          CODES.CHANNEL_UNAVAILABLE,
          `${scope.engine} 没有作业配置通道；当前只覆盖 spark / flink。`,
        )
      }

      const ref: Record<string, string> = { ...(scope.target?.ref ?? {}) }
      if (scope.engine === "spark" && !ref.applicationId && scope.target?.applicationId) {
        ref.applicationId = scope.target.applicationId
      }
      if (scope.engine === "flink" && !ref.jobId && scope.target?.jobId) {
        ref.jobId = scope.target.jobId
      }
      if (Object.keys(ref).length === 0) {
        return toolFail(
          CODES.CHANNEL_UNAVAILABLE,
          "缺少 applicationId / jobId，无法读取作业配置。",
          { requirements: ["先从目标解析或用户输入补齐作业标识"] },
        )
      }

      const keys = args.keys?.length ? args.keys : DEFAULT_KEYS[scope.engine] ?? []
      const sections = args.sections?.length ? args.sections : sectionsFor(scope.engine)
      if (sections.length === 0) {
        return toolFail(CODES.CHANNEL_UNAVAILABLE, `${scope.engine} 没有可用的配置 section。`)
      }

      const response = await telemetryQuery<MetadataData>(
        METADATA_PATH,
        {
          scope: "config",
          targets: [{ target, ref }],
          sections,
          keys,
          limit: 60,
        },
        BUDGET.logQueryTimeoutMs,
      )
      const failure = failureOf(response)
      if (failure) {
        return toolFail(
          failure.outcome === "failed" ? CODES.QUERY_FAILED : CODES.CHANNEL_UNAVAILABLE,
          `作业配置读取失败：${failure.code} ${failure.message}`,
          { requirements: failure.requirements },
        )
      }

      const configs = response.data?.configs ?? []
      const facts: Fact[] = []
      const found = new Set<string>()
      for (const entry of configs.slice(0, 60)) {
        const key = entry.key ?? ""
        if (!key) continue
        found.add(key)
        facts.push({
          key: `config.${key}`,
          value: entry.sensitive ? "（敏感，已隐藏）" : entry.value ?? "",
          source: "metadata.query.v1",
        })
      }

      const missing = keys.filter((key) => !found.has(key))
      if (missing.length > 0) {
        facts.push({
          key: "config.missingKeys",
          value: missing.join(","),
          source: "metadata.query.v1",
        })
      }

      const pack: EvidencePack = {
        runId: args.runId,
        engine: scope.engine,
        step: "s2-config",
        fingerprintVersion: undefined,
        scan: {
          bytes: Buffer.byteLength(JSON.stringify(response.data ?? {}), "utf8"),
          lines: configs.length,
          pages: 1,
          truncated: false,
          degraded: false,
          degradationReason: null,
        },
        signatures: [],
        metrics: [],
        exceptions: [],
        facts,
        gaps: [],
        createdAt: nowIso(),
      }
      const saved = saveEvidencePack(root, args.runId, "s2-config", pack, `config:${scope.engine}:${keys.join(",")}`)
      const spent = spend(root, args.runId, { calls: 1, bytes: pack.scan.bytes }, "s2-config")

      return toolOk({
        runId: args.runId,
        packPath: saved.path,
        reused: saved.reused,
        sections,
        requestedKeys: keys,
        foundKeys: [...found],
        missingKeys: missing,
        configs: configs.slice(0, 40).map((entry: ConfigEntryView) => ({
          key: entry.key,
          value: entry.sensitive ? "（敏感，已隐藏）" : entry.value,
          section: entry.section,
        })),
        note: "value 是作业显式设置值；missingKeys 表示使用默认值，解读时不要当成 0。",
        budget: { callsLeft: spent.remaining.calls, bytesLeft: spent.remaining.bytes },
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
