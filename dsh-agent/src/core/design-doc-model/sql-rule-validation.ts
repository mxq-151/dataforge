/**
 * 三类治理规则的后端 SQL 解析门禁。
 *
 * 本地只负责从设计条目构造请求、核对候选身份并保存校验凭据；
 * SQL 能否成为合法 Metric/CleaningRule/QualityRule 由 dataforge-server 的
 * /semspec/sql/parse 权威决定。任何无法证明 READY 的情况都不放行。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SemspecClient, SqlRuleCandidateVO, SqlRuleParseResultVO, SqlRuleRequiredInputVO } from "../gateway/client"
import type { DesignDocItem, DesignDocModel } from "@dataforge/contracts"
import {
  SQL_RULE_ANCHOR as ANCHOR,
  SQL_RULE_ENTITY_TYPE as ENTITY_TYPE,
  hasMatchingAnchor,
  itemRequiresSqlValidation,
  mappingImplementationSql,
  parseRuleObject as parseObject,
  ruleImplementationSql,
  ruleSqlForItem,
  extractRuleStatement,
  withRuleBusinessInputs,
  type RuleMappingRef,
  type RuleSource,
  type SqlRuleCollection,
} from "@dataforge/contracts/design-doc-model/rule-sql"
import { mapBackendDiagnosticsToLocalIssues } from "@dataforge/contracts"
import { atomicWriteFileSync } from "../../shared/atomic-file"

export {
  activeRuleEntries,
  itemRequiresSqlValidation,
  ruleImplementationSql,
  ruleMappingRefs,
  ruleSqlForItem,
} from "@dataforge/contracts/design-doc-model/rule-sql"
export type { RuleMappingRef, RuleSource, SqlRuleCollection } from "@dataforge/contracts/design-doc-model/rule-sql"
export type SqlRuleDialect = "hive" | "spark" | "mysql" | "postgresql" | "doris" | "starrocks" | string

export interface SqlRuleValidationIssue {
  code: string
  /** 后端诊断原始 code（本地 code 由诊断码映射得到时保留）。 */
  backendCode?: string
  collection: SqlRuleCollection
  itemRef: string
  field?: string
  message: string
  requiredInputs?: SqlRuleRequiredInputVO[]
  location?: {
    statementIndex?: number
    line?: number
    column?: number
  }
}

export interface SqlRuleValidationReceipt {
  schemaVersion: "sql-rule-validation/v1"
  /** implementation=物理映射自身的校验回执；缺省为规则级 receipt。 */
  scope?: "rule" | "implementation"
  implementationKey?: string
  parserVersion: string
  contentHash: string
  validatedAt: string
  catalogScope: string
  publishVersion?: number | null
  candidate: {
    entityType: string
    code: string
    status: string
    assetId?: string | null
    name?: string | null
  }
  /** HMAC（密钥在工作区外），防止通过工具入参或直接改模型 JSON 伪造 READY。 */
  signature?: string
  /** 仅保留非敏感的候选摘要，供回写语义规约与审计定位。 */
  payload?: Record<string, unknown>
  relations?: Record<string, unknown>
  evidence?: Record<string, unknown>
  warnings?: string[]
}

export interface RuleValidationResult {
  ok: boolean
  issues: SqlRuleValidationIssue[]
  receipts: Record<string, SqlRuleValidationReceipt>
  parsed?: SqlRuleParseResultVO
}

