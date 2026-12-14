/** 协议转换管线（00 §7.1 ①–⑤）：切块 → YAML 解析（块内行号→文档绝对行号）→
 * JSON Schema 校验 → 本地语义校验（formula + 引用完整性 + 分层闭合预检）→ EntityCommit[]。
 */
import fs from "node:fs"
import path from "node:path"
import Ajv, { type ValidateFunction } from "ajv"
import YAML from "yaml"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { Block, EntityCommit, Violation } from "../../shared/model"
import type { VdsStore } from "../vds/store"
import { validateComputation } from "./formula"
import { specDigest } from "./spec-digest"
import { assertSafeWorkspaceFile } from "../../shared/workspace-paths"

export interface ExtractOptions {
  artifact: string
  module?: string
  /** schema 同步器产物（缺省跳过 ajv，仅做本地语义校验）。 */
  schemas?: import("../gateway/schema-sync").CompiledSchemaSet
  /** 已发布层码清单（R-L3 闭合预检；来自 .ontology-cache/layers/）。 */
  layerCodes?: string[]
}

export interface ExtractResult {
  entities: EntityCommit[]
  violations: Violation[]
  /** entityId → blockId（回执锚定 / 违规定位用）。 */
  anchors: Map<string, string>
  /** entityId → 文档行号。 */
  docLines: Map<string, number>
}

const ajv = new Ajv({ strict: false, allErrors: true })
const schemaValidators = new Map<string, ValidateFunction | undefined>()

function validatorFor(entityType: string, schemas: NonNullable<ExtractOptions["schemas"]>): ValidateFunction | undefined {
  if (!schemaValidators.has(entityType)) {
    const card = schemas.cards.get(entityType)
    if (!card) {
      schemaValidators.set(entityType, undefined)
      return undefined
    }
    try {
      schemaValidators.set(entityType, ajv.compile(card.schema))
    } catch {
      schemaValidators.set(entityType, undefined)
    }
  }
  return schemaValidators.get(entityType)
}

/** 围栏内 YAML 解析（带块内行号 → 文档绝对行号映射，00 §7.3）。 */
function parseFenceYaml(block: Block, lines: string[]): { data?: Record<string, unknown>; violations: Violation[] } {
  const innerStart = block.lineStart + 1 // 跳过 info 行
  const innerEnd = block.lineEnd - 1 // 跳过闭合 ```
  const inner = lines.slice(innerStart - 1, innerEnd)
  const violations: Violation[] = []
  try {
    const lineCounter = new YAML.LineCounter()
    const doc = YAML.parseDocument(inner.join("\n"), { lineCounter })
    if (doc.errors.length > 0) {
      for (const err of doc.errors.slice(0, 5)) {
        const pos = err.pos?.[0] ?? 0
        const innerLine = lineCounter.linePos(pos).line
        violations.push({
          entityId: block.entityId ?? "",
          rule: ErrCodes.PC_FENCE_BROKEN,
          level: "error",
          message: `YAML 解析失败：${err.message.split("\n")[0]}`,
          blockId: block.blockId,
          docLine: innerStart + innerLine - 1,
        })
      }
      return { violations }
    }
    const data = doc.toJS() as Record<string, unknown> | null
    return { data: data ?? {}, violations }
  } catch (error) {
    return {
      violations: [
        {
          entityId: block.entityId ?? "",
          rule: ErrCodes.PC_FENCE_BROKEN,
          level: "error",
          message: `YAML 解析异常：${error instanceof Error ? error.message : String(error)}`,
          blockId: block.blockId,
          docLine: block.lineStart,
        },
      ],
    }
  }
}

