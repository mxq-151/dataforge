/** Schema 同步器（00 §6.3）：release 词表/constraints → 每 entityType JSON Schema。
 *
 * 产出物：
 * - `struct_draft` 参数 schema（生成即合法）；
 * - 协议管线的校验 schema；
 * - 文档模板字段卡片（摘要注入用）。
 *
 * release 的 constraints 形状以真实后端为准（探测修正），编译器对缺失宽容：
 * 词表缺失时按「开放对象 + relations 数组」降级，本地规则（formula/引用）在协议层兜底。
 */
import fs from "node:fs"
import path from "node:path"
import { canonicalJson } from "../vds/fingerprint"
import { atomicWriteFileSync } from "../../shared/atomic-file"
import { assertSafeWorkspaceDirectory, assertSafeWorkspaceFile } from "../../shared/workspace-paths"
import type { SchemaEntityClassVO, SchemaReleaseVO } from "./client"

export interface EntitySchemaCard {
  entityType: string
  label?: string
  schema: Record<string, unknown>
  /** 模板/注入用字段卡片（≤2K tok）。 */
  summary: string
  relations: string[]
}

export interface CompiledSchemaSet {
  releaseVersion: string
  checksum?: string | null
  cards: Map<string, EntitySchemaCard>
  /** 关系 domain/range 检查表（本地引用完整性用）。 */
  relationTable: Map<string, { domains: string[]; range?: string; multiValued: boolean }>
  /** 词表枚举（engines/layers/metricUnits…）。 */
  vocabularies: Record<string, unknown>
}

/** Metric.computation oneOf（镜像 R-M1/M2/M3，00 §6.3）。 */
function computationOneOf(): Record<string, unknown> {
  const operand = {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["agg", "derived", "raw"] },
      fn: { type: "string" },
      fromField: { type: "array", items: { type: "string" }, minItems: 1 },
      derivedFrom: { type: "array", items: { type: "string" }, minItems: 1 },
      filter: { type: "string" },
      args: { type: "object" },
    },
  }
  return {
    oneOf: [
      {
        type: "object",
        properties: { kind: { const: "agg" }, fn: { type: "string" }, fromField: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 1 } },
        required: ["kind", "fn", "fromField"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { kind: { const: "derived" }, derivedFrom: { type: "array", items: { type: "string" }, minItems: 1 } },
        required: ["kind", "derivedFrom"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { const: "expr" },
          formula: { type: "string" },
          operands: { type: "object", additionalProperties: operand },
          nullHandling: { type: "string" },
          joinPath: { type: "object" },
        },
        required: ["kind", "formula", "operands"],
        additionalProperties: false,
      },
    ],
  }
}

/** 从 constraints（后端结构未知，宽容解析）抽取某实体的 required/enum 线索。 */
function constraintsFor(constraints: unknown, entityType: string): { required: string[]; properties: Record<string, unknown> } {
  const required: string[] = []
  const properties: Record<string, unknown> = {}
  if (!constraints || typeof constraints !== "object") return { required, properties }
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(visit)
      return
    }
    if (!node || typeof node !== "object") return
    const rec = node as Record<string, unknown>
    const owner = rec["entityType"] ?? rec["entityClass"] ?? rec["for"]
    if ((typeof owner === "string" && owner === entityType) || rec[entityType] !== undefined) {
      const req = rec["required"]
      if (Array.isArray(req)) required.push(...req.filter((r): r is string => typeof r === "string"))
      const props = rec["properties"] ?? rec[entityType]
      if (props && typeof props === "object" && !Array.isArray(props)) Object.assign(properties, props)
    }
    for (const v of Object.values(rec)) visit(v)
  }
  visit(constraints)
  return { required, properties }
}