export interface SqlRuleValidationOptions {
  dialect?: SqlRuleDialect
  defaultDatabase?: string
  storageEngine?: string
  catalogScope?: "workspace" | "published"
  publishVersion?: number
  /** 测试注入时钟；生产使用 ISO 时间。 */
  now?: () => string
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

let cachedReceiptSecret: Buffer | undefined
let receiptStateDir: string | undefined

/**
 * 签名密钥与已签发映射清单保存在 dsh home（工作区外）。
 * Agent 工具入参或模型 JSON 可以删除/伪造工作区内的回执，但无法更新这份完整性基线；
 * 重启后密钥保持稳定，不会把历史有效回执误判为伪造。测试可用
 * DF_SQL_RULE_RECEIPT_SECRET 固定密钥、DF_SQL_RULE_RECEIPT_STATE_DIR 隔离状态。
 */
function receiptHome(): string {
  if (receiptStateDir) return receiptStateDir
  receiptStateDir = process.env.DF_SQL_RULE_RECEIPT_STATE_DIR?.trim()
    || path.join(process.env.DATAFORGE_DSH_HOME?.trim() || path.join(os.homedir(), ".dataforge", "dsh-home"), "sql-rule-receipts")
  return receiptStateDir
}

function receiptSecret(): Buffer {
  if (cachedReceiptSecret) return cachedReceiptSecret
  const fromEnv = process.env.DF_SQL_RULE_RECEIPT_SECRET?.trim()
  if (fromEnv) {
    cachedReceiptSecret = Buffer.from(fromEnv, "utf8")
    return cachedReceiptSecret
  }
  const secretPath = path.join(receiptHome(), "receipt-secret")
  try {
    const existing = fs.readFileSync(secretPath, "utf8").trim()
    if (/^[a-f0-9]{64}$/i.test(existing)) {
      cachedReceiptSecret = Buffer.from(existing, "hex")
      return cachedReceiptSecret
    }
  } catch {
    // 首次运行或文件不可读时生成新密钥；不可写则退化为进程内密钥（重启后重验）。
  }
  const generated = crypto.randomBytes(32)
  cachedReceiptSecret = generated
  try {
    fs.mkdirSync(receiptHome(), { recursive: true, mode: 0o700 })
    atomicWriteFileSync(secretPath, `${generated.toString("hex")}\n`, 0o600)
  } catch {
    // 状态目录不可写不影响当次进程内验签；跨进程重启需重新 parse。
  }
  return cachedReceiptSecret
}

interface IssuedMappingState {
  schemaVersion: "sql-rule-mapping-issued/v1"
  /** scope = hash(workspace root + docPath)，避免同名 mapping 跨项目互相追溯。 */
  scopes: Record<string, string[]>
}

function issuedMappingPath(): string {
  return path.join(receiptHome(), "issued-mapping-keys.json")
}

function readIssuedMappingState(): IssuedMappingState {
  try {
    const parsed = JSON.parse(fs.readFileSync(issuedMappingPath(), "utf8")) as Partial<IssuedMappingState>
    return {
      schemaVersion: "sql-rule-mapping-issued/v1",
      scopes: parsed.scopes && typeof parsed.scopes === "object" && !Array.isArray(parsed.scopes)
        ? parsed.scopes as Record<string, string[]>
        : {},
    }
  } catch {
    return { schemaVersion: "sql-rule-mapping-issued/v1", scopes: {} }
  }
}

/** 记录曾经通过 mapping 级校验的 key；之后即使模型中的回执被删除，也不能按“历史无回执”跳过。 */
export function rememberIssuedMappingReceipts(
  receiptsByKey: Record<string, SqlRuleValidationReceipt>,
  scope: string,
): void {
  const keys = Object.entries(receiptsByKey)
    .filter(([, receipt]) => receipt.scope === "implementation" && typeof receipt.implementationKey === "string")
    .map(([fallbackKey, receipt]) => receipt.implementationKey || fallbackKey)
  if (keys.length === 0 || !scope) return
  const state = readIssuedMappingState()
  const all = new Set((state.scopes[scope] ?? []).map(String))
  const before = all.size
  for (const key of keys) all.add(key)
  if (all.size === before) return
  state.scopes[scope] = [...all].sort()
  try {
    fs.mkdirSync(receiptHome(), { recursive: true, mode: 0o700 })
    atomicWriteFileSync(issuedMappingPath(), `${JSON.stringify(state, null, 2)}\n`, 0o600)
  } catch {
    // 无法持久化时仍保留当次模型回执；删除检测退化为仅识别当前模型中的回执痕迹。
  }
}

export function wasMappingReceiptIssued(ref: RuleMappingRef, scope: string): boolean {
  if (!scope) return false
  return new Set(readIssuedMappingState().scopes[scope] ?? []).has(ref.receiptKey)
}

function receiptSignature(receipt: Omit<SqlRuleValidationReceipt, "signature">): string {
  return crypto.createHmac("sha256", receiptSecret()).update(stableJson(receipt)).digest("hex")
}

function signReceipt(receipt: SqlRuleValidationReceipt): SqlRuleValidationReceipt {
  const unsigned = { ...receipt }
  delete unsigned.signature
  return { ...unsigned, signature: receiptSignature(unsigned) }
}

function isReceiptAuthentic(receipt: SqlRuleValidationReceipt): boolean {
  if (typeof receipt.signature !== "string" || !/^[a-f0-9]{64}$/.test(receipt.signature)) return false
  const unsigned = { ...receipt }
  delete unsigned.signature
  const expected = receiptSignature(unsigned)
  try {
    return crypto.timingSafeEqual(Buffer.from(receipt.signature, "hex"), Buffer.from(expected, "hex"))
  } catch {
    return false
  }
}

/** 与后端稳定序列化无关：只摘要影响解析结果的规范化输入。 */
export function sqlRuleContentHash(input: {
  collection?: SqlRuleCollection
  code?: string
  sql: string
  businessInputs?: Record<string, unknown>
  dialect?: string
  defaultDatabase?: string
  storageEngine?: string
  /** design 中该规则的物理映射 SQL；变化同样使 receipt 失效。 */
  implementationSql?: string
  /** 映射级回执的稳定 mapping code，防止跨映射复制。 */
  implementationKey?: string
}): string {
  const canonical = JSON.stringify({
    // 身份必须进入摘要：跨集合/跨 code 复制的 receipt 即使 SQL 与输入相同也不能复用。
    collection: input.collection ?? "",
    code: input.code?.trim() ?? "",
    sql: input.sql.replace(/\r\n?/g, "\n").trim(),
    implementationSql: (input.implementationSql ?? "").replace(/\r\n?/g, "\n").trim(),
    implementationKey: input.implementationKey ?? "",
    businessInputs: input.businessInputs ?? {},
    dialect: input.dialect ?? "",
    defaultDatabase: input.defaultDatabase ?? "",
    storageEngine: input.storageEngine ?? "",
  })
  return crypto.createHash("sha256").update(canonical).digest("hex")
}

export function receiptForItem(item: DesignDocItem): SqlRuleValidationReceipt | null {
  return parseObject(item.extra?.sqlRuleValidation) as unknown as SqlRuleValidationReceipt | null
}

export function isReceiptCurrent(
  collection: SqlRuleCollection,
  item: DesignDocItem,
  source: RuleSource,
  context?: {
    dialect?: string
    defaultDatabase?: string
    storageEngine?: string
    model?: DesignDocModel
  },
): boolean {
  const receipt = receiptForItem(item)
  if (!receipt || receipt.schemaVersion !== "sql-rule-validation/v1") return false
  if (!isReceiptAuthentic(receipt)) return false
  if (receipt.scope && receipt.scope !== "rule") return false
  if (!receipt.candidate || typeof receipt.candidate !== "object") return false
  if (receipt.candidate.entityType !== ENTITY_TYPE[collection]) return false
  if (String(receipt.candidate.code ?? "").toLowerCase() !== item.code.toLowerCase()) return false
  if (receipt.candidate.status !== "READY") return false
  if (typeof receipt.contentHash !== "string" || !/^[a-f0-9]{64}$/.test(receipt.contentHash)) return false
  const hash = sqlRuleContentHash({
    collection,
    code: item.code,
    sql: source.sql,
    businessInputs: source.businessInputs[item.code] as Record<string, unknown>,
    dialect: source.dialect ?? context?.dialect,
    defaultDatabase: source.defaultDatabase ?? context?.defaultDatabase,
    storageEngine: source.storageEngine ?? context?.storageEngine,
    implementationSql: ruleImplementationSql(context?.model, collection, item.code),
  })
  return receipt.contentHash === hash
}

function mappingReceipt(ref: RuleMappingRef, ruleCode: string): SqlRuleValidationReceipt | null {
  const byRule = parseObject(ref.extra?.sqlRuleValidationByRule)
  const raw = byRule?.[ruleCode] ?? ref.extra?.sqlRuleValidation
  return parseObject(raw) as unknown as SqlRuleValidationReceipt | null
}

/** mapping 自身的校验回执是否仍匹配；只信任已落盘且带 HMAC 的回执。 */
export function currentMappingReceipt(
  collection: SqlRuleCollection,
  item: DesignDocItem,
  ref: RuleMappingRef,
  context?: { dialect?: string; defaultDatabase?: string; storageEngine?: string; model?: DesignDocModel },
): SqlRuleValidationReceipt | null {
  const receipt = mappingReceipt(ref, item.code)
  if (!receipt || receipt.schemaVersion !== "sql-rule-validation/v1") return null
  if (!isReceiptAuthentic(receipt)) return null
  if (receipt.scope !== "implementation" || receipt.implementationKey !== ref.receiptKey) return null
  if (!receipt.candidate || receipt.candidate.entityType !== ENTITY_TYPE[collection]) return null
  if (String(receipt.candidate.code ?? "").toLowerCase() !== item.code.toLowerCase()) return null
  if (receipt.candidate.status !== "READY") return null
  if (typeof receipt.contentHash !== "string" || !/^[a-f0-9]{64}$/.test(receipt.contentHash)) return null
  const sql = mappingImplementationSql(collection, item, ref)
  if (!sql) return null
  const source = withRuleBusinessInputs(collection, item, sql, ref.key, context?.model)
  const hash = sqlRuleContentHash({
    collection,
    code: item.code,
    sql,
    businessInputs: source.businessInputs[item.code] as Record<string, unknown>,
    dialect: context?.dialect,
    defaultDatabase: context?.defaultDatabase,
    storageEngine: context?.storageEngine,
    implementationSql: ref.expression,
    implementationKey: ref.receiptKey,
  })
  return receipt.contentHash === hash ? receipt : null
}

/** mapping.extra.sqlRuleValidation 现在按规则 code 存放，兼容旧的单回执形状。 */
export function withMappingValidationReceipt<T extends Record<string, unknown>>(
  mapping: T,
  receipt: SqlRuleValidationReceipt,
): T {
  const extra = parseObject(mapping.extra) ?? {}
  const implementation = parseObject(extra.sqlRuleValidationByRule) ?? {}
  const code = String(receipt.candidate.code)
  return {
    ...mapping,
    extra: {
      ...extra,
      // 旧字段保留最近一次回执仅供审计；校验只读取 byRule，避免多指标互相覆盖。
      sqlRuleValidation: receipt as unknown as Record<string, unknown>,
      sqlRuleValidationByRule: {
        ...implementation,
        [code]: receipt as unknown as Record<string, unknown>,
      },
    },
  }
}

function issueFor(
  collection: SqlRuleCollection,
  item: DesignDocItem,
  code: string,
  message: string,
  extra: Partial<SqlRuleValidationIssue> = {},
): SqlRuleValidationIssue {
  return { code, collection, itemRef: item.code, message, ...extra }
}

function candidateMatches(candidate: SqlRuleCandidateVO, collection: SqlRuleCollection, code: string): boolean {
  return candidate.entityType === ENTITY_TYPE[collection]
    && String(candidate.code ?? "").toLowerCase() === code.toLowerCase()
}

/** 校验单条规则；抛错由调用方统一转换为 E_SQL_RULE_VALIDATION_UNAVAILABLE。 */
export async function validateRuleItem(input: {
  client: Pick<SemspecClient, "parseSqlRules">
  collection: SqlRuleCollection
  item: DesignDocItem
  model?: DesignDocModel
  options?: SqlRuleValidationOptions
  /** design mapping 自身的校验 SQL；提供时优先于 item.fields.validationSql。 */
  sourceOverride?: RuleSource
  receiptScope?: "rule" | "implementation"
  implementationKey?: string
}): Promise<{ issues: SqlRuleValidationIssue[]; receipt?: SqlRuleValidationReceipt; result: SqlRuleParseResultVO; source: RuleSource }> {
  const { client, collection, item, model } = input
  const options = input.options ?? {}
  const source = input.sourceOverride ?? ruleSqlForItem(collection, item, model)
  if (!source) {
    return {
      issues: [issueFor(collection, item, "E_SQL_RULE_SQL_MISSING",
        `${item.code}: 缺少带 @${ANCHOR[collection]} 锚点的可执行 SQL。请在 fields.validationSql（或物理映射 expression）中提供完整 SELECT/检查 SQL；业务口径描述不能替代后端校验。`,
        { field: "validationSql" })],
      result: { parserVersion: "", items: [], unmapped: [], diagnostics: [] },
      source: { sql: "", businessInputs: {}, source: "missing" },
    }
  }
  if (!hasMatchingAnchor(source.sql, collection, item.code)) {
    return {
      issues: [issueFor(collection, item, "E_SQL_RULE_ANCHOR_MISMATCH",
        `${item.code}: ${source.source} 未找到与 code 完全一致的 @${ANCHOR[collection]} 锚点；一个锚点只描述一个候选，禁止校验 A 条目后写入 B 条目。`,
        { field: source.source })],
      result: { parserVersion: "", items: [], unmapped: [], diagnostics: [] },
      source,
    }
  }
  const dialect = source.dialect ?? options.dialect ?? "hive"
  const defaultDatabase = source.defaultDatabase ?? options.defaultDatabase
  const storageEngine = source.storageEngine ?? options.storageEngine ?? dialect
  const result = await client.parseSqlRules({
    sql: source.sql,
    dialect,
    ...(defaultDatabase ? { defaultDatabase } : {}),
    storageEngine,
    catalogScope: options.catalogScope ?? "published",
    ...(options.publishVersion !== undefined ? { publishVersion: options.publishVersion } : {}),
    businessInputs: source.businessInputs as Record<string, Record<string, unknown>>,
  })
  const issues: SqlRuleValidationIssue[] = []
  const candidates = (result.items ?? []).filter(candidate => candidateMatches(candidate, collection, item.code))
  if (candidates.length !== 1) {
    issues.push(issueFor(collection, item, candidates.length === 0 ? "E_SQL_RULE_CANDIDATE_MISSING" : "E_SQL_RULE_CANDIDATE_DUPLICATE",
      `${item.code}: 后端未返回唯一匹配的 ${ENTITY_TYPE[collection]} 候选（实际 ${candidates.length} 个）。请检查锚点 code 与 SQL 是否对应唯一规则。`,
      { field: source.source }))
  }
  for (const candidate of candidates) {
    if (candidate.status !== "READY") {
      const required = candidate.requiredInputs ?? []
      issues.push(issueFor(collection, item, "E_SQL_RULE_NEEDS_INPUT",
        `${item.code}: 后端状态 ${candidate.status}，尚不能落盘。${required.map(row => `${row.path}: ${row.reason}`).join("；") || "请按 requiredInputs 补全 SQL 或 businessInputs。"}`,
        { requiredInputs: required, field: required[0]?.path, location: locationOf(candidate.location) }))
    }
    for (const required of candidate.requiredInputs ?? []) {
      if (candidate.status === "READY") {
        issues.push(issueFor(collection, item, "E_SQL_RULE_REQUIRED_INPUT",
          `${item.code}: ${required.path}: ${required.reason}`, { requiredInputs: [required], field: required.path }))
      }
    }
  }
  for (const diagnostic of mapBackendDiagnosticsToLocalIssues(result.diagnostics ?? [])) {
    if (diagnostic.severity !== "error") continue
    const mappedCode = diagnostic.code || "E_SQL_RULE_DIAGNOSTIC"
    issues.push(issueFor(collection, item, mappedCode,
      `${item.code}: ${diagnostic.message}`, {
        ...(diagnostic.backendCode ? { backendCode: diagnostic.backendCode } : {}),
        ...(diagnostic.location ? {
          location: {
            ...(diagnostic.location.statementIndex !== undefined ? { statementIndex: diagnostic.location.statementIndex } : {}),
            ...(diagnostic.location.line !== undefined ? { line: diagnostic.location.line } : {}),
            ...(diagnostic.location.column !== undefined ? { column: diagnostic.location.column } : {}),
          },
        } : {}),
      }))
  }
  for (const unmapped of result.unmapped ?? []) {
    if (unmapped.code && unmapped.code.toLowerCase() !== item.code.toLowerCase()) continue
    if (unmapped.entityType && unmapped.entityType !== ENTITY_TYPE[collection]) continue
    issues.push(issueFor(collection, item, unmapped.reasonCode || "E_SQL_RULE_UNMAPPED",
      `${item.code}: ${unmapped.message || "SQL 无法映射为目标规则"}`, { location: locationOf(unmapped.location) }))
  }
  // 空候选 + unmapped 已能说明失败；若后端只返回空 arrays，仍需明确阻断。
  if (candidates.length === 0 && !(result.unmapped ?? []).some(row => !row.code || row.code.toLowerCase() === item.code.toLowerCase())) {
    // 上面已加入 CANDIDATE_MISSING，不重复添加。
  }
  if (issues.length > 0 || candidates.length !== 1 || candidates[0]?.status !== "READY") {
    return { issues, result, source }
  }
  const candidate = candidates[0]!
  const hash = sqlRuleContentHash({
    collection,
    code: item.code,
    sql: source.sql,
    businessInputs: source.businessInputs[item.code] as Record<string, unknown>,
    dialect,
    defaultDatabase,
    storageEngine,
    implementationSql: input.receiptScope === "implementation" ? source.implementationSql ?? "" : ruleImplementationSql(model, collection, item.code),
    ...(input.implementationKey ? { implementationKey: input.implementationKey } : {}),
  })
  const receipt: SqlRuleValidationReceipt = {
    schemaVersion: "sql-rule-validation/v1",
    ...(input.receiptScope === "implementation"
      ? { scope: "implementation" as const, implementationKey: input.implementationKey }
      : {}),
    parserVersion: result.parserVersion,
    contentHash: hash,
    validatedAt: options.now?.() ?? new Date().toISOString(),
    catalogScope: result.catalog?.scope ?? options.catalogScope ?? "published",
    publishVersion: result.catalog?.publishVersion ?? options.publishVersion ?? null,
    candidate: {
      entityType: candidate.entityType,
      code: String(candidate.code),
      status: candidate.status,
      ...(candidate.assetId ? { assetId: candidate.assetId } : {}),
      ...(candidate.name ? { name: candidate.name } : {}),
    },
    ...(candidate.payload ? { payload: candidate.payload } : {}),
    ...(candidate.relations ? { relations: candidate.relations } : {}),
    ...(candidate.evidence ? { evidence: candidate.evidence } : {}),
    ...(candidate.warnings?.length ? { warnings: candidate.warnings } : {}),
  }
  return { issues: [], receipt: signReceipt(receipt), result, source }
}

function locationOf(location: SqlRuleCandidateVO["location"]): SqlRuleValidationIssue["location"] {
  if (!location) return undefined
  return {
    statementIndex: location.statementIndex,
    ...(location.line !== undefined ? { line: location.line } : {}),
    ...(location.column !== undefined ? { column: location.column } : {}),
  }
}

/** 批量校验；同批 code 全局唯一，避免后端 DUPLICATE_CODE 被拆请求绕过。 */
export async function validateRuleItems(input: {
  client: Pick<SemspecClient, "parseSqlRules">
  entries: Array<{ collection: SqlRuleCollection; item: DesignDocItem; model?: DesignDocModel }>
  options?: SqlRuleValidationOptions
  /** 已有 receipt 且内容未变化时可复用；默认 false。 */
  reuseCurrent?: boolean
  /** receipt 摘要同时绑定 design 物理映射；design/validate/finalize 必须传模型。 */
  model?: DesignDocModel
}): Promise<RuleValidationResult> {
  const issues: SqlRuleValidationIssue[] = []
  const receipts: Record<string, SqlRuleValidationReceipt> = {}
  let parsed: SqlRuleParseResultVO | undefined
  const seen = new Map<string, SqlRuleCollection>()
  for (const entry of input.entries) {
    const key = entry.item.code.toLowerCase()
    const previousCollection = seen.get(key)
    if (previousCollection) {
      issues.push(issueFor(entry.collection, entry.item, "E_SQL_RULE_CODE_DUPLICATE",
        `${entry.item.code}: code 在 ${previousCollection} 与 ${entry.collection} 中重复；三类规则必须使用全局唯一稳定 code。`))
      continue
    }
    seen.set(key, entry.collection)
    const model = entry.model ?? input.model
    // 清洗/质检 SQL 已下沉到 ETL/quality SQL 锚点：未显式提供 validationSql 时不强制 /sql/parse 校验。
    if (!itemRequiresSqlValidation(entry.collection, entry.item)) continue
    const source = ruleSqlForItem(entry.collection, entry.item, model)
    if (input.reuseCurrent && source && isReceiptCurrent(entry.collection, entry.item, source, { ...input.options, model })) {
      receipts[entry.item.code] = receiptForItem(entry.item)!
      continue
    }
    try {
      const result = await validateRuleItem({
        client: input.client,
        collection: entry.collection,
        item: entry.item,
        ...(model ? { model } : {}),
        ...(input.options ? { options: input.options } : {}),
      })
      parsed = result.result
      issues.push(...result.issues)
      if (result.receipt) receipts[entry.item.code] = result.receipt
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      issues.push(issueFor(entry.collection, entry.item, "E_SQL_RULE_VALIDATION_UNAVAILABLE",
        `${entry.item.code}: 后端 SQL 规则校验不可用或请求失败，已拒绝写入（fail closed）：${message}`))
    }
  }
  return { ok: issues.length === 0, issues, receipts, ...(parsed ? { parsed } : {}) }
}

/** design 物理映射级校验：每个映射的 validationSql/带锚点 expression 独立送后端。 */
export async function validateRuleMappings(input: {
  client: Pick<SemspecClient, "parseSqlRules">
  entries: Array<{ collection: SqlRuleCollection; item: DesignDocItem; ref: RuleMappingRef; model?: DesignDocModel }>
  options?: SqlRuleValidationOptions
}): Promise<RuleValidationResult & { receiptsByKey: Record<string, SqlRuleValidationReceipt> }> {
  const issues: SqlRuleValidationIssue[] = []
  const receipts: Record<string, SqlRuleValidationReceipt> = {}
  const receiptsByKey: Record<string, SqlRuleValidationReceipt> = {}
  let parsed: SqlRuleParseResultVO | undefined
  for (const entry of input.entries) {
    const { collection, item, ref } = entry
    const sql = mappingImplementationSql(collection, item, ref)
    if (!sql) {
      issues.push(issueFor(collection, item, "E_SQL_RULE_IMPLEMENTATION_SQL_MISSING",
        `${item.code}: 物理映射 ${ref.key} 的 expression 已新增或变化，但 expression 本身不是带 @${ANCHOR[collection]} 锚点的完整校验 SQL。为避免“校验 A、回写 B”，不再允许用另一段 validationSql 替代非空 expression；请把完整 SELECT/检查 SQL（含匹配锚点）直接写入 expression，或在没有 expression 时提供 mapping.validationSql。普通字段表达式、INSERT 片段不能替代后端解析。`,
        { field: ref.key }))
      continue
    }
    // 指标 mapping 的 expression 可物化多个指标（多个 -- @metric 块）；后端按单条
    // SELECT 校验，需切出当前规则对应的锚点+语句，否则多 SELECT 会触发 SQL_PARSE_ERROR。
    const checkedSql = collection === "indicators"
      ? (extractRuleStatement(sql, collection, item.code) || sql)
      : sql
    const source = { ...withRuleBusinessInputs(collection, item, checkedSql, ref.key, entry.model), implementationSql: ref.expression }
    try {
      const result = await validateRuleItem({
        client: input.client,
        collection,
        item,
        sourceOverride: source,
        receiptScope: "implementation",
        implementationKey: ref.receiptKey,
        ...(input.options ? { options: input.options } : {}),
      })
      parsed = result.result
      issues.push(...result.issues.map(issue => ({ ...issue, field: issue.field ?? ref.key })))
      if (result.receipt) {
        receipts[item.code] = result.receipt
        receiptsByKey[ref.receiptKey] = result.receipt
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      issues.push(issueFor(collection, item, "E_SQL_RULE_VALIDATION_UNAVAILABLE",
        `${item.code}: 物理映射 ${ref.key} 的后端校验不可用，已拒绝写入（fail closed）：${message}`,
        { field: ref.key }))
    }
  }
  return { ok: issues.length === 0, issues, receipts, receiptsByKey, ...(parsed ? { parsed } : {}) }
}

export function withValidationReceipt(
  item: DesignDocItem,
  receipt: SqlRuleValidationReceipt,
): DesignDocItem {
  return {
    ...item,
    extra: {
      ...(item.extra ?? {}),
      sqlRuleValidation: receipt as unknown as Record<string, unknown>,
    },
  }
}