/** ajv 校验错误 → 违规（带块内行定位：找 `key:` 所在行）。 */
function schemaViolations(block: Block, entityType: string, errors: Array<{ instancePath?: string; message?: string; params?: Record<string, unknown> }>): Violation[] {
  const innerLines: string[] = []
  return errors.slice(0, 10).map((e) => {
    const key = (e.instancePath ?? "").split("/").filter(Boolean)[0] ?? (e.params?.["missingProperty"] as string | undefined)
    let docLine = block.lineStart + 1
    if (key) {
      const idx = innerLines.findIndex((l) => new RegExp(`^\\s*${key}:`).test(l))
      if (idx >= 0) docLine = block.lineStart + 1 + idx
    }
    return {
      entityId: block.entityId ?? "",
      rule: ErrCodes.PC_SCHEMA_INVALID,
      level: "error",
      message: `${entityType}${e.instancePath ?? ""} ${e.message ?? "校验失败"}`,
      blockId: block.blockId,
      docLine,
    } satisfies Violation
  })
}

// ── 表格行块 → 行对象（表头列名 → 键）──────────────────────────────

/** 表头别名映射（01 §7.3/§7.4/§7.6 中文列 → payload 字段）。 */
const HEADER_ALIASES: Record<string, string> = {
  规则类型: "ruleType",
  检测对象: "relations.on",
  检测列: "column",
  检测范围: "column",
  失败处置: "remediation.action",
  源表: "sourceTable",
  来源表: "sourceTable",
  分层: "layerCode",
  层: "layerCode",
  引擎: "engine",
  表: "table",
  表名: "table",
  唯一性: "uniqueKeys",
  上下游: "lineage",
  产出任务: "task",
  交付物: "deliverable",
  验收: "acceptance",
  问题: "question",
  描述: "description",
  名称: "name",
  状态: "status",
}

function setPath(target: Record<string, unknown>, dottedKey: string, value: unknown): void {
  const parts = dottedKey.split(".")
  let cur: Record<string, unknown> = target
  for (let i = 0; i < parts.length - 1; i += 1) {
    const next = (cur[parts[i]!] ?? {}) as Record<string, unknown>
    cur[parts[i]!] = next
    cur = next
  }
  cur[parts[parts.length - 1]!] = value
}

export interface TableRow {
  row: number
  blockId: string
  cells: Record<string, string>
}

/** 收集连续表格的表头与数据行（表头行 → 列名映射）。 */
export function tableRows(blocks: Block[], lines: string[]): Map<Block, TableRow> {
  const out = new Map<Block, TableRow>()
  let header: string[] | undefined
  for (const block of blocks) {
    if (block.type !== "table-row") {
      header = undefined
      continue
    }
    const line = lines[block.lineStart - 1] ?? ""
    const cells = line.split("|").map((c) => c.trim()).filter((_, idx, arr) => !(idx === 0 && arr[0] === "") && !(idx === arr.length - 1 && arr[arr.length - 1] === ""))
    // 表头判定：该行不是当前表头映射下的数据（简单启发式：entityId 列解析失败的连续表格首行由 parse-doc 决定，
    // 这里用「上一行是否分隔行」不可得，改为：单元格含已知表头词则视为表头重置）
    const looksHeader = cells.some((c) => HEADER_ALIASES[c] !== undefined || /^(entityId|id)$/i.test(c))
    if (looksHeader) {
      header = cells
      continue
    }
    if (!header) {
      header = cells
      continue
    }
    const record: Record<string, string> = {}
    header.forEach((h, i) => {
      const key = HEADER_ALIASES[h] ?? (/^[a-zA-Z_][\w.]*$/.test(h) ? h : h)
      record[key] = cells[i] ?? ""
    })
    out.set(block, { row: block.lineStart, blockId: block.blockId, cells: record })
  }
  return out
}

// ── 主流程 ─────────────────────────────────────────────────────────

