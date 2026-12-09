/**
 * 本体数据集读取与完整性断言（四套 agentkit 共用）。
 *
 * v1 dataset-snapshots 已下线，读面改为「发布版 + 资产枚举」：
 * - `GET /ontology/v2/releases/current` 取当前 `publishVersion`（显式 publishVersion 优先）；
 * - `GET /ontology/v2/releases/schema/latest` 的 `vocabulary.entityClasses`（跳过 abstract）
 *   枚举实体类型，逐类 `GET /ontology/v2/assets?scope=published&publishVersion=N` 分页；
 * - 逐资产 `GET /ontology/v2/assets?assetId=…` 读 payload/relations（表详情内联 fields）；
 * - §5.2 硬要求：实际实体数必须等于发布版 `assetCount`，`contentHash` 必须存在，任一资产
 *   不属于该发布版或非 published 即整份读面按 `unknown` 处理，不得降级成「部分可用」；
 * - manifest 只在调用方显式传入时做 quarantine/unverified/notCovered 门禁；缺失不再判 unknown。
 */
import {
  getAsset,
  getLatestSchemaRelease,
  getPublishCurrent,
  getPublishVersion,
  listAssets,
  type AssetDetailVO,
  type AssetFieldVO,
  type AssetSummaryVO,
  type JsonObject,
  type OntologyEntityVO,
  type OntologyResult,
  type PublishVersionVO,
  type SchemaEntityClassVO,
  activePublishVersionPin,
  isPublishVersionUnavailableError,
  missingPublishVersionResult,
  publishVersionUnavailableResult,
  PUBLISH_VERSION_NOT_FOUND_CODE,
  PUBLISH_VERSION_UNAVAILABLE_MESSAGE,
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

export type DatasetSource = "explicit" | "current"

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
  /** 本次钉定的发布版本（stateRevision 与 publishVersion 同值）。 */
  publishVersion: number
  /** 发布版内容指纹；缺失即无法校验，按 unknown 处理。 */
  contentHash: string | null
  /** 发布版声明的资产总数（含字段资产）。 */
  assetCount: number | null
  resolvedBy: DatasetSource
  /** v2 不再产出 generation；保留供旧 run 读取。 */
  generationId?: string
  releaseVersion?: string
  schemaRelease?: string
  entities: OntologyEntityVO[]
  manifest: DatasetManifest | null
  issues: DatasetIssue[]
  /** 发布版自身完整性：数量/指纹/版本/状态任一不符即 unknown。 */
  integrity: "ok" | "unknown"
  /** manifest 门禁：缺失只记 warning；存在 quarantine/unverified/notCovered/shapesUnknown=partial。 */
  gating: "ok" | "partial" | "unknown"
  status: DatasetStatus
  /** integrity=ok 才可继续；partial 仍可产出，但必须在产物中显式标注未验证范围。 */
  usable: boolean
  domains: DomainInfo[]
}

