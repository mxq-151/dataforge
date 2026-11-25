/**
 * 本体数据集读取与完整性断言（四套 agentkit 共用）。
 *
 * 只走发布快照 `GET /ontology/v1/snapshots/{id}`，并提供 manifest 门禁视图：
 * - 快照自身不携带 quarantined / notCovered / unverifiedScope，必须与 manifest 成对判断；
 * - §5.2 硬要求：`entityCount == 实际返回数`、`meta.instanceVersion == snapshot.instanceVersion`，
 *   任一不一致整份读面按 `unknown` 处理，不得降级成「部分可用」；
 * - 数据集发现优先显式 `snapshotId`；未显式给出时先取最新 `succeeded` generation 的
 *   manifest.snapshotId，没有 generation 记录时兜底取「最近发布的快照」（面板手工发布，
 *   来源标 manual），并明确标注来源，避免把「最新」当成「本次 run 钉住的版本」。
 */
import {
  getGeneration,
  getSnapshot,
  listGenerations,
  listSnapshots,
  type GenerationVO,
  type JsonObject,
  type OntologyEntityVO,
  type OntologyResult,
  type SnapshotHeaderVO,
  type SnapshotVO,
} from "./ontology"

export type DatasetIssueSeverity = "blocking" | "warning"

export type DatasetIssue = {
  code: string
  severity: DatasetIssueSeverity
  message: string
  entityIds?: string[]
}

export type QuarantineEntry = { entityId: string; reason?: string; entityType?: string }

export type DatasetManifest = {
  generationId?: string
  projectKey?: string
  releaseVersion?: string
  instanceVersion?: number
  snapshotId?: string
  counts: Record<string, number>
  gate: {
    blocking: number
    warnings: number
    unverified: number
    quarantined: number
    committed: number
    skipped: number
    shapesUnknown: boolean
  }
  quarantined: QuarantineEntry[]
  warnings: string[]
  notCovered: string[]
  checked: string[]
  unverifiedScope: string[]
}

export type DatasetSource = "explicit" | "generation" | "manual"

export type DatasetStatus = "ok" | "partial" | "unknown"

export type DomainInfo = {
  code: string
  name: string
  description?: string
  db?: string
  basis?: string
  weak: boolean
  weakReasons: string[]
  tableIds: string[]
  hasDomainEntity: boolean
}

export type OntologyDataset = {
  projectKey: string
  snapshotId: string
  instanceVersion: number | null
  entityCount: number | null
  resolvedBy: DatasetSource
  generationId?: string
  releaseVersion?: string
  generationStatus?: string
  entities: OntologyEntityVO[]
  manifest: DatasetManifest | null
  issues: DatasetIssue[]
  /** 快照自身完整性：数量/版本/状态任一不符即 unknown。 */
  integrity: "ok" | "unknown"
  /** manifest 门禁：缺失=unknown，存在 quarantine/unverified/notCovered/shapesUnknown=partial。 */
  gating: "ok" | "partial" | "unknown"
  status: DatasetStatus
  /** integrity=ok 才可继续；partial 仍可产出，但必须在产物中显式标注未验证范围。 */
  usable: boolean
  domains: DomainInfo[]
}

export type LoadDatasetOptions = {
  /** 显式数据版本；优先级最高，来源标记为 explicit。 */
  snapshotId?: string
  /** 显式 generation；只在没有 snapshotId 时用于取 manifest。 */
  generationId?: string
  /** 直接指定 manifest（随 run 上下文下发时使用）。 */
  manifest?: JsonObject | null
  limitGenerations?: number
}

const KNOWN_TABLE_TYPES = new Set(["SourceEntity", "SourceTable"])

export function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {}
}

export function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

export function str(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value
  if (typeof value === "number") return String(value)
  return undefined
}

export function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

export function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

export function payloadOf(entity: OntologyEntityVO): JsonObject {
  return asObject(entity.payload)
}