export function extractToEntities(store: VdsStore, opts: ExtractOptions): ExtractResult {
  const content = store.readArtifact(opts.artifact)
  const parsed = store.parse(opts.artifact, content)
  const lines = content.split("\n")
  const blocks = parsed.blocks.filter((b) => (opts.module ? b.module === opts.module : true))

  const result: ExtractResult = { entities: [], violations: [], anchors: new Map(), docLines: new Map() }
  const localEntities = new Map<string, EntityCommit>()

  const put = (entity: EntityCommit, block?: Block, row?: number) => {
    result.entities.push(entity)
    localEntities.set(entity.entityId, entity)
    if (block) result.anchors.set(entity.entityId, block.blockId)
    if (row !== undefined) result.docLines.set(entity.entityId, row)
    else if (block) result.docLines.set(entity.entityId, block.lineStart)
  }

  // ① 围栏块：深结构实体
  for (const block of blocks) {
    if (block.type !== "fence" || !block.entityType || !block.entityId) continue
    const { data, violations } = parseFenceYaml(block, lines)
    result.violations.push(...violations)
    if (!data) continue
    const entityType = block.entityType
    const payload: Record<string, unknown> = { ...data }
    // relations 与 payload 分离（00 §7.2：围栏内同名，抽取时拆分）
    const relations = extractRelations(payload)

    if (entityType === "CleaningVersion") {
      // specDigest 禁手填，由转换器确定性计算（01 §7.2）
      delete payload["specDigest"]
      const rules = (payload["rules"] as Array<Record<string, unknown>>) ?? []
      payload["specDigest"] = specDigest(rules)
    }

    // R-L3 分层闭合预检（SourceEntity.layerCode，01 §7.4）
    if (entityType === "SourceEntity" && opts.layerCodes && typeof payload["layerCode"] === "string") {
      if (!opts.layerCodes.includes(payload["layerCode"])) {
        result.violations.push({
          entityId: block.entityId,
          rule: ErrCodes.PC_LAYER_NOT_CLOSED,
          level: "error",
          message: `层码 ${payload["layerCode"]} 未在发布 WarehouseLayer 清单（${opts.layerCodes.join(", ")}）中闭合`,
          blockId: block.blockId,
          docLine: block.lineStart,
        })
      }
    }

    // ③ JSON Schema 校验（schema 可用时）
    const schemas = opts.schemas
    if (schemas) {
      const validate = validatorFor(entityType, schemas)
      if (validate) {
        const candidate = { ...payload, ...(Object.keys(relations).length > 0 ? { relations } : {}) }
        if (!validate(candidate)) {
          result.violations.push(...schemaViolations(block, entityType, (validate.errors ?? []) as never))
          continue
        }
      }
    }

    // ④ 本地语义校验（Metric.computation formula 规则）
    if (entityType === "Metric" && payload["computation"] && typeof payload["computation"] === "object") {
      for (const issue of validateComputation(payload["computation"] as Record<string, unknown>)) {
        result.violations.push({
          entityId: block.entityId,
          rule: issue.rule,
          level: issue.level,
          message: issue.message,
          blockId: block.blockId,
          docLine: block.lineStart + 1,
        })
      }
    }

    put({ entityId: block.entityId, entityType, name: str(payload["name"]), payload, relations }, block)

    // N2 声明式建表：fields[] → 每列一个 SourceField，entityId={表ID}/{列}（01 §7.5）
    if (entityType === "SourceEntity") {
      for (const field of (payload["fields"] as Array<Record<string, unknown>>) ?? []) {
        const column = typeof field["column"] === "string" ? field["column"] : ""
        if (!column) continue
        put({ entityId: `${block.entityId}/${column}`, entityType: "SourceField", payload: field, relations: {} })
      }
    }
  }

  // ② 表格行块：扁平实体
  const rows = tableRows(blocks, lines)
  for (const [block, row] of rows) {
    const entityId = block.entityId ?? row.cells["entityId"] ?? row.cells["table"]
    if (!entityId) continue
    if (localEntities.has(entityId)) continue // 围栏为准
    const entityType = inferTableEntityType(opts.artifact, block.module, row.cells, opts.schemas)
    if (!entityType) continue
    const payload: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(row.cells)) {
      if (key === "entityId") continue
      if (value === "") continue
      setPath(payload, key, coerceScalar(value))
    }
    // 表清单行 → SourceEntity 层码闭合预检（R-L3）
    if (entityType === "SourceEntity" && opts.layerCodes && typeof payload["layerCode"] === "string") {
      if (!opts.layerCodes.includes(payload["layerCode"])) {
        result.violations.push({
          entityId,
          rule: ErrCodes.PC_LAYER_NOT_CLOSED,
          level: "error",
          message: `层码 ${payload["layerCode"]} 未在发布 WarehouseLayer 清单（${opts.layerCodes.join(", ")}）中闭合`,
          blockId: block.blockId,
          docLine: row.row,
        })
      }
    }
    const relations = extractRelations(payload)
    if (Object.keys(relations).length > 0) payload["relations"] = relations
    put({ entityId, entityType, payload, relations }, block, row.row)
  }

  return result
}