export function compileSchemas(release: SchemaReleaseVO): CompiledSchemaSet {
  const cards = new Map<string, EntitySchemaCard>()
  const relationTable = new Map<string, { domains: string[]; range?: string; multiValued: boolean }>()

  const classes: SchemaEntityClassVO[] = release.vocabulary?.entityClasses ?? []
  for (const rel of release.vocabulary?.relations ?? []) {
    relationTable.set(rel.name, { domains: rel.domains ?? (rel.domain ? [rel.domain] : []), range: rel.range, multiValued: rel.multiValued ?? true })
  }

  for (const cls of classes) {
    const { required, properties } = constraintsFor(release.constraints, cls.name)
    const schema: Record<string, unknown> = {
      type: "object",
      properties: {
        ...properties,
        computation: cls.name === "Metric" ? computationOneOf() : (properties["computation"] ?? { type: "object" }),
      },
      required: [...new Set(required)],
      // constraints 提供了属性清单才闭合；否则开放（本地语义规则兜底）
      additionalProperties: Object.keys(properties).length === 0,
    }
    const relations: string[] = cls.relations ?? [...relationTable.entries()].filter(([, r]) => r.domains.includes(cls.name)).map(([name]) => name)
    const relationProps: Record<string, unknown> = {}
    for (const name of relations) {
      const rel = relationTable.get(name)
      relationProps[name] = rel?.multiValued === false ? { type: "string" } : { type: "array", items: { type: "string" }, minItems: 1 }
    }
    if (relations.length > 0) {
      ;(schema.properties as Record<string, unknown>)["relations"] = { type: "object", properties: relationProps, additionalProperties: false }
    }
    const summaryLines = [`- ${cls.name}${cls.label ? `（${cls.label}）` : ""}`]
    for (const key of [...Object.keys(properties), ...(cls.name === "Metric" ? ["computation"] : [])]) {
      summaryLines.push(`  - ${key}`)
    }
    if (relations.length > 0) summaryLines.push(`  - relations: ${relations.join(", ")}`)
    cards.set(cls.name, { entityType: cls.name, label: cls.label, schema, summary: summaryLines.join("\n"), relations })
  }

  return {
    releaseVersion: release.releaseVersion,
    checksum: release.checksumSha256 ?? null,
    cards,
    relationTable,
    vocabularies: (release.vocabulary?.vocabularies as Record<string, unknown>) ?? {},
  }
}

/** `.schema-cache/` 持久化：{releaseVersion}/{schema.json}。 */
export function persistSchemas(schemaCacheDir: string, compiled: CompiledSchemaSet): string {
  const root = path.dirname(path.resolve(schemaCacheDir))
  assertSafeWorkspaceDirectory(root, ".schema-cache")
  const versionDir = compiled.releaseVersion.replace(/[^\w.-]/g, "_")
  const dir = path.join(schemaCacheDir, versionDir)
  fs.mkdirSync(dir, { recursive: true })
  assertSafeWorkspaceDirectory(root, `.schema-cache/${versionDir}`)
  const file = assertSafeWorkspaceFile(root, `.schema-cache/${versionDir}/schema.json`)
  const payload = {
    releaseVersion: compiled.releaseVersion,
    checksum: compiled.checksum,
    cards: Object.fromEntries([...compiled.cards.entries()].map(([k, v]) => [k, { entityType: v.entityType, label: v.label, schema: v.schema, summary: v.summary, relations: v.relations }])),
    relationTable: Object.fromEntries(compiled.relationTable),
    vocabularies: compiled.vocabularies,
  }
  atomicWriteFileSync(file, JSON.stringify(payload, null, 2), 0o600)
  // current 指针（原子替换）
  const current = path.join(schemaCacheDir, "current.json")
  atomicWriteFileSync(current, JSON.stringify({ releaseVersion: compiled.releaseVersion, digest: canonicalJson(payload).slice(0, 71) }), 0o600)
  return dir
}

export function loadSchemas(schemaCacheDir: string): CompiledSchemaSet | undefined {
  const root = path.dirname(path.resolve(schemaCacheDir))
  const current = assertSafeWorkspaceFile(root, ".schema-cache/current.json")
  if (!fs.existsSync(current)) return undefined
  const { releaseVersion } = JSON.parse(fs.readFileSync(current, "utf8")) as { releaseVersion: string }
  const versionDir = releaseVersion.replace(/[^\w.-]/g, "_")
  assertSafeWorkspaceDirectory(root, `.schema-cache/${versionDir}`)
  const file = assertSafeWorkspaceFile(root, `.schema-cache/${versionDir}/schema.json`)
  if (!fs.existsSync(file)) return undefined
  const payload = JSON.parse(fs.readFileSync(file, "utf8")) as {
    releaseVersion: string
    checksum?: string | null
    cards: Record<string, Omit<EntitySchemaCard, "schema"> & { schema: Record<string, unknown> }>
    relationTable: Record<string, { domains: string[]; range?: string; multiValued: boolean }>
    vocabularies: Record<string, unknown>
  }
  return {
    releaseVersion: payload.releaseVersion,
    checksum: payload.checksum,
    cards: new Map(Object.entries(payload.cards).map(([k, v]) => [k, v as EntitySchemaCard])),
    relationTable: new Map(Object.entries(payload.relationTable)),
    vocabularies: payload.vocabularies,
  }
}