/** 关系原文统一成 `Record<string, string[]>`：后端允许单值或数组。 */
export function relationsOf(entity: OntologyEntityVO): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [name, raw] of Object.entries(asObject(entity.relations))) {
    const values = (Array.isArray(raw) ? raw : [raw])
      .map((item) => (typeof item === "string" ? item : ""))
      .filter((item) => item !== "")
    if (values.length > 0) out[name] = [...new Set(values)]
  }
  return out
}

export function relationTargets(entity: OntologyEntityVO, relation: string): string[] {
  return relationsOf(entity)[relation] ?? []
}

export function entitiesOfType(dataset: OntologyDataset, entityType: string): OntologyEntityVO[] {
  return dataset.entities.filter((entity) => entity.entityType === entityType)
}

export function entityById(dataset: OntologyDataset, entityId: string): OntologyEntityVO | undefined {
  return dataset.entities.find((entity) => entity.entityId === entityId)
}

/** 域码：实体字段优先，SubjectDomain 回落到 payload.domainCode。 */
export function domainCodeOf(entity: OntologyEntityVO): string | undefined {
  return str(entity.domainCode) ?? str(payloadOf(entity).domainCode)
}

export function tableEntitiesOfDomain(dataset: OntologyDataset, domainCode: string): OntologyEntityVO[] {
  return dataset.entities.filter(
    (entity) => KNOWN_TABLE_TYPES.has(entity.entityType) && domainCodeOf(entity) === domainCode,
  )
}

export function parseManifest(raw: JsonObject | null | undefined): DatasetManifest | null {
  if (!raw || typeof raw !== "object") return null
  const gate = asObject(raw.gate)
  const countsRaw = asObject(raw.counts)
  const counts: Record<string, number> = {}
  for (const [key, value] of Object.entries(countsRaw)) {
    const parsed = num(value)
    if (parsed !== undefined) counts[key] = parsed
  }
  return {
    generationId: str(raw.generationId),
    projectKey: str(raw.projectKey),
    releaseVersion: str(raw.releaseVersion),
    instanceVersion: num(raw.instanceVersion),
    snapshotId: str(raw.snapshotId),
    counts,
    gate: {
      blocking: num(gate.blocking) ?? 0,
      warnings: num(gate.warnings) ?? 0,
      unverified: num(gate.unverified) ?? 0,
      quarantined: num(gate.quarantined) ?? 0,
      committed: num(gate.committed) ?? 0,
      skipped: num(gate.skipped) ?? 0,
      shapesUnknown: bool(gate.shapesUnknown) === true,
    },
    quarantined: asArray<JsonObject>(raw.quarantined)
      .map((item) => ({
        entityId: str(item.entityId) ?? "",
        reason: str(item.reason) ?? str(item.message),
        entityType: str(item.entityType),
      }))
      .filter((item) => item.entityId !== ""),
    warnings: asArray<unknown>(raw.warnings).map((item) => String(item)).filter(Boolean),
    notCovered: asArray<unknown>(raw.notCovered).map((item) => String(item)).filter(Boolean),
    checked: asArray<unknown>(raw.checked).map((item) => String(item)).filter(Boolean),
    unverifiedScope: asArray<unknown>(raw.unverifiedScope).map((item) => String(item)).filter(Boolean),
  }
}

