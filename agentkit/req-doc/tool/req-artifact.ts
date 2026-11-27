/**
 * 辅助（只读）：读取本次 run 的过程产物（中间产物）。
 *
 * 编排器 / 写手 / 审查员读中间产物一律走本工具——不依赖 read 拼绝对路径，
 * 也不依赖上文里残留的路径字符串（压缩后可能丢失）。kind 决定读什么：
 * - `index`    产物清单（路径/存在性/字节数 + history 归档列表），默认值，用于发现
 * - `run`      `runs/<runId>/req-doc/run.json` —— run 状态（model 钉定、doc.docPath 指针）
 * - `model`    `req-doc/evidence/model.json` —— 装载摘要证据（req-model 落盘）
 * - `context`  `req-doc/evidence/context.json` —— 完整 DocView（字段级核对证据，req-context 落盘）
 * - `review`   `req-doc/reviews/review.json` —— req-validate 全量 findings（附 review-report.md 路径）
 * - `delivery` `req-doc/outputs/domains/<dir>/delivery-map.json` —— 交付映射
 * - `handoff`  `<procs>/req-doc/handoff.json` —— handoff v2（req-finalize 落盘，项目级固定路径）
 *
 * 大文件（>20KB，主要是 context.json）不内联内容，只回传元信息与替代读取路径。
 * 只读：不写任何文件、不改 run 状态。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import fs from "node:fs"
import { readJson, readText } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import {
  getLatestArtifact,
  getLatestExchange,
  getRunState,
  listArtifactVersions,
  readArtifactContent,
} from "../../shared/lib/runstore"
import { handoffPath } from "../lib/constants"
import {
  deliveryMapPath,
  evidenceDir,
  outputsDir,
  readRun,
  reviewsDir,
  runStatePath,
} from "../lib/run"

/** 单文件内联上限：原始字节超过则只回传元信息（8KB 默认返回体会撑爆）。 */
const INLINE_LIMIT_BYTES = 20_000
/** 返回体硬上限，与 req-context full 档对齐。 */
const RETURN_MAX_BYTES = 24 * 1024

const KINDS = ["index", "run", "model", "context", "review", "delivery", "handoff"] as const
type Kind = (typeof KINDS)[number]

