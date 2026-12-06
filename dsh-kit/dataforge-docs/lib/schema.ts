/**
 * Zod object schema → DSH author-facing parameter DSL。
 *
 * DSH 只接受其 JSON Schema 子集；Zod 的 min/max/regex 等校验关键字不能直接
 * 下发。这里把这些约束保留到 description，执行前仍由原 Zod schema 严格
 * parse，因此不会因为模型 schema 简化而跳过业务校验。
 */
import { z } from "zod"

export interface DshSchemaProperty {
  [key: string]: unknown
  type?: string
  description?: string
  required?: true
}

export type DshParameterSpec = Record<string, DshSchemaProperty>

const SUPPORTED_ANNOTATIONS = new Set(["description", "title", "default", "examples"])
const SUPPORTED_KEYS = new Set([
  ...SUPPORTED_ANNOTATIONS,
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "oneOf",
  "enum",
  "const",
])

function constraintDescription(schema: Record<string, unknown>): string | undefined {
  const constraints: string[] = []
  for (const [key, value] of Object.entries(schema)) {
    if (SUPPORTED_KEYS.has(key) || key === "$schema") continue
    if (value === undefined) continue
    constraints.push(`${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
  }
  if (constraints.length === 0) return undefined
  return `Validation constraints (authoritative at execution): ${constraints.join(", ")}`
}

function convertNode(raw: unknown, path: string, mode: "dsl" | "raw" = "dsl"): Record<string, unknown> {
  if (raw === true || raw === undefined || (raw && typeof raw === "object" && Object.keys(raw as object).length === 0)) {
    // DSH 参数节点同样不接受 type:'json'；任意 JSON 用不带类型的注解节点。
    return {}
  }
  if (raw === false) throw new Error(`E_DSH_SCHEMA_UNSUPPORTED: false schema at ${path}`)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`E_DSH_SCHEMA_UNSUPPORTED: invalid node at ${path}`)
  }
  const source = raw as Record<string, unknown>
  if (source.$ref !== undefined || source.$defs !== undefined || source.definitions !== undefined) {
    throw new Error(`E_DSH_SCHEMA_UNSUPPORTED: recursive/reference schema at ${path}; inline it before DSH registration`)
  }

  const description = [typeof source.description === "string" ? source.description : "", constraintDescription(source)]
    .filter(Boolean)
    .join("\n")
  const base: Record<string, unknown> = {}
  if (description) base.description = description
  for (const key of ["title", "default", "examples"] as const) {
    if (source[key] !== undefined) base[key] = source[key]
  }

  if (Array.isArray(source.oneOf)) {
    return { ...base, oneOf: source.oneOf.map((branch, index) => convertNode(branch, `${path}.oneOf[${index}]`, mode)) }
  }

  let type = source.type
  if (Array.isArray(type)) {
    return {
      ...base,
      oneOf: type.map((entry) => convertNode({ ...source, type: entry }, `${path}.type[]`, mode)),
    }
  }

  // z.record / dictionary: arbitrary object keys cannot be represented by a
  // fixed property map. Keep it as JSON and let Zod perform the exact parse.
  if (type === "object" && source.properties === undefined) {
    if (source.additionalProperties !== undefined) return { ...base }
    return { ...base, type: "object", properties: {}, additionalProperties: true }
  }
  if (type === "object") {
    const properties = source.properties as Record<string, unknown> | undefined
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
      throw new Error(`E_DSH_SCHEMA_UNSUPPORTED: object properties missing at ${path}`)
    }
    const required = new Set(Array.isArray(source.required) ? source.required.map(String) : [])
    const converted: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(properties)) {
      const property = convertNode(value, `${path}.${key}`, mode)
      if (required.has(key) && mode === "dsl") property.required = true
      converted[key] = property
    }
    return {
      ...base,
      type: "object",
      additionalProperties: true,
      properties: converted,
      ...(mode === "raw" && required.size > 0 ? { required: [...required] } : {}),
    }
  }
  if (type === "array") {
    return {
      ...base,
      type: "array",
      ...(source.items !== undefined ? { items: convertNode(source.items, `${path}.items`, mode) } : {}),
    }
  }
  if (type === "string" || type === "number" || type === "integer" || type === "boolean" || type === "null") {
    const out: Record<string, unknown> = { ...base, type }
    if (Array.isArray(source.enum)) out.enum = source.enum
    if (source.const !== undefined) out.const = source.const
    return out
  }
  if (type === undefined) return { ...base }
  throw new Error(`E_DSH_SCHEMA_UNSUPPORTED: type=${String(type)} at ${path}`)
}

/** 转换 z.object 的字段映射；根 required 通过每个字段的 required:true 表达。 */
export function zodToDshParameters(schema: z.ZodType): DshParameterSpec {
  const json = z.toJSONSchema(schema, { target: "draft-07", io: "input" }) as Record<string, unknown>
  if (json.$ref !== undefined || json.$defs !== undefined) {
    throw new Error("E_DSH_SCHEMA_UNSUPPORTED: root schema contains $ref/$defs")
  }
  if (json.type !== "object" || !json.properties || typeof json.properties !== "object") {
    throw new Error("E_DSH_SCHEMA_UNSUPPORTED: DSH tools require a z.object root schema")
  }
  const required = new Set(Array.isArray(json.required) ? json.required.map(String) : [])
  const out: DshParameterSpec = {}
  for (const [key, value] of Object.entries(json.properties as Record<string, unknown>)) {
    const property = convertNode(value, key) as DshSchemaProperty
    if (required.has(key)) property.required = true
    out[key] = property
  }
  return out
}

/** 原始 ToolDefinition 的完整 object-root JSON Schema（标准 required 数组）。 */
export function zodToDshJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-07", io: "input" }) as Record<string, unknown>
  return convertNode(json, "parameters", "raw")
}

/** 执行前的权威校验；返回规范化后的值（Zod 默认值、strip 等）。 */
export function parseWithZod<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 12)
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ")
    throw new Error(`E_DSH_ARGS_INVALID: ${issues}`)
  }
  return parsed.data
}