/** `entityId（原因）` 形式里取出 entityId；取不到就原样返回整条。 */
function unverifiedEntityId(entry: string): string {
  const match = /^([^\s（(]+)/.exec(entry.trim())
  return match ? match[1] : entry
}

function integrityIssues(snapshot: SnapshotVO, metaInstanceVersion?: number): DatasetIssue[] {
  const issues: DatasetIssue[] = []
  const entities = asArray<OntologyEntityVO>(snapshot.entities)
  const declared = num(snapshot.entityCount)
  if (declared === undefined || declared !== entities.length) {
    issues.push({
      code: "E_SNAPSHOT_INCOMPLETE",
      severity: "blocking",
      message: `快照声明 ${declared ?? "未知"} 个实体，实际返回 ${entities.length} 个；按 unknown 处理`,
    })
  }
  const snapshotVersion = num(snapshot.instanceVersion)
  const metaVersion = num(metaInstanceVersion)
  if (snapshotVersion !== undefined && metaVersion !== undefined && snapshotVersion !== metaVersion) {
    issues.push({
      code: "E_SNAPSHOT_VERSION_MISMATCH",
      severity: "blocking",
      message: `meta.instanceVersion=${metaVersion} 与 snapshot.instanceVersion=${snapshotVersion} 不一致`,
    })
  }
  if (entities.length === 0) {
    issues.push({
      code: "E_SNAPSHOT_EMPTY",
      severity: "blocking",
      message: "快照没有实体：生成管线尚未产出可读数据",
    })
  }
  const notConfirmed = entities.filter((entity) => (entity.status ?? "confirmed") !== "confirmed")
  if (notConfirmed.length > 0) {
    issues.push({
      code: "E_SNAPSHOT_UNCONFIRMED",
      severity: "blocking",
      message: `快照含 ${notConfirmed.length} 个非 confirmed 实体，读面不可信`,
      entityIds: notConfirmed.map((entity) => entity.entityId),
    })
  }
  return issues
}

function gatingIssues(manifest: DatasetManifest | null, snapshotId: string): DatasetIssue[] {
  if (!manifest) {
    return [
      {
        code: "E_MANIFEST_MISSING",
        severity: "warning",
        message: `快照 ${snapshotId} 未找到对应 manifest：quarantined/notCovered/unverifiedScope 未知，产物需显式标注`,
      },
    ]
  }
  const issues: DatasetIssue[] = []
  if (manifest.snapshotId && manifest.snapshotId !== snapshotId) {
    issues.push({
      code: "E_MANIFEST_MISMATCH",
      severity: "blocking",
      message: `manifest.snapshotId=${manifest.snapshotId} 与请求快照 ${snapshotId} 不一致`,
    })
  }
  if (manifest.gate.blocking > 0) {
    issues.push({
      code: "E_GATE_BLOCKING",
      severity: "blocking",
      message: `manifest 记录 ${manifest.gate.blocking} 个全局阻断项，本快照不应被当作用户可用数据`,
    })
  }
  if (manifest.gate.shapesUnknown) {
    issues.push({
      code: "E_SHAPES_UNKNOWN",
      severity: "warning",
      message: "发布时 shapes 版本缺失，实体级校验未执行",
    })
  }
  if (manifest.unverifiedScope.length > 0) {
    issues.push({
      code: "E_UNVERIFIED_SCOPE",
      severity: "warning",
      message: `${manifest.unverifiedScope.length} 个实体失效暂缓/引用未闭合，不得当作已校验`,
      entityIds: manifest.unverifiedScope.map(unverifiedEntityId),
    })
  }
  if (manifest.quarantined.length > 0) {
    issues.push({
      code: "E_QUARANTINED",
      severity: "warning",
      message: `${manifest.quarantined.length} 个实体在生成期被隔离，快照中不存在`,
      entityIds: manifest.quarantined.map((item) => item.entityId),
    })
  }
  if (manifest.notCovered.length > 0) {
    issues.push({
      code: "E_NOT_COVERED",
      severity: "warning",
      message: `交付级闭包有 ${manifest.notCovered.length} 项未覆盖，不能宣称已全量校验`,
    })
  }
  return issues
}

function buildDomains(
  projectKey: string,
  entities: OntologyEntityVO[],
  issues: DatasetIssue[],
): DomainInfo[] {
  const domains = new Map<string, DomainInfo>()
  for (const entity of entities) {
    if (entity.entityType !== "SubjectDomain") continue
    const payload = payloadOf(entity)
    const code = domainCodeOf(entity)
    if (!code) {
      issues.push({
        code: "E_DOMAIN_CODE_MISSING",
        severity: "warning" as DatasetIssueSeverity,
        message: `SubjectDomain ${entity.entityId} 缺少 domainCode，已跳过`,
        entityIds: [entity.entityId],
      })
      continue
    }
    domains.set(code, {
      code,
      name: str(payload.name) ?? entity.name ?? code,
      description: str(payload.description),
      db: str(payload.db),
      basis: str(payload.basis),
      weak: bool(payload.weak) === true,
      weakReasons: asArray<unknown>(payload.weakReasons).map((item) => String(item)),
      tableIds: relationTargets(entity, "contains"),
      hasDomainEntity: true,
    })
  }

  const tableDomainCodes = new Set<string>()
  for (const entity of entities) {
    if (!KNOWN_TABLE_TYPES.has(entity.entityType)) continue
    const code = domainCodeOf(entity)
    if (!code) continue
    tableDomainCodes.add(code)
    const existing = domains.get(code)
    if (existing) {
      if (!existing.tableIds.includes(entity.entityId)) existing.tableIds.push(entity.entityId)
    } else {
      domains.set(code, {
        code,
        name: code,
        weak: false,
        weakReasons: [],
        tableIds: [entity.entityId],
        hasDomainEntity: false,
      })
    }
  }

  for (const [code, domain] of domains) {
    if (!domain.hasDomainEntity) {
      issues.push({
        code: "E_DOMAIN_ENTITY_MISSING",
        severity: "warning",
        message: `域码 ${code} 有表归属但缺少 SubjectDomain 实体（projectKey=${projectKey}），文档需标注域元数据缺失`,
        entityIds: domain.tableIds,
      })
    }
    if (domain.tableIds.length === 0) {
      issues.push({
        code: "E_EMPTY_DOMAIN",
        severity: "warning",
        message: `域 ${code} 没有 contains 表，按空域处理，不生成假数据`,
        entityIds: [code],
      })
    }
  }

  return [...domains.values()].sort((a, b) => a.code.localeCompare(b.code))
}

async function pickGeneration(
  projectKey: string,
  limit: number,
): Promise<OntologyResult<{ generation: GenerationVO; all: GenerationVO[] }>> {
  const listed = await listGenerations(projectKey, limit)
  if (listed.status !== "ok") return listed
  const all = asArray<GenerationVO>(listed.data)
  const succeeded = all
    .filter((item) => item.status === "succeeded" && str(item.snapshotId))
    .sort((a, b) => String(b.finishedAt ?? b.startedAt ?? "").localeCompare(String(a.finishedAt ?? a.startedAt ?? "")))
  if (succeeded.length === 0) {
    const failed = all.filter((item) => item.status === "failed").length
    return {
      status: "not_found",
      code: "E_DATASET_NOT_FOUND",
      message:
        `projectKey=${projectKey} 没有成功发布的数据集（最近 ${all.length} 次生成中 ${failed} 次失败）。`
        + "请先在平台触发本体生成并确认 status=succeeded，或显式传入 snapshotId。",
      retryable: false,
    }
  }
  return { status: "ok", data: { generation: succeeded[0], all }, raw: listed.raw }
}

/** 无 generation 可用时兜底查快照目录，并把两路检查结果合成一条可行动的错误。 */
function datasetNotFoundMessage(
  picked: { message: string },
  manual: OntologyResult<SnapshotHeaderVO[]>,
): string {
  const snapshotNote = manual.status === "ok"
    ? `快照目录里也没有已发布快照（${asArray<SnapshotHeaderVO>(manual.data).length} 条）。`
    : `快照目录不可用（${manual.code}）。`
  return `${picked.message}${snapshotNote}` +
    "可在平台触发生成并等 status=succeeded，或在知识库本体面板点「发布快照」后重试。"
}

/**
 * 解析并装载数据集。
 *
 * 返回 `status=ok` 表示快照取到了；是否可用看 `usable` / `status`。业务失败（无数据集、
 * 快照不存在、无权限）走错误分支，调用方直接转成自己的错误码，不得自造空数据集。
 */
export async function loadDataset(
  projectKey: string,
  options: LoadDatasetOptions = {},
): Promise<OntologyResult<OntologyDataset>> {
  if (!projectKey || projectKey.trim() === "") {
    return {
      status: "bad_request",
      code: "E_INVALID_REQUEST",
      message: "projectKey 必填：读方不得隐式使用后端默认项目",
      retryable: false,
    }
  }

  let snapshotId = options.snapshotId?.trim() || undefined
  let resolvedBy: DatasetSource = snapshotId ? "explicit" : "generation"
  let generation: GenerationVO | undefined
  let generationList: GenerationVO[] = []

  if (!snapshotId) {
    const picked = await pickGeneration(projectKey, options.limitGenerations ?? 20)
    if (picked.status !== "ok") {
      // 生成记录缺失 ≠ 没有数据：面板「发布快照」/ 手工 POST /snapshots 只固化快照、
      // 不写 generation。兜底取最近发布的快照（来源标 manual），不要逼用户抄 snapshotId。
      const manual = await listSnapshots(projectKey, 5)
      const published = manual.status === "ok"
        ? asArray<SnapshotHeaderVO>(manual.data)
            .filter((item) => str(item.snapshotId))
            .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
        : []
      const latest = published[0]
      if (!latest) {
        return {
          status: "not_found",
          code: "E_DATASET_NOT_FOUND",
          message: datasetNotFoundMessage(picked, manual),
          retryable: false,
        }
      }
      snapshotId = str(latest.snapshotId)
      resolvedBy = "manual"
    } else {
      generation = picked.data.generation
      generationList = picked.data.all
      snapshotId = str(generation.snapshotId)
      if (!snapshotId) {
        return {
          status: "not_found",
          code: "E_DATASET_NOT_FOUND",
          message: `generation ${generation.generationId} 标记 succeeded 但没有 snapshotId`,
          retryable: false,
        }
      }
    }
  }

  const snapshotResult = await getSnapshot(snapshotId)
  if (snapshotResult.status !== "ok") return snapshotResult
  const snapshot = snapshotResult.data
  if (!snapshot || !str(snapshot.snapshotId)) {
    return {
      status: "unavailable",
      code: "E_UNAVAILABLE",
      message: `快照 ${snapshotId} 返回空载荷`,
      retryable: true,
    }
  }
  if (snapshot.projectKey && snapshot.projectKey !== projectKey) {
    return {
      status: "bad_request",
      code: "E_PROJECT_MISMATCH",
      message: `快照 ${snapshotId} 属于 projectKey=${snapshot.projectKey}，与请求 ${projectKey} 不一致`,
      retryable: false,
    }
  }

  // manifest 与快照成对：显式快照也要找到对应 generation 才拿得到门禁信息。
  let manifestRaw: JsonObject | null = options.manifest ? asObject(options.manifest) : null
  if (!manifestRaw) {
    const targetGenerationId =
      options.generationId
      ?? generation?.generationId
      ?? generationList.find((item) => item.snapshotId === snapshot.snapshotId)?.generationId
    if (targetGenerationId) {
      const detail = await getGeneration(targetGenerationId)
      if (detail.status === "ok" && detail.data) {
        generation = generation ?? detail.data
        manifestRaw = asObject(detail.data.manifest)
      }
    } else if (!generation) {
      // 显式快照但没有 generation 线索：查一次最近列表，命中则取详情。
      const listed = await listGenerations(projectKey, options.limitGenerations ?? 20)
      if (listed.status === "ok") {
        const match = asArray<GenerationVO>(listed.data).find((item) => item.snapshotId === snapshot.snapshotId)
        if (match) {
          const detail = await getGeneration(match.generationId)
          if (detail.status === "ok" && detail.data) {
            generation = detail.data
            manifestRaw = asObject(detail.data.manifest)
          }
        }
      }
    }
  }

  const manifest = parseManifest(manifestRaw)
  const entities = asArray<OntologyEntityVO>(snapshot.entities)
  const issues = [
    ...integrityIssues(snapshot, snapshotResult.meta?.instanceVersion),
    ...gatingIssues(manifest, snapshot.snapshotId),
  ]
  const domains = buildDomains(projectKey, entities, issues)

  const integrity: "ok" | "unknown" = issues.some(
    (issue) => issue.severity === "blocking" && !issue.code.startsWith("E_GATE_") && issue.code !== "E_MANIFEST_MISMATCH",
  )
    ? "unknown"
    : "ok"
  const gatingBlocking = issues.some(
    (issue) => issue.severity === "blocking" && (issue.code.startsWith("E_GATE_") || issue.code === "E_MANIFEST_MISMATCH"),
  )
  const gatingWarnings = issues.some((issue) => issue.severity === "warning")
  const gating: "ok" | "partial" | "unknown" = gatingBlocking || !manifest
    ? "unknown"
    : gatingWarnings
      ? "partial"
      : "ok"

  const status: DatasetStatus = integrity === "unknown" || gating === "unknown"
    ? "unknown"
    : gating === "partial"
      ? "partial"
      : "ok"

  const dataset: OntologyDataset = {
    projectKey,
    snapshotId: snapshot.snapshotId,
    instanceVersion: num(snapshot.instanceVersion) ?? null,
    entityCount: num(snapshot.entityCount) ?? null,
    resolvedBy,
    generationId: manifest?.generationId ?? generation?.generationId,
    releaseVersion: manifest?.releaseVersion ?? str(generation?.releaseVersion) ?? snapshotResult.meta?.releaseVersion,
    generationStatus: generation?.status,
    entities,
    manifest,
    issues,
    integrity,
    gating,
    status,
    usable: integrity === "ok",
    domains,
  }
  return {
    status: "ok",
    data: dataset,
    meta: snapshotResult.meta,
    warning: snapshotResult.warning,
    raw: snapshotResult.raw,
  }
}

/** 工具层统一门禁：integrity 不过直接拒绝；partial 允许但要带提示。 */
export function datasetGate(dataset: OntologyDataset): {
  ok: boolean
  blockers: DatasetIssue[]
  warnings: DatasetIssue[]
} {
  const blockers = dataset.issues.filter((issue) => issue.severity === "blocking")
  const warnings = dataset.issues.filter((issue) => issue.severity === "warning")
  return { ok: dataset.integrity === "ok", blockers, warnings }
}

/** 写证据/报告用的稳定摘要（不含全量 payload，避免证据文件过大）。 */
export function datasetSummary(dataset: OntologyDataset): JsonObject {
  return {
    projectKey: dataset.projectKey,
    snapshotId: dataset.snapshotId,
    instanceVersion: dataset.instanceVersion,
    entityCount: dataset.entityCount,
    actualEntities: dataset.entities.length,
    resolvedBy: dataset.resolvedBy,
    generationId: dataset.generationId ?? null,
    releaseVersion: dataset.releaseVersion ?? null,
    status: dataset.status,
    integrity: dataset.integrity,
    gating: dataset.gating,
    usable: dataset.usable,
    domains: dataset.domains.map((domain) => ({
      code: domain.code,
      name: domain.name,
      weak: domain.weak,
      tableCount: domain.tableIds.length,
      hasDomainEntity: domain.hasDomainEntity,
    })),
    issues: dataset.issues,
    manifestGate: dataset.manifest?.gate ?? null,
    unverifiedScope: dataset.manifest?.unverifiedScope ?? [],
    quarantined: dataset.manifest?.quarantined ?? [],
    notCovered: dataset.manifest?.notCovered ?? [],
  }
}