const def = tool({
  description:
    "辅助（只读）：读取本次 run 的过程产物（中间产物）。kind 决定读什么：index=产物清单（默认）；run=run.json 状态（含 doc.docPath 指针）；model=装载摘要证据；context=完整 DocView 证据（字段级核对）；review=审查全量明细 review.json；delivery=交付映射；handoff=handoff v2。读中间产物一律用本工具，不要用 read 拼路径。",
  args: {
    runId: z.string().min(1).describe("req-model 返回的 runId"),
    kind: z
      .enum(KINDS)
      .optional()
      .describe(
        "要读的产物：index（清单，默认）/ run（run.json）/ model（装载证据）/ context（写作上下文证据）/ review（审查明细）/ delivery（交付映射）/ handoff（交接指针）",
      ),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)

      const kind: Kind = args.kind ?? "index"
      if (kind === "index") return toolOk({ runId: args.runId, kind, ...buildIndex(root, args.runId, state.doc?.dir) })

      const target = resolveArtifactPath(root, args.runId, state, kind)
      if (!target) {
        return toolOk({
          runId: args.runId,
          kind,
          exists: false,
          note: "本次 run 尚未渲染文档，delivery 产物还不存在；先由 doc-writer 跑 req-render。",
        })
      }
      return toolOk(
        { runId: args.runId, kind, ...readArtifact(root, args.runId, state.doc?.dir, target, kind) },
        { maxBytes: RETURN_MAX_BYTES },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

function resolveArtifactPath(root: string, runId: string, state: NonNullable<ReturnType<typeof readRun>>, kind: Kind): string | null {
  // 定址一律用调用方传入的 runId（与 readRun 同源）；state 只提供 doc.dir 等派生信息。
  switch (kind) {
    case "run":
      return runStatePath(root, runId)
    case "model":
      return path.join(evidenceDir(root, runId), "model.json")
    case "context":
      return path.join(evidenceDir(root, runId), "context.json")
    case "review":
      return path.join(reviewsDir(root, runId), "review.json")
    case "delivery":
      return state.doc ? deliveryMapPath(root, runId, state.doc.dir) : null
    case "handoff":
      return handoffPath(root)
    default:
      return null
  }
}

type StoreContent = { content: unknown; bytes: number; versions?: number }

/** runstore DB 优先读取；DB 无记录（旧 run / 降级模式）返回 null。 */
function readFromStore(root: string, runId: string, docDir: string | undefined, kind: Kind): StoreContent | null {
  try {
    if (kind === "run") {
      const row = getRunState(root, runId, "req-doc")
      if (!row) return null
      const text = JSON.stringify(row.state, null, 2)
      return { content: row.state, bytes: Buffer.byteLength(text, "utf8") }
    }
    if (kind === "handoff") {
      const row = getLatestExchange(root, runId, "handoff")
      if (!row || row.payload === null) return null
      return { content: row.payload, bytes: row.payloadBytes }
    }
    const spec: Record<string, { kind: string; name: string }> = {
      model: { kind: "model-evidence", name: "model.json" },
      context: { kind: "context-view", name: "context.json" },
      review: { kind: "review", name: "review.json" },
      delivery: { kind: "delivery-map", name: docDir ? deliveryMapPath(root, runId, docDir) : "" },
    }
    const hit = spec[kind]
    if (!hit || !hit.name) return null
    const artifact = getLatestArtifact(root, runId, hit.kind, hit.name)
    if (!artifact) return null
    const text = readArtifactContent(root, artifact)
    if (text === null) return null
    let content: unknown = text
    if (hit.name.endsWith(".json")) {
      try {
        content = JSON.parse(text)
      } catch {
        content = text
      }
    }
    const versions = kind === "review" ? listArtifactVersions(root, runId, hit.kind, hit.name).length : undefined
    return { content, bytes: artifact.bytes, versions }
  } catch {
    return null
  }
}

function readArtifact(root: string, runId: string, docDir: string | undefined, target: string, kind: Kind): Record<string, unknown> {
  const base = { path: target }
  // ① runstore DB 优先（双写的新 run 内容与文件一致；review 附版本数可回放多轮）
  const fromStore = readFromStore(root, runId, docDir, kind)
  if (fromStore) {
    if (fromStore.bytes > INLINE_LIMIT_BYTES) {
      return {
        ...base,
        exists: true,
        bytes: fromStore.bytes,
        truncated: true,
        ...(fromStore.versions !== undefined ? { versions: fromStore.versions } : {}),
        note:
          kind === "context"
            ? "context 证据超过内联上限；改用 req-context({ detail: 'full' }) 取整份视图，或按上面 path 用 read 分段读。"
            : "文件超过内联上限，未内联内容；按上面 path 用 read 读取。",
      }
    }
    return {
      ...base,
      exists: true,
      bytes: fromStore.bytes,
      content: fromStore.content,
      ...(fromStore.versions !== undefined ? { versions: fromStore.versions } : {}),
    }
  }
  // ② 文件回退（旧 run 或 runstore 降级时的兼容路径）
  let stat: fs.Stats
  try {
    stat = fs.statSync(target)
  } catch {
    return { ...base, exists: false, note: "产物尚未生成；先跑对应的 req-* 步骤。" }
  }
  if (stat.size > INLINE_LIMIT_BYTES) {
    return {
      ...base,
      exists: true,
      bytes: stat.size,
      truncated: true,
      note:
        kind === "context"
          ? "context 证据超过内联上限；改用 req-context({ detail: 'full' }) 取整份视图，或按上面 path 用 read 分段读。"
          : "文件超过内联上限，未内联内容；按上面 path 用 read 读取。",
    }
  }
  const content = target.endsWith(".json") ? readJson(target) : readText(target)
  return { ...base, exists: true, bytes: stat.size, content }
}

function buildIndex(root: string, runId: string, docDir: string | undefined): Record<string, unknown> {
  // runStatePath = <runs>/<runId>/req-doc/run.json，上两级即共享 run 根（events.jsonl / usage.json 所在）。
  const runRootDir = path.dirname(path.dirname(runStatePath(root, runId)))
  const entry = (kind: string, file: string, note: string) => {
    const stat = statSafe(file)
    return stat
      ? { kind, path: file, exists: true, bytes: stat.size, note }
      : { kind, path: file, exists: false, note }
  }
  const artifacts = [
    entry("run", runStatePath(root, runId), "run 状态：model 钉定与 doc.docPath 指针"),
    entry("model", path.join(evidenceDir(root, runId), "model.json"), "req-model 装载摘要证据"),
    entry("context", path.join(evidenceDir(root, runId), "context.json"), "req-context 完整视图证据"),
    entry("review", path.join(reviewsDir(root, runId), "review.json"), "req-validate 全量明细（review-report.md 同目录）"),
    docDir
      ? entry("delivery", deliveryMapPath(root, runId, docDir), "req-render 交付映射")
      : { kind: "delivery", path: null, exists: false, note: "尚未渲染，路径未定" },
    entry("handoff", handoffPath(root), "req-finalize 交接指针（项目级）"),
    entry("shared", path.join(runRootDir, "events.jsonl"), "全 kit 工具调用事件流"),
    entry("shared", path.join(runRootDir, "usage.json"), "token 用量汇总"),
  ]

  const historyDir = docDir ? path.join(outputsDir(root, runId), "history", docDir) : null
  const history = historyDir ? listDir(historyDir, 20) : []
  return { artifacts, history }
}

function statSafe(file: string): fs.Stats | null {
  try {
    return fs.statSync(file)
  } catch {
    return null
  }
}

function listDir(dir: string, limit: number): string[] {
  try {
    return fs.readdirSync(dir).slice(0, limit)
  } catch {
    return []
  }
}

export default instrumentTool("req-doc", "req-artifact", def)
