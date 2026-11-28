/** 工具层公共入口：装载本体数据集、解析 `--req requirement-docs/{domain}`、域与门禁摘要。 */
import path from "node:path"
import fs from "node:fs"
import { loadDataset, type DomainInfo, type LoadDatasetOptions, type OntologyDataset } from "../../shared/lib/dataset"
import { toolFail } from "../../shared/lib/http"
import { readJson } from "../../shared/lib/io"
import { reqHandoffPath, safeDomainDirName } from "./constants"
import type { DwRun } from "./state"

export type LoadedDataset =
  | { ok: true; dataset: OntologyDataset }
  | { ok: false; failure: string }

export type ReqHandoffDomain = {
  name?: string
  code?: string
  dir?: string
  docPath?: string
  deliveryPath?: string
  tableCount?: number
  metricCount?: number
  weak?: boolean
}

export type ReqHandoff = {
  version?: number
  runId?: string
  projectKey?: string
  businessName?: string
  dataset?: Record<string, unknown>
  domains?: ReqHandoffDomain[]
}

export type ResolvedReq =
  | {
      ok: true
      reqDir: string
      dirName: string
      domainCode: string
      domainName?: string
      projectKey: string
      publishVersion?: number
      generationId?: string
      docPath?: string
      deliveryPath?: string
      businessName?: string
      handoffPath: string
      handoffRunId?: string
    }
  | { ok: false, code: string; message: string; available?: string[] }

export function readReqHandoff(root: string): ReqHandoff | null {
  return readJson<ReqHandoff>(reqHandoffPath(root))
}

function strOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function numOf(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

/**
 * 解析主题域输入。只接受 handoff v2 里登记过的域，避免模型猜目录名；
 * 旧扁平文档（docs/*_开发需求.md）没有 handoff，无法拿到数据版本，直接拒绝并给出迁移建议。
 */
export function resolveReq(root: string, req: string): ResolvedReq {
  const normalized = req.replace(/\\/g, "/").replace(/\/+$/, "")
  if (normalized.startsWith("docs/") || normalized.endsWith("_开发需求.md")) {
    return {
      ok: false,
      code: "E_REQ_LEGACY_INPUT",
      message: `旧扁平需求文档不受支持：${req}。请用「需求编写」重新生成 requirement-docs/{domain} 并 finalize 后再开发。`,
    }
  }
  const handoff = readReqHandoff(root)
  const handoffPath = reqHandoffPath(root)
  if (!handoff) {
    return {
      ok: false,
      code: "E_HANDOFF_MISSING",
      message: `未找到 req-doc/handoff.json（${handoffPath}）：请先执行「需求编写」write-req 并 finalize。`,
    }
  }
  if (Number(handoff.version) < 2 || !Array.isArray(handoff.domains)) {
    return {
      ok: false,
      code: "E_HANDOFF_VERSION",
      message: `handoff.json 版本过旧（需要 v2 的按域指针），请重新执行「需求编写」finalize。`,
    }
  }
  const dirName = safeDomainDirName(path.basename(normalized))
  const domains = handoff.domains
  const available = domains.map((item) => item.dir ?? item.name ?? item.code ?? "").filter(Boolean)
  const hit = domains.find((item) => {
    const dir = (item.dir ?? "").replace(/\\/g, "/").replace(/\/+$/, "")
    return dir === normalized
      || path.posix.basename(dir) === dirName
      || safeDomainDirName(item.name ?? item.code) === dirName
  })
  if (!hit) {
    return {
      ok: false,
      code: "E_DOMAIN_NOT_FOUND",
      message: `handoff.json 中没有主题域 ${dirName}；可用主题域：${available.join("、") || "（空）"}`,
      available,
    }
  }
  const domainCode = strOf(hit.code)
  if (!domainCode) {
    return { ok: false, code: "E_DOMAIN_CODE_MISSING", message: `handoff 中的域 ${dirName} 缺少 code 字段` }
  }
  const projectKey = strOf(handoff.projectKey)
  if (!projectKey) {
    return { ok: false, code: "E_PROJECT_MISSING", message: "handoff.json 缺少 projectKey，无法锁定项目" }
  }
  const docPath = strOf(hit.docPath)
  if (docPath && !fs.existsSync(docPath)) {
    return {
      ok: false,
      code: "E_REQ_DOC_MISSING",
      message: `handoff 登记的需求文档不存在：${docPath}；请重新执行 req-render / req-finalize。`,
    }
  }
  const dataset = handoff.dataset ?? {}
  return {
    ok: true,
    reqDir: normalized,
    dirName,
    domainCode,
    domainName: strOf(hit.name),
    projectKey,
    publishVersion: numOf(dataset.publishVersion),
    generationId: strOf(dataset.generationId),
    docPath,
    deliveryPath: strOf(hit.deliveryPath),
    businessName: strOf(handoff.businessName),
    handoffPath,
    handoffRunId: strOf(handoff.runId),
  }
}

export async function loadForTool(projectKey: string, options: LoadDatasetOptions = {}): Promise<LoadedDataset> {
  const result = await loadDataset(projectKey, options)
  if (result.status !== "ok") {
    return { ok: false, failure: toolFail(result.code, result.message, { status: result.status }) }
  }
  return { ok: true, dataset: result.data }
}

/** 按 run 记录的数据版本重新装载，保证同一 run 内不漂移。 */
export function loadFromRun(root: string, run: DwRun): Promise<LoadedDataset> {
  return loadForTool(run.projectKey, {
    publishVersion: run.source.publishVersion,
  })
}

export function domainOf(dataset: OntologyDataset, code: string): DomainInfo | undefined {
  return dataset.domains.find((domain) => domain.code === code)
}

export function dirNameOf(dataset: OntologyDataset, code: string): string {
  const domain = domainOf(dataset, code)
  const used = new Set<string>()
  for (const item of dataset.domains) {
    let dir = safeDomainDirName(item.name || item.code)
    if (used.has(dir)) dir = safeDomainDirName(`${item.name || item.code}-${item.code}`)
    used.add(dir)
    if (item.code === code) return dir
  }
  return safeDomainDirName(domain?.name ?? code)
}

export function datasetBlockers(dataset: OntologyDataset): string[] {
  return dataset.issues
    .filter((issue) => issue.severity === "blocking")
    .map((issue) => `${issue.code}: ${issue.message}`)
}

export function datasetWarnings(dataset: OntologyDataset): string[] {
  return dataset.issues
    .filter((issue) => issue.severity === "warning")
    .map((issue) => `${issue.code}: ${issue.message}`)
}
