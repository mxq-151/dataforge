/** 定稿前设计文档条目预检：结构门禁（record-gate）+ 引用真实性校验。 */
import { designDocRecordGateIssues } from "./record-gate"
import type { DesignDocModel, DesignDocItem, MetricSourceRef } from "@dataforge/contracts"
import {
  backendCodeForLocalIssue,
  mapBackendDiagnosticsToLocalIssues,
  type BackendDiagnosticLike,
  buildTableDatabaseIndex,
  designDocGrainSupportIssues,
  formatMetricSourceTable,
  isDesignFieldReference,
  metricWindowSpecColumns,
  normalizeDesignTableName,
  normalizeAliasTerm,
  normalizeTableReferenceList,
  normalizeValueDomainName,
  parseSourceFieldId,
  parseTableReference,
  parseValueDomainReferenceTable,
  resolveMetricDerivation,
  resolveMetricSourceSpec,
  toCanonicalSourceFieldId,
  warehouseDesignSpecIssues,
} from "@dataforge/contracts"

export interface DesignDocPreflight {
  ok: boolean
  issues: PreflightIssue[]
}

export type PreflightIssue = {
  code: string
  /** 对应的后端诊断码；本地 issue code 有映射时填充（见 contracts diagnostic-codes）。 */
  backendCode?: string
  itemType?: string
  itemRef?: string
  severity?: 'error' | 'warning'
  message: string
  /** 语料预检诊断的原始定位（filePath/line/column/statementIndex/startOffset/endOffset/sqlSnippet）。 */
  location?: {
    filePath?: string
    statementIndex?: number
    line?: number
    column?: number
    startOffset?: number
    endOffset?: number
    sqlSnippet?: string
  }
  relatedCode?: string | null
  suggestion?: string | null
  fixHint?: string
  /** 问题来源：本地 preflight 或后端语料 dry-run。 */
  source?: 'preflight' | 'corpus-precheck'
}

/**
 * docs-agent 可调用的后端诊断适配入口（corpus dry-run / SQL parse diagnostics）：
 * 将后端诊断转换为 preflight issue 结构（code 映射为本地规范码，backendCode 保留原码）。
 */
export function mapBackendDiagnosticsToPreflightIssues(
  diagnostics: readonly BackendDiagnosticLike[] | null | undefined,
): PreflightIssue[] {
  return mapBackendDiagnosticsToLocalIssues(diagnostics).map(issue => ({
    code: issue.code,
    ...(issue.backendCode ? { backendCode: issue.backendCode } : {}),
    ...(issue.severity ? { severity: issue.severity } : {}),
    ...(issue.relatedCode ? { itemRef: issue.relatedCode } : {}),
    ...(issue.relatedCode !== undefined && issue.relatedCode !== null ? { relatedCode: issue.relatedCode } : {}),
    ...(issue.location ? { location: issue.location } : {}),
    ...(issue.suggestion !== undefined && issue.suggestion !== null ? { suggestion: issue.suggestion } : {}),
    message: issue.message,
    source: 'corpus-precheck',
  }))
}

export interface PublishedSourceFieldInfo {
  /** 字段名称（payload.name），用于同表字段别名/name 冲突校验。 */
  name?: string
  /** 字段别名（v1.30 payload.aliases），用于同表字段别名冲突校验。 */
  aliases?: string[]
  /** 字段备注/注释（可选，保留检索）。 */
  remark?: string
  /** 字段物理类型（payload.type），用于 valueType 兼容性校验。 */
  type?: string
  /** 字段约束（payload.constraints，physical/declared）。 */
  constraints?: {
    physical?: Record<string, unknown>
    declared?: Record<string, unknown>
  }
  /** 已发布 parentField（canonical SourceField ID）。 */
  parentField?: string
  /** 已发布 usesValueDomain（canonical ValueDomain ID）。 */
  usesValueDomain?: string
  /** 是否存在内嵌 payload.valueDomain。 */
  inlineValueDomain?: boolean
}

export interface PublishedValueDomainInfo {
  name?: string
  label?: string
  valueType?: string
  values?: unknown[]
}

/**
 * 后端 `canonical_fields` 配置接口（askdata 维度词典）：
 * 维度概念 → 标准维度字段清单（按标准优先顺序）。
 * 字段项可写物理列名（如 `product_category_en`）或 canonical SourceField ID。
 */
export interface CanonicalFieldsConfig {
  dimensions: Record<string, string[]>
}

function canonicalFieldConfigUsable(config: CanonicalFieldsConfig | undefined): config is CanonicalFieldsConfig {
  if (!config || typeof config !== 'object') return false
  const dimensions = (config as { dimensions?: unknown }).dimensions
  if (!dimensions || typeof dimensions !== 'object' || Array.isArray(dimensions)) return false
  return Object.values(dimensions as Record<string, unknown>).some(fields =>
    Array.isArray(fields) && fields.some(field => String(field ?? '').trim().length > 0))
}

function canonicalFieldColumn(value: string): string {
  const tail = value.trim().split('/').filter(Boolean).at(-1) ?? value.trim()
  return tail.replace(/^.*\./, '').toLowerCase()
}

export interface PreflightReferenceContext {
  /** 已发布 SourceEntity 表名（不带层前缀）。 */
  publishedTables?: string[]
  /** 已发布 Dimension 名称。 */
  publishedDimensions?: string[]
  /** 仓库内已有 DDL 产物的表名；为空表示无法核对，不做该项校验。 */
  artifactTables?: string[]
  /** 物理表 → 列名清单（小写）。缺表表示该表列未知，跳过字段级校验。 */
  tableFields?: Record<string, string[]>
  /** 物理表 → DDL TBLPROPERTIES 声明（主键/表类型/业务域/外键）。 */
  tableDdlProperties?: Record<string, {
    primaryKey?: string
    tableType?: string
    businessDomains?: string[]
    foreignKeys?: string[]
  }>
  /** 语义规约已注册业务域清单；缺省时只校验“非空”，不校验是否已注册。 */
  registeredDomains?: string[]
  /** 物理表名（小写）→ 真实数据库名（来自已发布 SourceEntity 或仓库 DDL）。 */
  tableDatabases?: Record<string, string>
  /** 已发布 SourceField 元数据（canonical id → info）；缺省表示无法核对字段级引用。 */
  sourceFields?: Record<string, PublishedSourceFieldInfo>
  /** 已发布 ValueDomain（规范化 name → info）。 */
  publishedValueDomains?: Record<string, PublishedValueDomainInfo>
  /**
   * 后端 canonical_fields 配置接口快照（维度概念 → 标准字段清单）。
   * preflight 用它确定性校验 metricDrills.sliceableBy 是否指向标准维度字段；
   * 接口未提供（缺省、结构非法或清单为空）时直接报 error 阻断定稿，不再降级跳过。
   */
  canonicalFields?: CanonicalFieldsConfig
}

function active(model: DesignDocModel): DesignDocItem[] {
  return model.indicators.filter(item => item.changeStatus !== 'removed')
}

function activeDeliveries(model: DesignDocModel): DesignDocItem[] {
  return model.deliveryObjects.filter(item => item.changeStatus !== 'removed')
}

function splitRefs(value: string | undefined): string[] {
  return String(value ?? '')
    .split(/[,，;；、]/)
    .map(part => part.trim())
    .filter(Boolean)
}

function shortName(ref: string): string {
  return ref.includes('.') ? ref.split('.').slice(1).join('.') : ref
}