function extractRelations(payload: Record<string, unknown>): Record<string, string | string[]> {
  const relations = payload["relations"]
  const out: Record<string, string | string[]> = {}
  if (relations && typeof relations === "object" && !Array.isArray(relations)) {
    for (const [k, v] of Object.entries(relations as Record<string, unknown>)) {
      if (typeof v === "string" || Array.isArray(v)) out[k] = v as string | string[]
    }
    delete payload["relations"]
    return out
  }
  // 内联别名（QualityRule 检测对象 → relations.on）
  if (typeof payload["on"] === "string") {
    out["on"] = payload["on"] as string
    delete payload["on"]
  }
  if (typeof payload["usesCleaning"] === "string") out["usesCleaning"] = payload["usesCleaning"] as string
  if (typeof payload["sliceableBy"] === "string") out["sliceableBy"] = payload["sliceableBy"] as string
  return out
}

function inferTableEntityType(artifact: string, module: string, cells: Record<string, string>, schemas?: ExtractOptions["schemas"]): string | undefined {
  // 按模块推断（01 §6 骨架）
  if (/N1/.test(module) && (cells["layerCode"] || cells["table"])) return "SourceEntity"
  if (/N4/.test(module) && cells["ruleType"]) return "QualityRule"
  if (/N6/.test(module)) {
    if (cells["lineage"] || cells["upstream"] || cells["downstream"]) return "LineageEdge"
    if (cells["task"]) return "DataTask"
    if (cells["deliverable"]) return "DeliveryObject"
    if (cells["acceptance"]) return "AcceptanceItem"
  }
  if (/M4/.test(module) && cells["question"]) return "OpenQuestion"
  if (/M2/.test(module)) return "SourceEntity" // 引用型清单（不创建，调用方按需过滤）
  // schema 中唯一可匹配类型
  if (schemas) {
    const cellKeys = new Set(Object.keys(cells))
    for (const [type, card] of schemas.cards) {
      const props = (card.schema as { properties?: Record<string, unknown> }).properties ?? {}
      const propKeys = new Set(Object.keys(props))
      const hits = [...cellKeys].filter((k) => propKeys.has(k)).length
      if (hits >= Math.max(2, Math.ceil(cellKeys.size / 2))) return type
    }
  }
  return undefined
}

function coerceScalar(value: string): unknown {
  const trimmed = value.replace(/^["']|["']$/g, "")
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed)
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number(trimmed)
  if (/^\[[^\]]*\]$/.test(trimmed)) {
    const inner = trimmed.slice(1, -1).trim()
    return inner === "" ? [] : inner.split(",").map((s) => coerceScalar(s.trim()) as string)
  }
  return trimmed
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

/** 已发布层码清单（.ontology-cache/layers/*.json 的层码索引）。 */
export function loadLayerCodes(ontologyCacheDir: string): string[] | undefined {
  const root = path.dirname(path.resolve(ontologyCacheDir))
  const file = assertSafeWorkspaceFile(root, ".ontology-cache/layers.json")
  if (!fs.existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { layerCodes?: string[] } | string[]
    return Array.isArray(parsed) ? parsed : (parsed.layerCodes ?? undefined)
  } catch {
    return undefined
  }
}

export { ToolFailure, ErrCodes }
