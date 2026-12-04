/**
 * X：按 kind/name/version 读取本次 run 的 SQLite 产物（替代 read 证据文件）。
 *
 * 中间产物只写 SQLite 后，写手/审查员需要 drill-down 时统一走本工具：
 * 返回元数据 + 按字符 offset/limit 切片的内容，单次默认 6KB、上限 12KB，
 * 避免把整份 context-view/delivery-map 灌回上下文。
 */
import { tool } from "../../shared/lib/opencode"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import {
  getArtifactById,
  getLatestArtifact,
  listArtifactVersions,
  readArtifactContent,
  type ArtifactRow,
} from "../../shared/lib/runstore"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { readRun } from "../lib/run"

const MAX_LIMIT = 12_000
const DEFAULT_LIMIT = 6_000

const def = tool({
  description:
    "X：读取本次 run 的 SQLite 产物（kind 如 context-view/model-evidence/alignment/reasoning-evidence/spec/review/review-report/delivery-map/handoff/push-receipt/doc-version）。按 kind+name 取最新版，或传 version/artifactId 精确定位；内容按 offset/limit 切片返回（默认 6KB，上限 12KB），大产物请分批读。不再有 evidence/reviews/*.json 等文件路径。",
  args: {
    runId: z.string().min(1).describe("当前 run"),
    kind: z.string().min(1).describe("产物类型，如 context-view / spec / review / handoff"),
    name: z.string().optional().describe("产物名（如 context.json/requirement-spec.json）；省略则不限定"),
    version: z.number().int().positive().optional().describe("指定版本；省略取最新版"),
    artifactId: z.number().int().positive().optional().describe("直接按 artifacts.id 读取（优先于 kind/name）"),
    offset: z.number().int().min(0).optional().describe("字符偏移，默认 0"),
    limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`本次返回字符数，默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}`),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)

      let artifact: ArtifactRow | null = null
      if (args.artifactId) {
        artifact = getArtifactById(root, args.artifactId)
        if (artifact && artifact.runId !== args.runId) {
          return toolFail("E_ARTIFACT_RUN_MISMATCH", `产物 ${args.artifactId} 不属于 run ${args.runId}`)
        }
      } else if (args.version) {
        const versions = listArtifactVersions(root, args.runId, args.kind, args.name)
        artifact = versions.find((item) => item.version === args.version) ?? null
      } else {
        artifact = getLatestArtifact(root, args.runId, args.kind, args.name)
      }
      if (!artifact) {
        return toolFail("E_ARTIFACT_NOT_FOUND", `未找到产物：kind=${args.kind}${args.name ? ` name=${args.name}` : ""}${args.version ? ` version=${args.version}` : ""}`, {
          hint: "先用 req-validate / onto-context 等工具的返回确认 kind；不要自行拼接文件路径。",
        })
      }

      const text = readArtifactContent(root, artifact)
      if (text === null) {
        return toolFail("E_ARTIFACT_EMPTY", `产物 ${artifact.id}（${artifact.kind}）没有可读内容`, {
          storage: artifact.storage,
        })
      }
      const offset = args.offset ?? 0
      const limit = Math.min(args.limit ?? DEFAULT_LIMIT, MAX_LIMIT)
      const slice = text.slice(offset, offset + limit)
      const nextOffset = offset + slice.length
      const truncated = nextOffset < text.length
      return toolOk({
        runId: state.runId,
        artifactId: artifact.id,
        kind: artifact.kind,
        name: artifact.name,
        version: artifact.version,
        bytes: artifact.bytes,
        contentHash: artifact.contentHash,
        offset,
        returnedChars: slice.length,
        totalChars: text.length,
        truncated,
        nextOffset: truncated ? nextOffset : null,
        content: slice,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "req-artifact", def)