export type LoadDatasetOptions = {
  /** 显式钉定发布版；缺省取 publish/current。 */
  publishVersion?: number
  /** 直接指定 manifest（随 run 上下文下发时使用）。 */
  manifest?: JsonObject | null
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

function integrityIssues(input: {
  publishVersion: number
  assetCount: number | null
  contentHash: string | null
  actualCount: number
  versionMismatch: string[]
  detailUnavailable: string[]
}): DatasetIssue[] {
  const issues: DatasetIssue[] = []
  if (input.publishVersion <= 0) {
    issues.push({
      code: "E_PUBLISH_VERSION_MISSING",
      severity: "blocking",
      message: "没有可用的发布版本：请先在平台发布本体后再读取数据集",
    })
  }
  if (!input.contentHash) {
    issues.push({
      code: "E_CONTENT_HASH_MISSING",
      severity: "blocking",
      message: "固定发布版本未返回 contentHash，无法校验内容完整性；按 unknown 处理",
    })
  }
  if (input.assetCount === null || input.assetCount !== input.actualCount) {
    issues.push({
      code: "E_ASSET_COUNT_MISMATCH",
      severity: "blocking",
      message: `固定发布版本声明 ${input.assetCount ?? "未知"} 个资产，实际装载 ${input.actualCount} 个；按 unknown 处理`,
    })
  }
  if (input.detailUnavailable.length > 0) {
    issues.push({
      code: "E_ASSET_DETAIL_UNAVAILABLE",
      severity: "blocking",
      message: `${input.detailUnavailable.length} 个资产详情读取失败，读面不完整`,
      entityIds: input.detailUnavailable,
    })
  }
  if (input.versionMismatch.length > 0) {
    issues.push({
      code: "E_ASSET_VERSION_MISMATCH",
      severity: "blocking",
      message: `${input.versionMismatch.length} 个资产不属于固定发布版本或状态非 published`,
      entityIds: input.versionMismatch,
    })
  }
  if (input.actualCount === 0) {
    issues.push({
      code: "E_DATASET_EMPTY",
      severity: "blocking",
      message: "发布版没有可读资产：请先在平台导入并发布本体",
    })
  }
  return issues
}

function gatingIssues(manifest: DatasetManifest | null, datasetRef: string): DatasetIssue[] {
  if (!manifest) {
    return [
      {
        code: "E_MANIFEST_MISSING",
        severity: "warning",
        message: "固定发布版本未附带 manifest：quarantined/notCovered/unverifiedScope 未知，产物需显式标注",
      },
    ]
  }
  const issues: DatasetIssue[] = []
  if (manifest.snapshotId && manifest.snapshotId !== datasetRef) {
    issues.push({
      code: "E_MANIFEST_MISMATCH",
      severity: "blocking",
      message: "manifest.snapshotId 与固定发布版本不一致",
    })
  }
  if (manifest.gate.blocking > 0) {
    issues.push({
      code: "E_GATE_BLOCKING",
      severity: "blocking",
      message: `manifest 记录 ${manifest.gate.blocking} 个全局阻断项，本发布版不应被当作用户可用数据`,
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
      message: `${manifest.quarantined.length} 个实体在生成期被隔离，发布版中不存在`,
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

const PAGE_SIZE = 500
const DETAIL_CONCURRENCY = 6

/** 把 v2 资产详情还原成数据集实体；表的内联字段若是唯一来源则补齐 hasField。 */
function entityOfDetail(detail: AssetDetailVO): OntologyEntityVO {
  const payload = asObject(detail.payload)
  const relations = asObject(detail.relations) as Record<string, string | string[]>
  const fields = asArray<AssetFieldVO>(detail.fields)
  if (detail.entityType === "SourceEntity" && fields.length > 0 && relations.hasField === undefined) {
    relations.hasField = fields.map((field) => field.assetId).filter((id) => typeof id === "string" && id !== "")
  }
  return {
    entityId: detail.assetId,
    entityType: detail.entityType,
    name: str(payload.name) ?? str(payload.table) ?? detail.assetId,
    domainCode: str(payload.domainCode),
    status: detail.state,
    revision: detail.assetVersion,
    payload,
    relations,
  }
}

function fieldEntityOf(field: AssetFieldVO): OntologyEntityVO {
  const payload = asObject(field.payload)
  return {
    entityId: field.assetId,
    entityType: str(field.entityType) ?? "SourceField",
    name: str(payload.column) ?? str(payload.name) ?? field.assetId,
    domainCode: str(payload.domainCode),
    status: str(field.state) ?? "published",
    revision: num(field.assetVersion) ?? null,
    payload,
    relations: null,
  }
}

/**
 * 解析并装载数据集。
 *
 * 返回 `status=ok` 表示发布版元信息取到了；是否可用看 `usable` / `status`。业务失败
 * （无发布版、schema 版本不可用、无权限）走错误分支，调用方直接转成自己的错误码，
 * 不得自造空数据集。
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

  const pin = activePublishVersionPin()
  if (pin && (!pin.version || pin.version <= 0)) {
    return pin.resolutionError ?? missingPublishVersionResult()
  }
  const requestedVersion = pin?.version ?? options.publishVersion
  // DSH run 作用域内不再请求 current；普通库调用保留原有“显式版本与 current 相同则复用元数据”行为。
  const stateResult = pin ? null : await getPublishCurrent()
  if (stateResult && (stateResult.status !== "ok" || !stateResult.data)) {
    return {
      status: "not_found",
      code: "E_DATASET_NOT_FOUND",
      message:
        `projectKey=${projectKey} 没有可用的发布版本（${stateResult.status === "ok" ? "空数据" : stateResult.code}）。`
        + "请先在平台「发布本体」后重试，或显式传入 publishVersion。",
      retryable: false,
    }
  }
  const state: PublishVersionVO | null = stateResult?.data ?? null
  const publishVersion = requestedVersion ?? state?.publishVersion
  if (!publishVersion || publishVersion <= 0) {
    return {
      status: "not_found",
      code: "E_DATASET_NOT_FOUND",
      message: `projectKey=${projectKey} 还没有任何成功发布版本：请先在平台发布本体。`,
      retryable: false,
    }
  }
  const resolvedBy: DatasetSource = options.publishVersion || pin?.version ? "explicit" : "current"

  // 历史钉定的 assetCount/contentHash 必须取该版本自身；只有确实读取过 current 且同版时才复用。
  let versionMeta: PublishVersionVO | { assetCount: number; contentHash?: string | null; schemaRelease?: string | null }
  if (state && publishVersion === state.publishVersion) {
    versionMeta = state
  } else {
    const versionResult = await getPublishVersion(publishVersion)
    if (versionResult.status === "ok") {
      if (!versionResult.data) {
        return {
          status: "unavailable",
          code: PUBLISH_VERSION_NOT_FOUND_CODE,
          message: PUBLISH_VERSION_UNAVAILABLE_MESSAGE,
          retryable: false,
        }
      }
      versionMeta = versionResult.data
    } else {
      if (isPublishVersionUnavailableError(versionResult)) {
        return publishVersionUnavailableResult(versionResult)
      }
      return {
        status: versionResult.status,
        code: PUBLISH_VERSION_NOT_FOUND_CODE,
        message: versionResult.message,
        retryable: versionResult.retryable,
      }
    }
  }
  const assetCount = num(versionMeta.assetCount) ?? null
  const contentHash = str(versionMeta.contentHash) ?? null
  const schemaRelease = str(versionMeta.schemaRelease)

  const schemaResult = await getLatestSchemaRelease()
  if (schemaResult.status === "ok") {
    if (!schemaResult.data) {
      return {
        status: "unavailable",
        code: "E_SCHEMA_UNAVAILABLE",
        message: "读取模式版本失败：空数据",
        retryable: true,
      }
    }
  } else {
    return {
      status: schemaResult.status,
      code: "E_SCHEMA_UNAVAILABLE",
      message: `读取模式版本失败：${schemaResult.message}`,
      retryable: schemaResult.retryable ?? true,
    }
  }
  const entityClasses = asArray<SchemaEntityClassVO>(schemaResult.data.vocabulary?.entityClasses).filter(
    (item) => item && item.abstract !== true && str(item.name),
  )
  if (entityClasses.length === 0) {
    return {
      status: "unavailable",
      code: "E_SCHEMA_EMPTY",
      message: "模式版本没有可枚举的实体类，无法装载数据集",
      retryable: false,
    }
  }

  // 逐实体类分页收摘要（同一 assetId 只保留一次）。
  const summaries = new Map<string, AssetSummaryVO>()
  for (const entityClass of entityClasses) {
    const entityType = str(entityClass.name)
    if (!entityType) continue
    let current = 1
    let collected = 0
    for (;;) {
      const page = await listAssets({ entityType, scope: "published", publishVersion, current, size: PAGE_SIZE })
      if (page.status !== "ok") return page
      const records = asArray<AssetSummaryVO>(page.data.records)
      for (const row of records) {
        const assetId = str(row.assetId)
        if (assetId && !summaries.has(assetId)) summaries.set(assetId, row)
      }
      collected += records.length
      const total = num(page.data.total) ?? collected
      if (records.length === 0 || collected >= total) break
      current += 1
    }
  }

  // 逐资产读详情；失败与版本/状态不符都要暴露，不能静默缺实体。
  const entitiesById = new Map<string, OntologyEntityVO>()
  const versionMismatch: string[] = []
  const detailUnavailable: string[] = []
  const assetIds = [...summaries.keys()]
  for (let start = 0; start < assetIds.length; start += DETAIL_CONCURRENCY) {
    const chunk = assetIds.slice(start, start + DETAIL_CONCURRENCY)
    const fetched: Array<{ assetId: string; result: OntologyResult<AssetDetailVO> }> = await Promise.all(
      chunk.map(async (assetId): Promise<{ assetId: string; result: OntologyResult<AssetDetailVO> }> => ({
        assetId,
        result: await getAsset(assetId, publishVersion),
      })),
    )
    for (const { assetId, result } of fetched) {
      if (result.status !== "ok" || !result.data) {
        detailUnavailable.push(assetId)
        continue
      }
      const detail = result.data
      if (
        (detail.publishVersion !== undefined && detail.publishVersion !== null && detail.publishVersion !== publishVersion)
        || detail.state !== "published"
      ) {
        versionMismatch.push(assetId)
      }
      entitiesById.set(assetId, entityOfDetail(detail))
      for (const field of asArray<AssetFieldVO>(detail.fields)) {
        const fieldId = str(field.assetId)
        if (fieldId && !entitiesById.has(fieldId)) entitiesById.set(fieldId, fieldEntityOf(field))
      }
    }
  }

  const entities = [...entitiesById.values()]
  const manifest = parseManifest(options.manifest ? asObject(options.manifest) : null)
  const issues = [
    ...integrityIssues({
      publishVersion,
      assetCount,
      contentHash,
      actualCount: entities.length,
      versionMismatch,
      detailUnavailable,
    }),
    ...gatingIssues(manifest, `publish-${publishVersion}`),
  ]
  const domains = buildDomains(projectKey, entities, issues)

  const integrity: "ok" | "unknown" = issues.some(
    (issue) => issue.severity === "blocking" && !issue.code.startsWith("E_GATE_") && issue.code !== "E_MANIFEST_MISMATCH",
  )
    ? "unknown"
    : "ok"
  // 门禁只看显式 manifest：缺失不阻断、不判 unknown。
  const gatingBlocking = Boolean(manifest) && issues.some(
    (issue) => issue.severity === "blocking" && (issue.code.startsWith("E_GATE_") || issue.code === "E_MANIFEST_MISMATCH"),
  )
  const gatingWarnings = Boolean(manifest) && issues.some((issue) => issue.severity === "warning")
  const gating: "ok" | "partial" | "unknown" = gatingBlocking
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
    publishVersion,
    contentHash,
    assetCount,
    resolvedBy,
    generationId: manifest?.generationId,
    releaseVersion: manifest?.releaseVersion,
    schemaRelease,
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
    ...(stateResult ? {
      meta: stateResult.meta,
      warning: stateResult.warning,
      raw: stateResult.raw,
    } : {}),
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
    publishVersion: dataset.publishVersion,
    contentHash: dataset.contentHash,
    assetCount: dataset.assetCount,
    actualEntities: dataset.entities.length,
    resolvedBy: dataset.resolvedBy,
    generationId: dataset.generationId ?? null,
    releaseVersion: dataset.releaseVersion ?? null,
    schemaRelease: dataset.schemaRelease ?? null,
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