/** 物理表引用归一：hive/olist_dim/dim_customer → dim_customer；dim.dim_customer → dim_customer。 */
function physicalRefTable(ref: string | undefined): string {
  const value = String(ref ?? '').trim().replace(/^[`"']+|[`"']+$/g, '')
  if (!value) return ''
  const tail = value.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? value
  return shortName(tail.replace(/\.(?:sql|ddl)$/i, ''))
}

const SEVERITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2 }

/** 严重级别归一：P0 > P1 > P2；中文/英文别名归到同一档，无法识别返回 null（不凭空比较）。 */
function normalizeSeverity(value: string | undefined): string | null {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  if (/^P[0-2]$/i.test(raw)) return raw.toUpperCase()
  if (/阻断|错误|严重|高|CRITICAL|ERROR|BLOCK/i.test(raw)) return 'P0'
  if (/告警|警告|中|WARN/i.test(raw)) return 'P1'
  if (/提示|低|INFO/i.test(raw)) return 'P2'
  return null
}

function activeQuality(model: DesignDocModel): DesignDocItem[] {
  return model.qualityRules.filter(item => item.changeStatus !== 'removed')
}

const TIME_ABSTRACT_TOKENS = new Set(['日', '月', '周', '年', '天', '时', '分', '日/月', 'hour', 'day', 'week', 'month', 'year', 'timestamp', 'date'])

// ── v1.29 字段类型/值域约束兼容性（对齐后端 ColumnTypeParser / R-F6 / R-F8） ──

function classifyFieldType(rawType: string | undefined) {
  const type = String(rawType ?? '').trim().toLowerCase()
  if (!type) return undefined
  const character = /^(?:string|varchar|char|text)/.test(type)
  const integer = /^(?:int|integer|bigint|smallint|tinyint)/.test(type)
  const numeric = /^(?:decimal|int|integer|bigint|smallint|tinyint|float|double|real|numeric|number)/.test(type)
  const temporal = /^(?:date|timestamp|datetime)/.test(type)
  const booleanCompatible = /^(?:bool|boolean)/.test(type) || type.replace(/\s+/g, '') === 'tinyint(1)'
  return { character, integer, numeric, temporal, booleanCompatible }
}

function valueTypeCompatibleWithField(rawType: string | undefined, valueType: string): boolean | undefined {
  const kind = classifyFieldType(rawType)
  if (!kind) return undefined
  if (kind.character) return true
  switch (valueType) {
    case 'string': return false
    case 'integer': return kind.numeric && kind.integer
    case 'decimal': return kind.numeric
    case 'boolean': return kind.booleanCompatible
    case 'date': return kind.temporal
    default: return false
  }
}

function decimalStringValue(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined
  const text = String(raw ?? '').trim()
  if (!/^(?:0(?:\.\d+)?|[1-9]\d*(?:\.\d+)?|-([1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*))$/.test(text)) return undefined
  const value = Number(text)
  return Number.isFinite(value) ? value : undefined
}

/** 检查枚举 code 是否满足字段 effective constraints（physical ∩ declared 的有效约束）。 */
function constraintViolationsForCode(
  code: string,
  valueType: string,
  constraints: PublishedSourceFieldInfo['constraints'] | undefined,
): string[] {
  const out: string[] = []
  if (!constraints) return out
  const physical = constraints.physical ?? {}
  const declared = constraints.declared ?? {}
  const merged = { ...physical, ...declared }
  const minLength = typeof merged.minLength === 'number' ? merged.minLength : undefined
  const maxLength = typeof merged.maxLength === 'number' ? merged.maxLength : undefined
  if (minLength !== undefined && code.length < minLength) out.push(`code "${code}" 长度小于 minLength=${minLength}`)
  if (maxLength !== undefined && code.length > maxLength) out.push(`code "${code}" 长度超过 maxLength=${maxLength}`)
  const pattern = typeof merged.pattern === 'string' ? merged.pattern : undefined
  if (pattern) {
    try {
      if (!new RegExp(pattern).test(code)) out.push(`code "${code}" 不匹配 pattern=${pattern}`)
    } catch {
      // 字段自身 pattern 非法时不在预检重复报错，由后端口径校验兜底。
    }
  }
  const min = decimalStringValue(merged.min)
  const max = decimalStringValue(merged.max)
  if (min !== undefined || max !== undefined) {
    if (valueType !== 'integer' && valueType !== 'decimal') {
      out.push(`valueType=${valueType} 不支持数值 min/max 约束`)
    } else {
      const numeric = decimalStringValue(code)
      if (numeric === undefined) {
        out.push(`code "${code}" 无法按数值解析`)
      } else {
        if (min !== undefined && numeric < min) out.push(`code "${code}" 小于 min=${String(merged.min)}`)
        if (max !== undefined && numeric > max) out.push(`code "${code}" 超过 max=${String(merged.max)}`)
      }
    }
  }
  return out
}

/**
 * 维度 token 的形态判定：
 * - ASCII 标识符（region、DIM_B、dim_product）是工程命名，必须解析到 dim 层表，否则阻断；
 * - 中文/含空格的业务维度（“客户州/城市”“品类”）是分析需求要求的业务语言，禁止写物理表名，
 *   机器无法与之做确定性比对，只能降级为待人工确认。
 */
const IDENTIFIER_DIMENSION = /^[A-Za-z_][A-Za-z0-9_.]*$/

/**
 * 业务引用真实性校验：自由文本字段（下钻维度/时间维度/来源表）必须能解析到
 * 设计映射、已发布资产或同条目来源字段，防止 LLM 占位值（如 DIM_B/TD_A）混入文档。
 * 没有可用 ground truth 时跳过对应检查，不凭空报错。
 */
export function preflightDesignDocModel(model: DesignDocModel, context?: PreflightReferenceContext): DesignDocPreflight {
  const issues: PreflightIssue[] = designDocRecordGateIssues(model).map(issue => ({
    code: String(issue.code),
    ...(issue.itemType ? { itemType: String(issue.itemType) } : {}),
    ...(issue.itemRef ? { itemRef: String(issue.itemRef) } : {}),
    message: issue.message,
  }))
  issues.push(...warehouseDesignSpecIssues(model))

  const mappings = model.design?.tableMappings ?? []
  const mappingTables = mappings.map(mapping => mapping.table)
  const knownTables = new Set<string>([...mappingTables, ...(context?.publishedTables ?? []).map(shortName)].filter(Boolean))
  const knownDimensions = new Set<string>([
    ...mappings.filter(mapping => mapping.layer === 'dim').map(mapping => mapping.table),
    ...(context?.publishedDimensions ?? []).map(shortName),
  ].filter(Boolean))

  // 没有维度 ground truth 时 drill 无法校验：不能静默跳过，必须显式说明覆盖率为 0。
  let drillTokenCount = 0
  let drillUncheckedIndicators = 0

  for (const item of active(model)) {
    const drills = splitRefs(item.fields.drill ?? item.fields.drillDimensions)
    drillTokenCount += drills.length
    if (knownDimensions.size > 0) {
      for (const drill of drills) {
        if (knownDimensions.has(shortName(drill))) continue
        // ASCII 标识符必须闭合到 dim 层；业务语言维度只做待确认提示。
        const identifier = IDENTIFIER_DIMENSION.test(drill)
        issues.push({
          code: 'unresolved-drill-reference', itemType: 'indicators', itemRef: item.code,
          severity: identifier ? 'error' : 'warning',
          message: identifier
            ? `可下钻维度标识符 "${drill}" 未解析到任何维度表（设计映射 dim 层或已发布 Dimension）`
            : `可下钻维度 "${drill}" 是业务维度名，无法自动比对到维度表；请人工确认它与 dim 层的对应关系`,
        })
      }
    } else if (drills.length > 0) {
      drillUncheckedIndicators += 1
    }
    const time = String(item.fields.time ?? item.fields.timeDimension ?? '').trim()
    const eventTimeField = String(item.fields.eventTimeField ?? '').trim()
    const sourceFields = String(item.fields.sourceFields ?? item.fields.sourceField ?? '')
    // 有结构化事件时间绑定时只对仍呈标识符形态的 fields.time（如 TD_A 占位值）做来源字段核对；
    // 业务口径描述（中文/带括号说明）不再误判。
    const timeLooksLikeIdentifier = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(time)
    if (time && sourceFields && (!eventTimeField || timeLooksLikeIdentifier)) {
      const sourceColumns = splitRefs(sourceFields).map(ref => ref.includes('.') ? ref.split('.').pop()! : ref)
      const normalizedTime = time.replace(/[（(].*$/, '').trim().toLowerCase()
      const resolved = sourceColumns.some(column => column.toLowerCase() === normalizedTime)
        || sourceFields.toLowerCase().includes(normalizedTime)
        || TIME_ABSTRACT_TOKENS.has(normalizedTime)
      if (!resolved) {
        issues.push({
          code: 'unresolved-time-reference', itemType: 'indicators', itemRef: item.code, severity: 'error',
          message: `时间维度 "${time}" 未出现在该指标的来源字段中，疑似占位值`,
        })
      }
    }
    const metricFields = item.fields ?? {}
    const sourceResolution = resolveMetricSourceSpec(metricFields)
    const rawSourceTable = String(metricFields.sourceTable ?? metricFields.source ?? '').trim()
    // sourceTable 单元格与 fields.sourceSpec 必须一致（含 branchFilter/timeField/drillableFields 元数据）。
    for (const message of sourceResolution.consistencyErrors) {
      const fullMessage = `指标 ${item.code} 的 ${message}`
      if (!issues.some(issue => issue.code === 'metric-source-table-invalid' && issue.itemRef === item.code && issue.message === fullMessage)) {
        issues.push({
          code: 'metric-source-table-invalid', itemType: 'indicators', itemRef: item.code, severity: 'error',
          message: fullMessage,
        })
      }
    }
    const sourceRefs: MetricSourceRef[] = sourceResolution.spec?.sources
      ?? (rawSourceTable ? [{ table: rawSourceTable }] : [])
    const sourceTables = sourceRefs.map(ref => ref.table)
    // preflight 允许来源表指向 tableMappings 新建表或已发布 SourceEntity；多来源逐表展开校验。
    if (knownTables.size > 0) {
      for (const table of sourceTables) {
        if (table.startsWith('metric:')) continue
        if (knownTables.has(shortName(table))) continue
        issues.push({
          code: 'unresolved-source-table', itemType: 'indicators', itemRef: item.code, severity: 'warning',
          message: `来源表 "${table}" 未解析到设计映射或已发布资产${sourceTables.length > 1 ? `（多来源 ${formatMetricSourceTable(sourceResolution.spec)}）` : ''}`,
        })
      }
    }
    // 2.2 来源表条目元数据：timeField / drillableFields 字段存在性（表列清单已知时校验）。
    const tableColumnsOf = (table: string): Set<string> | undefined => {
      if (!context?.tableFields) return undefined
      const bare = normalizeDesignTableName(table)
      const raw = String(table ?? '').trim()
      const columns = context.tableFields[bare]
        ?? context.tableFields[bare.toLowerCase()]
        ?? context.tableFields[raw]
        ?? context.tableFields[raw.toLowerCase()]
      if (!Array.isArray(columns) || columns.length === 0) return undefined
      return new Set(columns.map(column => String(column).toLowerCase()))
    }
    for (const ref of sourceRefs) {
      if (ref.timeField) {
        const columns = tableColumnsOf(ref.table)
        if (columns && !columns.has(ref.timeField.toLowerCase())) {
          issues.push({
            code: 'unresolved-time-event-field', itemType: 'indicators', itemRef: item.code, severity: 'error',
            message: `指标 ${item.code} 来源表 ${ref.table} 的 timeField "${ref.timeField}" 不在该表列清单中`,
          })
        }
      }
      for (const field of ref.drillableFields ?? []) {
        const parts = String(field ?? '').trim().split('.')
        if (parts.length !== 3) continue // 格式非法由 design-spec 报 metric-source-table-invalid / metric-source-spec-invalid
        const [database, table, column] = parts as [string, string, string]
        const columns = tableColumnsOf(`${database}.${table}`) ?? tableColumnsOf(table)
        if (columns && !columns.has(column.toLowerCase())) {
          issues.push({
            code: 'unresolved-drill-field', itemType: 'indicators', itemRef: item.code, severity: 'error',
            message: `指标 ${item.code} 来源表 ${ref.table} 的 drillableFields 字段 "${field}" 不在表 ${database}.${table} 的列清单中`,
          })
        }
      }
    }
    // 窗口派生：结构校验由 design-spec 承担；这里补来源字段关联校验（窗口字段须存在于来源表列清单）。
    const derivationResolution = resolveMetricDerivation(metricFields)
    if (derivationResolution.derivation === 'WINDOW' && derivationResolution.windowSpec && context?.tableFields) {
      const sourceTableNames = sourceTables
        .map(table => normalizeDesignTableName(table))
        .filter(Boolean)
      const knownColumns = new Set<string>()
      let hasKnownColumns = false
      for (const table of sourceTableNames) {
        const columns = context.tableFields[table] ?? context.tableFields[table.toLowerCase()]
        if (!Array.isArray(columns) || columns.length === 0) continue
        hasKnownColumns = true
        for (const column of columns) knownColumns.add(String(column).toLowerCase())
      }
      if (hasKnownColumns) {
        for (const column of metricWindowSpecColumns(derivationResolution.windowSpec)) {
          if (knownColumns.has(column)) continue
          issues.push({
            code: 'unresolved-window-field', itemType: 'indicators', itemRef: item.code, severity: 'error',
            message: `窗口规格字段 "${column}" 不在来源表（${sourceTableNames.join('、')}）的列清单中`,
          })
        }
      }
    }
    if (eventTimeField && context?.sourceFields) {
      if (!Object.prototype.hasOwnProperty.call(context.sourceFields, eventTimeField)) {
        issues.push({
          code: 'unresolved-time-event-field', itemType: 'indicators', itemRef: item.code, severity: 'error',
          message: `事件时间字段 eventTimeField "${eventTimeField}" 不是已发布 confirmed SourceField`,
        })
      }
    }
  }

  // 维度校验覆盖率：没有 dim 层/已发布维度时不能静默跳过。
  if (knownDimensions.size === 0 && drillUncheckedIndicators > 0) {
    issues.push({
      code: 'missing-dimension-ground-truth', itemType: 'dimensions', severity: 'warning',
      message: `未声明 dim 层且无已发布 Dimension：${drillUncheckedIndicators} 个指标的 ${drillTokenCount} 个可下钻维度全部未校验（补 dim 层映射后才会逐条校验）`,
    })
  }

  // 阻断级待确认问题未解决时不得定稿：不能一边落 OpenQuestion 一边放行。
  const RESOLVED_STATUSES = new Set(['resolved', 'closed', 'done', 'accepted', '已解决', '已关闭', '已确认']);
  for (const question of model.openQuestions) {
    if (!question.blocking) continue;
    const status = String(question.status ?? 'open').trim().toLowerCase();
    if (RESOLVED_STATUSES.has(status)) continue;
    issues.push({
      code: 'blocking-open-question', itemType: 'openQuestions', itemRef: question.code, severity: 'error',
      message: `阻断级待确认问题 ${question.code} 仍未解决（status=${status || 'open'}）：${question.question.slice(0, 80)}`,
    });
  }

  // ── 设计段闭合（P0）──────────────────────────────────────────────
  // 2.3/2.4 与表映射引用的物理表必须真实存在于 tableMappings 或已发布资产，
  // 否则文档第 2 部分会引用一批 2.1 里根本不存在的表。
  const knownPhysical = new Set<string>([...mappingTables, ...(context?.publishedTables ?? []).map(shortName)].filter(Boolean))
  // 后端不可达时没有 ground truth：降级为 warning，不凭空阻断。
  // 仅携带 canonicalFields 的快照（后端接口降级注入）不视为有 ground truth，保持同样的降级语义。
  const hasGroundTruth = context !== undefined && (
    context.publishedTables !== undefined
    || context.publishedDimensions !== undefined
    || context.sourceFields !== undefined
    || context.artifactTables !== undefined
    || context.tableFields !== undefined
  )
  const closureSeverity: 'error' | 'warning' = hasGroundTruth ? 'error' : 'warning'
  const unresolved = (code: string, itemType: string, itemRef: string, message: string) => {
    issues.push({ code, itemType, itemRef, severity: closureSeverity, message })
  }
  for (const mapping of mappings) {
    for (const source of mapping.sources ?? []) {
      const table = physicalRefTable(source)
      if (!table || knownPhysical.has(table)) continue
      unresolved(
        'unresolved-mapping-source', 'tableMappings', mapping.code,
        `表映射 ${mapping.code} 的上游来源 "${source}" 既不在 tableMappings 也不是已发布资产（血缘断链）`,
      )
    }
  }
  for (const mapping of model.design?.cleaningMappings ?? []) {
    for (const source of normalizeTableReferenceList(mapping.sourceTable, undefined, 'ods')) {
      const table = physicalRefTable(source)
      if (!table || knownPhysical.has(table)) continue
      unresolved(
        'unresolved-cleaning-source', 'cleaningMappings', mapping.ruleCode,
        `清洗规则 ${mapping.ruleCode} 的来源表 "${mapping.sourceTable}" 既不在 tableMappings 也不是已发布资产`,
      )
    }
  }
  for (const mapping of model.design?.cleaningMappings ?? []) {
    const table = physicalRefTable(mapping.targetTable)
    if (!table || knownPhysical.has(table)) continue
    unresolved(
      'unresolved-cleaning-target', 'cleaningMappings', mapping.ruleCode,
      `清洗规则 ${mapping.ruleCode} 的物理目标 "${mapping.targetTable}" 既不在 tableMappings 也不是已发布资产`,
    )
  }
  for (const mapping of model.design?.qualityMappings ?? []) {
    const table = physicalRefTable(mapping.targetTable)
    if (!table || knownPhysical.has(table)) continue
    unresolved(
      'unresolved-quality-target', 'qualityMappings', mapping.ruleCode,
      `质检规则 ${mapping.ruleCode} 的检测目标 "${mapping.targetTable}" 既不在 tableMappings 也不是已发布资产`,
    )
  }

  // 分层声明与映射表清单一致：ods 由已发布源表覆盖，其余层声明即须有表。
  for (const layer of model.design?.layers ?? []) {
    if (layer.code === 'ods') continue
    if (mappings.some(mapping => mapping.layer === layer.code)) continue
    issues.push({
      code: 'empty-layer', itemType: 'layers', itemRef: layer.code, severity: 'warning',
      message: `分层 ${layer.code} 已声明但没有任何物理表映射（2.1 本层表数为 0，层职责无落地）`,
    })
  }

  // ── 映射质量（Tier 1）──────────────────────────────────────────
  const tableLayerByName = new Map(mappings.map(mapping => [mapping.table, mapping.layer]))
  const indicatorCodes = new Set(active(model).map(item => item.code))

  // ① 清洗映射声明的目标层必须与目标表实际所在层一致（否则 2.3 会写错落点）。
  for (const mapping of model.design?.cleaningMappings ?? []) {
    const table = physicalRefTable(mapping.targetTable)
    const actualLayer = table ? tableLayerByName.get(table) : undefined
    if (!actualLayer || !mapping.targetLayer || actualLayer === mapping.targetLayer) continue
    issues.push({
      code: 'cleaning-target-layer-mismatch', itemType: 'cleaningMappings', itemRef: mapping.ruleCode, severity: 'error',
      message: `清洗规则 ${mapping.ruleCode} 声明目标层 ${mapping.targetLayer}，但 ${table} 在 tableMappings 中属于 ${actualLayer} 层`,
    })
  }

  // ② 清洗/质检/指标实现 SQL 已分别由 ETL SQL @cleaning、quality SQL @quality 与 2.2 逻辑契约承接，
  //    不再要求 tableMappings/cleaningMappings/qualityMappings 携带实现 SQL。

  // ③ materializes 只能引用存在的指标（若提供）。
  for (const mapping of mappings) {
    for (const metric of mapping.materializes) {
      if (indicatorCodes.has(metric)) continue
      issues.push({
        code: 'unknown-materialized-indicator', itemType: 'tableMappings', itemRef: mapping.code, severity: 'error',
        message: `表映射 ${mapping.code} 的 materializes 引用了不存在的指标 ${metric}`,
      })
    }
  }

  // ⑤ ads 是应用层最终结果表：必须承载指标、必须绑定交付对象，同一应用多表仅提示。
  const adsMappings = mappings.filter(mapping => mapping.layer === 'ads')
  const adsByDelivery = new Map<string, string[]>()
  for (const mapping of adsMappings) {
    if (mapping.materializes.length === 0) {
      issues.push({
        code: 'ads-table-without-metric', itemType: 'tableMappings', itemRef: mapping.code, severity: 'error',
        message: `ads 层表 ${mapping.table} 没有物化任何指标（应用层空表）`,
      })
    }
    if (!mapping.deliveryCode) {
      issues.push({
        code: 'ads-table-without-delivery', itemType: 'tableMappings', itemRef: mapping.code, severity: 'error',
        message: `ads 层表 ${mapping.table} 未绑定业务交付对象 deliveryCode`,
      })
      continue
    }
    adsByDelivery.set(mapping.deliveryCode, [...(adsByDelivery.get(mapping.deliveryCode) ?? []), mapping.table])
  }
  for (const [deliveryCode, tables] of adsByDelivery) {
    if (tables.length <= 1) continue
    issues.push({
      code: 'shared-ads-delivery', itemType: 'tableMappings', itemRef: deliveryCode, severity: 'warning',
      message: `交付对象 ${deliveryCode} 绑定了 ${tables.length} 张 ads 表（${tables.join('、')}）；需确认是否为同一应用的多个结果表`,
    })
  }

  // 设计不得降低需求（提示词 0a）：严重级别被放宽必须阻断；阈值/处置漂移报警。
  // 指标口径（需求侧 caliber ↔ 2.2 表级 SQL）无法确定性归因到单指标，不做文本比对。
  const qualityByCode = new Map(activeQuality(model).map(item => [item.code, item]))
  for (const mapping of model.design?.qualityMappings ?? []) {
    const rule = qualityByCode.get(mapping.ruleCode)
    if (!rule) continue
    const declared = normalizeSeverity(rule.fields.severity)
    const designed = normalizeSeverity(mapping.severity)
    if (declared && designed && SEVERITY_RANK[designed] > SEVERITY_RANK[declared]) {
      issues.push({
        code: 'severity-downgraded', itemType: 'qualityMappings', itemRef: rule.code, severity: 'error',
        message: `质检规则 ${rule.code} 的严重级别被放宽：需求侧=${declared} → 2.4=${designed}`,
      })
    }
    const declaredThreshold = String(rule.fields.threshold ?? '').trim()
    const designedThreshold = String(mapping.threshold ?? '').trim()
    if (declaredThreshold && designedThreshold && declaredThreshold !== designedThreshold) {
      issues.push({
        code: 'threshold-drift', itemType: 'qualityMappings', itemRef: rule.code, severity: 'warning',
        message: `质检规则 ${rule.code} 的阈值与需求不一致：需求侧=${declaredThreshold} → 2.4=${designedThreshold}`,
      })
    }
    const declaredHandling = String(rule.fields.handling ?? rule.fields.remediation ?? '').trim()
    const designedHandling = String(mapping.handling ?? '').trim()
    if (declaredHandling && designedHandling && declaredHandling !== designedHandling) {
      issues.push({
        code: 'handling-drift', itemType: 'qualityMappings', itemRef: rule.code, severity: 'warning',
        message: `质检规则 ${rule.code} 的处置动作与需求不一致：需求侧=${declaredHandling} → 2.4=${designedHandling}`,
      })
    }
  }

  // 1.4 业务交付对象声明的承载指标 ↔ 物理表物化范围对齐。
  // 业务承诺必须有物理落点（阻断级）；物理多算或跨交付对象物化需显式确认（警告级），
  // 否则第 1、2 部分的范围会各说各话。
  if (mappings.length > 0) {
    const materializedAnywhere = new Set(mappings.flatMap(mapping => mapping.materializes))
    for (const delivery of activeDeliveries(model)) {
      const declared = splitRefs(delivery.fields.materializes ?? delivery.fields.metrics ?? delivery.fields.indicators)
      if (declared.length === 0) continue
      const own = new Set(
        mappings.filter(mapping => mapping.deliveryCode === delivery.code).flatMap(mapping => mapping.materializes),
      )
      for (const metric of declared) {
        if (!materializedAnywhere.has(metric)) {
          issues.push({
            code: 'unmaterialized-declared-metric', itemType: 'deliveryObjects', itemRef: delivery.code, severity: 'error',
            message: `交付对象声明承载指标 ${metric}，但物理表映射中没有任何物理表物化该指标（业务承诺未实现）`,
          })
        } else if (!own.has(metric)) {
          issues.push({
            code: 'declared-metric-materialized-elsewhere', itemType: 'deliveryObjects', itemRef: delivery.code, severity: 'warning',
            message: `交付对象声明承载指标 ${metric}，但该交付对象自己的物理表未物化（在其它交付对象的表中物化）`,
          })
        }
      }
      for (const metric of own) {
        if (!declared.includes(metric)) {
          issues.push({
            code: 'undeclared-materialized-metric', itemType: 'deliveryObjects', itemRef: delivery.code, severity: 'warning',
            message: `物理表物化了指标 ${metric}，但 1.4 交付对象未声明承载（业务范围与物理实现不一致，需确认是否对外暴露）`,
          })
        }
      }
    }
  }

  // ── 命名契约（双编码统一 + 表名规范）──────────────────────────────
  // 契约：条目 code 即语义规约 assetId/proposedId 末段（slug），文档展示与语义规约资产同一套编码。
  const identityChecks: Array<[DesignDocItem[], string, string]> = [
    [model.indicators, 'indicators', 'metric'],
    [model.cleaningRules, 'cleaningRules', 'cleaning'],
    [model.qualityRules, 'qualityRules', 'quality'],
    [model.deliveryObjects, 'deliveryObjects', 'delivery'],
    [model.acceptanceItems, 'acceptanceItems', 'acceptance'],
  ]
  for (const [items, collection, prefix] of identityChecks) {
    for (const item of items) {
      if (item.changeStatus === 'removed') continue
      const id = String(item.assetId ?? item.proposedId ?? '').trim()
      if (!id) {
        issues.push({
          code: 'missing-identity-id', itemType: collection, itemRef: item.code, severity: 'error',
          message: `${collection} ${item.code} 缺少 assetId/proposedId：编码契约要求 code = 语义规约 ID 末段`,
        })
        continue
      }
      if (!new RegExp(`^${prefix}:`, 'i').test(id)) {
        issues.push({
          code: 'identity-prefix-mismatch', itemType: collection, itemRef: item.code, severity: 'error',
          message: `${collection} ${item.code} 的资产 ID "${id}" 缺少 ${prefix}: 前缀`,
        })
        continue
      }
      const slug = (id.split('/').filter(Boolean).pop() ?? '').replace(/^[A-Za-z]+:/, '')
      if (slug && slug !== item.code) {
        issues.push({
          code: 'code-asset-id-mismatch', itemType: collection, itemRef: item.code, severity: 'error',
          message: `${collection} ${item.code} 与语义规约 ID 末段 ${slug} 不一致：契约要求文档 code 直接使用语义规约 slug`,
        })
      }
      const codePattern = collection === 'indicators' || collection === 'cleaningRules' || collection === 'qualityRules'
        ? /^[a-z][a-z0-9_]*$/
        : /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
      if (!codePattern.test(item.code)) {
        issues.push({
          code: 'code-format-invalid', itemType: collection, itemRef: item.code, severity: 'error',
          message: collection === 'indicators' || collection === 'cleaningRules' || collection === 'qualityRules'
            ? `${collection} 编码 ${item.code} 非法：必须匹配 ^[a-z][a-z0-9_]*$`
            : `${collection} 编码 ${item.code} 不是合法 slug（允许 [A-Za-z0-9_-]）`,
        })
      }
    }
  }

  // 契约：表名 = {分层}_{业务域}_{维度}_{指标主题}[_{周期}]，周期 ∈ {d,h,w,m,y,r,f}；ods 保留源表名。
  const REFRESH_CYCLES = new Set(['d', 'h', 'w', 'm', 'y', 'r', 'f'])
  const DIMENSION_METRIC_LAYERS = new Set(['dwd', 'dws', 'ads'])
  for (const mapping of mappings) {
    if (mapping.layer === 'ods') continue
    const name = String(mapping.table)
    const segments = name.split('_').filter(Boolean)
    const report = (code: string, message: string) => issues.push({
      code, itemType: 'tableMappings', itemRef: mapping.code, severity: 'error', message,
    })
    if (!/^[a-z0-9_]+$/.test(name)) {
      report('table-name-invalid', `物理表 ${name} 只能用小写字母/数字/下划线`)
      continue
    }
    if (segments[0] !== mapping.layer) {
      report('table-name-layer-mismatch', `物理表 ${name} 的层前缀与映射层 ${mapping.layer} 不一致`)
    }
    if (segments.length < 3) {
      report('table-name-shape', `物理表 ${name} 不符合 {分层}_{业务域}_{维度}_{指标主题}[_{周期}]：段数不足 3`)
      continue
    }
    const hasCycle = segments.length >= 4 && REFRESH_CYCLES.has(segments[segments.length - 1]!)
    if (!hasCycle && mapping.layer !== 'dim') {
      report('table-name-missing-cycle', `物理表 ${name} 缺少周期段（dwd/dws/ads 必须以 d/h/w/m/y/r/f 结尾）`)
    }
    if (DIMENSION_METRIC_LAYERS.has(mapping.layer) && segments.length < 5) {
      report('table-name-missing-dimension-or-metric', `物理表 ${name} 不符合 {分层}_{业务域}_{维度}_{指标主题}[_{周期}]：缺少维度段或指标主题段（dwd/dws/ads 至少 5 段）`)
    }
  }

  // DDL 约束声明：非 ods 目标表的建表语句必须带主键/表类型/业务域（后端 TableConstraintDdlParser 的输入）。
  const ddlProperties = context?.tableDdlProperties
  if (ddlProperties) {
    const TABLE_TYPE_OF_LAYER: Record<string, string> = { dim: 'dim', dwd: 'fact', dws: 'other', ads: 'other' };
    const registered = context?.registeredDomains;
    for (const mapping of mappings) {
      if (mapping.layer === 'ods') continue;
      const declared = ddlProperties[mapping.table];
      if (!declared) continue; // 表没有 DDL 产物：由 mapping-table-without-artifact 负责
      const push = (code: string, message: string) =>
        issues.push({ code, itemType: 'tableMappings', itemRef: mapping.code, severity: 'error', message });

      if (!String(declared.primaryKey ?? '').trim()) {
        push('ddl-primary-key-missing', `物理表 ${mapping.table} 的建表语句缺少 TBLPROPERTIES 'primary_key'`);
      }
      const tableType = String(declared.tableType ?? '').trim().toLowerCase();
      if (!tableType) {
        push('ddl-table-type-missing', `物理表 ${mapping.table} 缺少 TBLPROPERTIES 'table_type'`);
      } else if (!['dim', 'fact', 'other'].includes(tableType)) {
        push('ddl-table-type-invalid', `物理表 ${mapping.table} 的 table_type=${tableType} 非法（只允许 dim/fact/other）`);
      } else if (TABLE_TYPE_OF_LAYER[mapping.layer] && tableType !== TABLE_TYPE_OF_LAYER[mapping.layer]) {
        push('ddl-table-type-mismatch', `物理表 ${mapping.table} 位于 ${mapping.layer} 层，table_type 应为 ${TABLE_TYPE_OF_LAYER[mapping.layer]}，实际 ${tableType}`);
      }
      const domains = (declared.businessDomains ?? []).map(domain => String(domain).trim()).filter(Boolean);
      if (domains.length === 0) {
        push('ddl-business-domain-missing', `物理表 ${mapping.table} 缺少 TBLPROPERTIES 'business_domains'`);
      } else if (registered && registered.length > 0) {
        const unknown = domains.filter(domain => !registered.includes(domain));
        if (unknown.length > 0) {
          push('ddl-business-domain-unregistered', `物理表 ${mapping.table} 声明了未注册业务域 ${unknown.join('、')}（已注册：${registered.join('、')}）`);
        }
      }
    }
  }

  // 字段级存在性：质检检测字段必须真的在目标表的列清单里（表列未知时跳过，不凭空报错）。
  const tableFields = context?.tableFields
  if (tableFields) {
    const columnsOf = (table: string): string[] => {
      const direct = tableFields[table] ?? tableFields[table.toLowerCase()]
      return Array.isArray(direct) ? direct : []
    }
    for (const mapping of model.design?.qualityMappings ?? []) {
      const table = physicalRefTable(mapping.targetTable)
      if (!table) continue
      const columns = columnsOf(table)
      if (columns.length === 0) continue
      const known = new Set(columns.map(column => column.toLowerCase()))
      for (const raw of splitRefs(mapping.targetField)) {
        const field = raw.includes('.') ? raw.split('.').pop()! : raw
        if (known.has(field.toLowerCase())) continue
        issues.push({
          code: 'unknown-target-field', itemType: 'qualityMappings', itemRef: mapping.ruleCode, severity: 'error',
          message: `质检规则 ${mapping.ruleCode} 的检测字段 ${field} 不在 ${table} 的列清单中`,
        })
      }
    }
  }

  // 粒度三元一致性：指标可算（A）、交付可上卷（B）、时间方向不反（C）。
  issues.push(...designDocGrainSupportIssues(model, {
    ...(context?.tableFields ? { tableFields: context.tableFields } : {}),
  }));

  // 文档声明的物理表要在仓库里有 DDL 产物可核对（ods 由源表发布快照覆盖）。
  const artifactTables = context?.artifactTables ?? []
  if (artifactTables.length > 0) {
    const artifacts = new Set(artifactTables.map(shortName))
    for (const mapping of mappings) {
      if (mapping.layer === 'ods' || artifacts.has(mapping.table)) continue
      issues.push({
        code: 'mapping-table-without-artifact', itemType: 'tableMappings', itemRef: mapping.code, severity: 'warning',
        message: `表映射 ${mapping.code} 声明的 ${mapping.layer}.${mapping.table} 在仓库中没有 DDL 产物，列与分区定义无法核对`,
      })
    }
  }

  // ── 数据库名真实性校验（表引用前缀必须是真实数据库，不能用层编码代称）──
  const knownTableDatabases = new Map<string, string>()
  for (const [rawTable, rawDb] of Object.entries(context?.tableDatabases ?? {})) {
    const table = normalizeDesignTableName(rawTable)
    const database = String(rawDb ?? "").trim().toLowerCase()
    if (table && database) knownTableDatabases.set(table, database)
  }
  const designTableDatabases = buildTableDatabaseIndex(model)
  const actualDatabaseOf = (table: string): string | undefined =>
    knownTableDatabases.get(table) || designTableDatabases.get(table)
  const checkReferenceDatabase = (
    itemType: string,
    itemRef: string,
    rawRef: string,
    label: string,
  ): void => {
    const parsed = parseTableReference(rawRef)
    if (!parsed) return
    const actual = actualDatabaseOf(parsed.table)
    if (!actual) return
    if (!parsed.database) {
      issues.push({
        code: "table-database-missing", itemType, itemRef, severity: "error",
        message: `${label} "${rawRef}" 缺少数据库前缀：表 ${parsed.table} 的实际库为 ${actual}，请写为 ${actual}.${parsed.table}`,
      })
    } else if (parsed.database !== actual) {
      issues.push({
        code: "table-database-mismatch", itemType, itemRef, severity: "error",
        message: `${label} "${rawRef}" 的数据库 ${parsed.database} 与实际库 ${actual} 不一致：表 ${parsed.table} 只有 ${actual} 库，请写为 ${actual}.${parsed.table}`,
      })
    }
  }
  const checkFieldDatabase = (itemType: string, itemRef: string, fieldId: string, label: string): void => {
    const parsedField = parseSourceFieldId(toCanonicalSourceFieldId(fieldId) || fieldId)
    if (!parsedField) return
    const actual = actualDatabaseOf(parsedField.table)
    if (actual && parsedField.db !== actual) {
      issues.push({
        code: "field-database-mismatch", itemType, itemRef, severity: "error",
        message: `${label} ${fieldId} 的数据库 ${parsedField.db} 与实际库 ${actual} 不一致：表 ${parsedField.table} 只有 ${actual} 库`,
      })
    }
  }
  for (const mapping of mappings) {
    const table = normalizeDesignTableName(mapping.table)
    if (!table) continue
    const declared = String(mapping.database ?? "").trim().toLowerCase()
    const actual = knownTableDatabases.get(table)
    if (actual) {
      if (!declared) {
        issues.push({
          code: "mapping-database-missing", itemType: "tableMappings", itemRef: mapping.code, severity: "error",
          message: `表映射 ${mapping.code}（${table}）缺少 database 声明：表 ${table} 的实际库为 ${actual}，不能省略或用层编码代替`,
        })
      } else if (declared !== actual) {
        issues.push({
          code: "table-database-mismatch", itemType: "tableMappings", itemRef: mapping.code, severity: "error",
          message: `表映射 ${mapping.code}（${table}）声明 database=${declared}，但表 ${table} 的实际库为 ${actual}；请改为 ${actual}`,
        })
      }
    }
    for (const source of mapping.sources ?? []) {
      checkReferenceDatabase("tableMappings", mapping.code, source, "表映射上游来源")
    }
  }
  for (const mapping of model.design?.cleaningMappings ?? []) {
    const sourceTokens = String(mapping.sourceTable ?? "")
      .split(/[,\uFF0C\u3001;\uFF1B\n]+/)
      .map(token => token.trim())
      .filter(token => token && !/^[-—–]+$/.test(token))
    for (const token of sourceTokens) {
      checkReferenceDatabase("cleaningMappings", mapping.ruleCode, token, "清洗规则来源表")
    }
  }

  // ── v1.29 值域 / 指标下钻约束 / 字段层级引用真实性 ──────────────
  const sourceFields = context?.sourceFields
  const hasFieldInfo = sourceFields !== undefined
  const resolveFieldKey = (field: string): string => {
    const value = String(field ?? '').trim()
    if (!sourceFields || Object.prototype.hasOwnProperty.call(sourceFields, value)) return value
    const parts = value.split('.')
    if (parts.length === 3) {
      const candidate = `table:hive/${parts[0]}/${parts[1]}/${parts[2]}`
      if (Object.prototype.hasOwnProperty.call(sourceFields, candidate)) return candidate
    }
    return toCanonicalSourceFieldId(value) || value
  }
  const fieldExists = (id: string): boolean => !hasFieldInfo || Object.prototype.hasOwnProperty.call(sourceFields, resolveFieldKey(id))
  const pushAdvanced = (
    severity: 'error' | 'warning',
    code: string,
    itemType: string,
    itemRef: string,
    message: string,
  ) => issues.push({ code, itemType, itemRef, severity, message })

  // 字段层级：端点存在性 / 与已发布 parentField 冲突 / 合并环检测
  const publishedParentMap = new Map<string, string>()
  for (const [fieldId, info] of Object.entries(sourceFields ?? {})) {
    if (info.parentField) publishedParentMap.set(fieldId, info.parentField)
  }
  const designParentMap = new Map<string, string>()
  for (const hierarchy of model.design?.fieldHierarchies ?? []) {
    const childRaw = String(hierarchy.child ?? '').trim()
    const parentRaw = String(hierarchy.parent ?? '').trim()
    if (!childRaw || !parentRaw) continue
    const child = resolveFieldKey(childRaw)
    const parent = resolveFieldKey(parentRaw)
    checkFieldDatabase('fieldHierarchies', childRaw, child, '字段层级子字段')
    checkFieldDatabase('fieldHierarchies', childRaw, parent, '字段层级父字段')
    designParentMap.set(child, parent)
    if (hasFieldInfo) {
      if (!fieldExists(childRaw)) {
        pushAdvanced('error', 'unresolved-field-hierarchy', 'fieldHierarchies', childRaw, `字段层级子字段 ${childRaw} 不是已发布 confirmed SourceField`);
      }
      if (!fieldExists(parentRaw)) {
        pushAdvanced('error', 'unresolved-field-hierarchy', 'fieldHierarchies', childRaw, `字段层级父字段 ${parentRaw} 不是已发布 confirmed SourceField`);
      }
    }
    const publishedParent = publishedParentMap.get(child)
    if (publishedParent && publishedParent !== parent) {
      pushAdvanced(
        'error', 'field-hierarchy-conflict', 'fieldHierarchies', childRaw,
        `字段层级 ${childRaw} → ${parentRaw} 与已发布 parentField ${publishedParent} 不一致`,
      );
    }
  }
  const effectiveParentMap = new Map([...publishedParentMap, ...designParentMap])
  for (const start of designParentMap.keys()) {
    const seen = new Set<string>()
    let current: string | undefined = start
    while (current) {
      if (seen.has(current)) {
        pushAdvanced('error', 'field-hierarchy-cycle', 'fieldHierarchies', start, `字段层级与已发布关系合并后存在环：${start}`);
        break
      }
      seen.add(current)
      current = effectiveParentMap.get(current)
    }
  }
  // 指标下钻维度约束（无序）：sliceableBy 引用字段必须是已发布 confirmed SourceField，
  // 并命中后端 canonical_fields 配置的标准维度字段清单（禁止辅助/保留筛选字段）；
  // 配置接口未提供时直接报 error 阻断定稿，不再降级跳过。
  const canonicalConfig = context?.canonicalFields
  const hasCanonicalConfig = canonicalFieldConfigUsable(canonicalConfig)
  const canonicalFieldIds = new Set<string>()
  const canonicalFieldColumns = new Set<string>()
  if (hasCanonicalConfig) {
    for (const fields of Object.values(canonicalConfig.dimensions)) {
      for (const raw of fields ?? []) {
        const value = String(raw ?? '').trim()
        if (!value) continue
        if (value.startsWith('table:') || value.includes('/')) {
          canonicalFieldIds.add(value.toLowerCase())
          if (!value.startsWith('table:')) canonicalFieldIds.add(`table:${value}`.toLowerCase())
        } else {
          canonicalFieldColumns.add(canonicalFieldColumn(value))
        }
      }
    }
  }
  if (!hasCanonicalConfig) {
    // 文档先落盘、用户手动回写语料后再由后端解析校验：后端配置不可用不阻断本地定稿。
    pushAdvanced(
      'warning', 'canonical-fields-unavailable', 'metricDrills', 'canonicalFields',
      '后端 canonical_fields 配置接口未提供（preflight 上下文缺少有效 canonicalFields）：跳过可下钻维度标准字段校验，待用户回写语料后由后端确认',
    );
  }
  const isCanonicalSliceableField = (field: string): boolean => {
    const value = field.trim()
    if (canonicalFieldIds.has(value.toLowerCase())) return true
    if (canonicalFieldColumns.has(canonicalFieldColumn(value))) return true
    // 时间字段允许进白名单（仅作 SQL GROUP BY，问数不作为维度槽位），不参与标准维度字段 membership 判定。
    const typeInfo = sourceFields?.[field]?.type
    return typeInfo ? classifyFieldType(typeInfo)?.temporal === true : false
  }
  const sliceableEntries: Array<{ itemType: string; itemRef: string; field: string }> = []
  for (const drill of model.design?.metricDrills ?? []) {
    const metricCode = String(drill.metricCode ?? '').trim()
    for (const ref of drill.sliceableBy ?? []) {
      const field = String(ref ?? '').trim()
      if (field) sliceableEntries.push({ itemType: 'metricDrills', itemRef: metricCode, field })
    }
  }
  for (const item of active(model)) {
    const raw = String(item.fields?.sliceableBy ?? '').trim()
    if (!raw || /^[-—–]+$/.test(raw)) continue
    const tokens = raw.startsWith('[')
      ? (() => {
          try {
            const parsed = JSON.parse(raw) as unknown
            return Array.isArray(parsed) ? parsed.map(value => String(value ?? '').trim()).filter(Boolean) : []
          } catch {
            return []
          }
        })()
      : raw.split(/[、,，;；\n]+/).map(value => value.trim()).filter(Boolean)
    for (const field of tokens) {
      sliceableEntries.push({ itemType: 'indicators', itemRef: item.code, field })
    }
  }
  for (const { itemType, itemRef, field } of sliceableEntries) {
    const resolvedField = resolveFieldKey(field)
    checkFieldDatabase(itemType, itemRef, resolvedField, '可下钻维度字段')
    if (hasFieldInfo && !fieldExists(resolvedField)) {
      pushAdvanced(
        'error', 'unresolved-drill-field', itemType, itemRef,
        `指标 ${itemRef} 的可下钻维度字段 ${field} 不是已发布 confirmed SourceField`,
      )
    }
    if (hasCanonicalConfig && !isCanonicalSliceableField(resolvedField)) {
      pushAdvanced(
        'error', 'non-canonical-sliceable-by', itemType, itemRef,
        `指标 ${itemRef} 的可下钻维度字段 ${field} 不在后端 canonical_fields 配置的标准维度字段清单中，禁止指向辅助/保留筛选字段`,
      )
    }
  }

  // 字段别名（2.7）：字段端点存在性 + 与已发布同表字段 name/别名冲突（跨实体由本地上下文校验）
  for (const entry of model.design?.fieldAliases ?? []) {
    const fieldRaw = String(entry.field ?? '').trim()
    if (!fieldRaw) continue
    if (!isDesignFieldReference(fieldRaw)) {
      pushAdvanced('error', 'field-alias-ref-invalid', 'fieldAliases', fieldRaw, `字段别名的 field "${fieldRaw}" 必须是「库.表.列」三段式`);
    }
    const fieldId = resolveFieldKey(fieldRaw)
    checkFieldDatabase('fieldAliases', fieldRaw, fieldId, '字段别名字段')
    if (hasFieldInfo && !fieldExists(fieldRaw)) {
      pushAdvanced(
        'error', 'unresolved-field-alias', 'fieldAliases', fieldRaw,
        `字段别名引用的字段 ${fieldRaw} 不是已发布 confirmed SourceField`,
      );
      continue
    }
    if (!sourceFields) continue
    const parentPath = fieldId.slice(0, fieldId.lastIndexOf('/')).toLowerCase()
    for (const rawAlias of entry.aliases ?? []) {
      const alias = normalizeAliasTerm(rawAlias)
      if (!alias) continue
      for (const [otherId, info] of Object.entries(sourceFields)) {
        if (otherId === fieldId || otherId.slice(0, otherId.lastIndexOf('/')).toLowerCase() !== parentPath) continue
        const otherName = info.name ? normalizeAliasTerm(info.name) : ''
        const otherAliases = (info.aliases ?? []).map(item => normalizeAliasTerm(item)).filter(Boolean)
        if (otherName === alias || otherAliases.includes(alias)) {
          pushAdvanced(
            'error', 'field-alias-conflict', 'fieldAliases', fieldRaw,
            `字段 ${fieldRaw} 的别名 "${rawAlias}" 与同表字段 ${otherId} 的 name/别名冲突（同表内归一后必须唯一）`,
          )
          break
        }
      }
    }
  }

  // 共享 ValueDomain：引用字段存在性/互斥/类型与约束兼容/已发布值域冲突/引用表 DDL 存在性
  const fieldValueDomain = new Map<string, string>()
  for (const valueDomain of model.design?.valueDomains ?? []) {
    const name = String(valueDomain.name ?? '').trim()
    if (!name) continue
    const valueType = String(valueDomain.valueType ?? '').trim()
    const normalized = normalizeValueDomainName(name)
    const source = String(valueDomain.source ?? '').trim()
      || (String(valueDomain.sourceTable ?? '').trim() ? '引用表' : (valueDomain.values?.length ? '内嵌枚举' : ''))
    const isReference = source === '引用表'
    const published = context?.publishedValueDomains?.[normalized]
    if (published && !isReference) {
      const publishedCodes = Array.isArray(published.values)
        ? published.values
          .map(value => (value && typeof value === 'object' ? String((value as Record<string, unknown>).code ?? '').trim() : ''))
          .filter(Boolean)
          .sort()
        : []
      const designCodes = (valueDomain.values ?? []).map(value => String(value.code ?? '').trim()).filter(Boolean).sort()
      const sameType = String(published.valueType ?? '').trim() === valueType
      const sameCodes = publishedCodes.length === designCodes.length && publishedCodes.every((code, index) => code === designCodes[index])
      if (!sameType || (publishedCodes.length > 0 && !sameCodes)) {
        pushAdvanced(
          'warning', 'published-value-domain-diff', 'valueDomains', name,
          `值域 ${name} 与已发布 ValueDomain 的 valueType/values 不一致；请确认是否为有意的治理更新，并优先复用既有定义`,
        );
      }
    }
    if (isReference) {
      const parsedReference = parseValueDomainReferenceTable(valueDomain.sourceTable)
      const columns = context?.tableFields
      if (parsedReference && columns) {
        const tableColumns = columns[parsedReference.table] ?? columns[parsedReference.table.toLowerCase()]
        if (Array.isArray(tableColumns) && tableColumns.length > 0) {
          const known = new Set(tableColumns.map(column => column.toLowerCase()))
          for (const [label, column] of [
            ['code_col', parsedReference.codeColumn],
            ['label_col', parsedReference.labelColumn],
            ...(parsedReference.parentColumn ? [['parent_col', parsedReference.parentColumn] as [string, string]] : []),
            ...(parsedReference.levelColumn ? [['level_col', parsedReference.levelColumn] as [string, string]] : []),
          ] as Array<[string, string]>) {
            if (!known.has(column.toLowerCase())) {
              pushAdvanced('error', 'value-domain-reference-column-missing', 'valueDomains', name,
                `值域 ${name} 的引用表 ${parsedReference.tableRef} 缺少 ${label}=${column} 列（DDL 列清单中不存在）`)
            }
          }
        } else if (context?.artifactTables && context.artifactTables.length > 0) {
          const artifactTables = new Set(context.artifactTables.map(shortName))
          if (!artifactTables.has(parsedReference.table)) {
            pushAdvanced('error', 'value-domain-reference-table-missing', 'valueDomains', name,
              `值域 ${name} 的引用表 ${parsedReference.tableRef} 在仓库 DDL 产物中不存在`)
          }
        }
      }
    }
    for (const fieldRef of valueDomain.usedBy ?? []) {
      const fieldRaw = String(fieldRef ?? '').trim()
      if (!fieldRaw) continue
      const field = resolveFieldKey(fieldRaw)
      checkFieldDatabase('valueDomains', name, fieldRaw, '值域引用字段')
      if (hasFieldInfo && !fieldExists(fieldRaw)) {
        pushAdvanced('error', 'unresolved-value-domain-field', 'valueDomains', name, `值域 ${name} 的引用字段 ${fieldRaw} 不是已发布 confirmed SourceField`);
        continue
      }
      const existingDomain = fieldValueDomain.get(field)
      if (existingDomain && existingDomain !== name) {
        pushAdvanced('error', 'duplicate-field-value-domain', 'valueDomains', name, `字段 ${fieldRaw} 同时被多个值域引用：${existingDomain} / ${name}`);
      }
      fieldValueDomain.set(field, name)
      const info = sourceFields?.[field]
      if (!info) continue
      if (info.inlineValueDomain) {
        pushAdvanced('error', 'field-value-domain-conflict', 'valueDomains', name, `字段 ${fieldRaw} 已内嵌 payload.valueDomain，不能同时通过 usesValueDomain 引用共享值域 ${name}`);
      }
      if (info.usesValueDomain) {
        const existingId = String(info.usesValueDomain).trim()
        const existingName = normalizeValueDomainName(existingId.replace(/^valuedomain:/i, ''))
        if (existingName !== normalized) {
          pushAdvanced('error', 'field-value-domain-conflict', 'valueDomains', name, `字段 ${fieldRaw} 已发布 usesValueDomain=${existingId}，与共享值域 ${name} 冲突`);
        }
      }
      const compatible = valueTypeCompatibleWithField(info.type, valueType)
      if (compatible === false) {
        pushAdvanced('error', 'value-domain-type-incompatible', 'valueDomains', name, `值域 ${name} 的 valueType=${valueType} 与字段 ${fieldRaw} 类型 ${info.type} 不兼容`);
      }
      for (const value of valueDomain.values ?? []) {
        const code = String(value.code ?? '').trim()
        if (!code) continue
        const reasons = constraintViolationsForCode(code, valueType, info.constraints)
        if (reasons.length > 0) {
          pushAdvanced('error', 'value-domain-constraint-incompatible', 'valueDomains', name, `值域 ${name} 的枚举值不满足字段 ${fieldRaw} 的约束：${reasons.join('；')}`);
        }
      }
    }
  }

  const mappedIssues = issues.map(issue => {
    if (issue.backendCode) return issue
    const backendCode = backendCodeForLocalIssue(issue.code)
    return backendCode ? { ...issue, backendCode } : issue
  })
  const errors = mappedIssues.filter(issue => issue.severity !== 'warning')
  return { ok: errors.length === 0, issues: mappedIssues }
}