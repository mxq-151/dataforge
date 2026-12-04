/** G6 写回执行：只按 manifest 写 draft / machine-commit；失败回滚本批 draft。 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { writeJsonAtomic } from "../../shared/lib/io"
import { insertRunEvent } from "../../shared/lib/runstore"
import { instrumentTool } from "../../shared/lib/events"
import { apiHost, authToken, toolError, toolFail, toolOk } from "../../shared/lib/http"
import { writebackDir } from "../lib/constants"
import { DW_ERROR, hasBlockers } from "../lib/errors"
import { patchRun, readRun, recordEvidence, setStage } from "../lib/run"
import { executeWriteback, type WritebackClient } from "../lib/writeback"
import type { DwContract, WritebackManifest, WritebackUnit } from "../lib/types"

type Envelope<T> = { code?: number; message?: string; msg?: string; data?: T }

async function call<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
  const token = authToken()
  const response = await fetch(`${apiHost()}/api${apiPath}`, {
    method,
    headers: {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text().catch(() => "")
  let envelope: Envelope<T> | null = null
  try {
    envelope = text ? (JSON.parse(text) as Envelope<T>) : null
  } catch {
    envelope = null
  }
  if (!response.ok || !envelope || (envelope.code !== undefined && envelope.code !== 200)) {
    throw new Error(envelope?.message || envelope?.msg || `HTTP ${response.status} ${method} ${apiPath}`)
  }
  return envelope.data as T
}

function httpClient(): WritebackClient {
  return {
    async createDraft(unit: WritebackUnit) {
      return call<{ assetVersion?: number | null; contentHash?: string | null }>("POST", "/ontology/v2/assets/drafts", {
        assetId: unit.assetId,
        entityType: unit.entityType,
        content: unit.content,
      })
    },
    async updateDraft(unit: WritebackUnit) {
      if (!unit.assetVersion) {
        throw new Error(`更新 draft 需要 assetVersion：${unit.assetId}`)
      }
      return call<{ assetVersion?: number | null; contentHash?: string | null }>(
        "PUT",
        `/ontology/v2/assets/drafts/${encodeURIComponent(unit.assetId)}/${unit.assetVersion}`,
        { assetId: unit.assetId, entityType: unit.entityType, content: unit.content, expectedContentHash: unit.expectedContentHash ?? null },
      )
    },
    async commitMachine(unit: WritebackUnit) {
      return call<{ assetVersion?: number | null; contentHash?: string | null }>("POST", "/ontology/v2/assets/commit", {
        assets: [{ assetId: unit.assetId, entityType: unit.entityType, content: unit.content }],
      })
    },
    async discardDraft(assetId: string) {
      await call<unknown>("DELETE", `/ontology/v2/assets/drafts/${encodeURIComponent(assetId)}`)
    },
  }
}

const def = tool({
  description:
    "G6 写回执行：重读 manifest 与 contract，确认 contractHash 未变且 W0–W4 全部通过后才写入；"
    + "语义资产走 POST /assets/drafts，DataTask/LineageEdge 走 /assets/commit。"
    + "confirm 必须为 true；失败立即停止并回滚本批新建 draft。agent 永不 approve/publish。返回 receiptPath、summary、units、rollback。",
  args: {
    runId: z.string().min(1),
    manifestPath: z.string().optional().describe("缺省读 run.writeback.manifestPath"),
    confirm: z.boolean().describe("必须为 true 才执行写回"),
    mode: z.enum(["drafts", "machine-commit", "mixed"]).optional(),
    batchId: z.string().optional(),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = readRun(root, args.runId)
      if (!run) return toolFail(DW_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if (args.confirm !== true) {
        return toolFail(DW_ERROR.INVALID_REQUEST, "写回必须显式 confirm=true（用户审阅 manifest 后）")
      }
      if (!run.contractPath || !fs.existsSync(run.contractPath)) {
        return toolFail(DW_ERROR.INVALID_REQUEST, "缺少已冻结 contract 文件，请先 dw-contract")
      }
      const manifestFile = args.manifestPath
        ? path.resolve(root, args.manifestPath)
        : run.writeback?.manifestPath
      if (!manifestFile || !fs.existsSync(manifestFile)) {
        return toolFail(DW_ERROR.INVALID_REQUEST, "缺少 writeback-manifest：请先 dw-writeback-plan")
      }
      const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as WritebackManifest
      if (args.batchId) manifest.batchId = args.batchId
      if (args.mode) manifest.mode = args.mode
      const contract = JSON.parse(fs.readFileSync(run.contractPath, "utf8")) as DwContract
      if (hasBlockers(manifest.blockers)) {
        return toolFail(manifest.blockers[0]?.code ?? DW_ERROR.WRITEBACK_PRECHECK, "manifest 预检未通过，一个资产都不写。", {
          precheck: manifest.precheck,
          blockers: manifest.blockers,
        })
      }

      const result = await executeWriteback({ manifest, contract, client: httpClient(), confirm: true })
      const domain = run.requirement.domainCodes[0] ?? run.requirement.businessName
      const receiptPath = path.join(writebackDir(root, domain), "writeback-receipt.json")
      fs.mkdirSync(path.dirname(receiptPath), { recursive: true })
      writeJsonAtomic(receiptPath, result.receipt)
      insertRunEvent(root, {
        runId: args.runId,
        kit: "dw-dev",
        type: result.ok ? "writeback.completed" : "writeback.failed",
        level: result.ok ? "info" : "error",
        detail: { batchId: result.receipt.batchId, summary: result.receipt.summary },
      })
      patchRun(root, args.runId, (state) => ({
        ...setStage(state, "G6", result.ok ? "passed" : "failed", `drafted=${result.receipt.summary.drafted} committed=${result.receipt.summary.committed}`),
        writeback: {
          ...state.writeback,
          manifestPath: manifestFile,
          receiptPath,
          pendingApproval: result.receipt.summary.pendingApproval,
        },
      }))
      const evidencePath = recordEvidence(root, args.runId, "writeback-receipt.json", result.receipt, "dw-writeback")
      const payload = {
        runId: args.runId,
        receiptPath: path.relative(root, receiptPath),
        summary: result.receipt.summary,
        units: result.receipt.units,
        rollback: result.receipt.rollback,
        warnings: result.ok ? [] : ["写回未全部成功；按回执处理待人工动作。"],
        evidencePath,
        next: "人工 approve draft 后由平台 publish；dw-finalize 只读预检",
      }
      if (!result.ok) return toolFail(result.code ?? DW_ERROR.WRITEBACK_PARTIAL, "写回失败或预检未通过", payload)
      return toolOk(payload, { maxBytes: 24 * 1024 })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-writeback", def)
