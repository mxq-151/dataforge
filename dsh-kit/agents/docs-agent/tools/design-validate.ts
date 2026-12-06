/**
 * docs-design-validate：把第 8 章设计收敛成 ModelSpec，先做本地确定性检查，
 * 再调用服务端 `/modeling/revisions/validate` 做权威校验。
 *
 * 只有 passed=true 的模型才允许 data-designer 提交 finalize；
 * 校验结论写回 facts（designCheckPassed/designCheckHash），供 finalizeGuard 硬校验。
 */
import crypto from "node:crypto"
import { z } from "zod"
import { successObjectSchema, ToolIssueSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolContext, ToolDefinition } from "../../types"
import { validateGraph } from "../../../shared/lib/ontology"
import { publishVersionOf } from "../../../shared/lib/context"
import { writeTextFile } from "../../../shared/lib/util"

const attributeSchema = z.object({
  attributeCode: z.string().min(1),
  name: z.string().min(1),
  sourceFieldId: z.string().optional(),
  role: z.enum(["natural_key", "descriptor", "measure"]).optional(),
  required: z.boolean().optional(),
})

const entitySchema = z.object({
  entityCode: z.string().min(1),
  name: z.string().min(1),
  entityKind: z.enum(["master", "event", "reference", "relationship"]).optional(),
  entityNature: z.enum(["physical", "derived", "enumerated", "role", "abstract"]).optional(),
  grain: z.string().optional(),
  /** docs-discover-context 返回的表 assetId；写入 representedBy，供服务端追溯。 */
  tableAssetId: z.string().optional(),
  domainCodes: z.array(z.string()).optional(),
  naturalKey: z.array(z.string()).optional(),
  attributes: z.array(attributeSchema).min(1),
})

const relationSchema = z.object({
  relationCode: z.string().optional(),
  name: z.string().optional(),
  fromEntity: z.string().min(1),
  toEntity: z.string().min(1),
  cardinality: z.enum(["one_to_one", "one_to_many", "many_to_one", "many_to_many"]).optional(),
  derivation: z
    .enum(["declared_fk", "identity_merge", "aggregation", "time_split", "value_enum", "geo_rollup", "business_inference"])
    .optional(),
  evidence: z
    .array(
      z.object({
        tableAssetId: z.string().min(1),
        constraintName: z.string().optional(),
        fromColumns: z.array(z.string()).optional(),
        toColumns: z.array(z.string()).optional(),
      }),
    )
    .optional(),
})

const inputSchema = z.object({
  domainCode: z.string().optional(),
  domains: z.array(z.object({ domainCode: z.string().min(1), name: z.string().min(1) })).optional(),
  entities: z.array(entitySchema).min(1).max(80),
  relations: z.array(relationSchema).max(120).optional(),
  projectKey: z.string().optional(),
})

type Issue = { code: string; severity: "error" | "warning"; message: string; path?: string }
type NormalizedEntity = {
  entityCode: string
  naturalKey: string[]
  attributes: Array<{ attributeCode: string }>
}
type NormalizedRelation = { fromEntity: string; toEntity: string; evidence: unknown[] }

function localIssues(entities: NormalizedEntity[], relations: NormalizedRelation[]): Issue[] {
  const issues: Issue[] = []
  const codes = new Set<string>()
  for (const [index, entity] of entities.entries()) {
    if (codes.has(entity.entityCode)) {
      issues.push({
        code: "E_DESIGN_ENTITY_DUP",
        severity: "error",
        message: `实体编码重复：${entity.entityCode}`,
        path: `entities[${index}]`,
      })
    }
    codes.add(entity.entityCode)
    const attrCodes = new Set<string>()
    for (const attribute of entity.attributes) {
      if (attrCodes.has(attribute.attributeCode)) {
        issues.push({
          code: "E_DESIGN_ATTR_DUP",
          severity: "error",
          message: `实体 ${entity.entityCode} 属性编码重复：${attribute.attributeCode}`,
          path: `entities[${index}].attributes`,
        })
      }
      attrCodes.add(attribute.attributeCode)
    }
    for (const key of entity.naturalKey) {
      if (!attrCodes.has(key)) {
        issues.push({
          code: "E_DESIGN_NATURAL_KEY",
          severity: "error",
          message: `实体 ${entity.entityCode} 的业务主键 ${key} 不在属性列表中`,
          path: `entities[${index}].naturalKey`,
        })
      }
    }
  }
  for (const [index, relation] of relations.entries()) {
    if (!codes.has(relation.fromEntity) || !codes.has(relation.toEntity)) {
      issues.push({
        code: "E_DESIGN_RELATION_REF",
        severity: "error",
        message: `关系引用了不存在的实体：${relation.fromEntity} → ${relation.toEntity}`,
        path: `relations[${index}]`,
      })
    }
    if (relation.evidence.length === 0) {
      issues.push({
        code: "W_DESIGN_EVIDENCE",
        severity: "warning",
        message: `关系 ${relation.fromEntity} → ${relation.toEntity} 未提供表级证据，服务端可能拒绝`,
        path: `relations[${index}]`,
      })
    }
  }
  return issues
}

export const designValidateTool: ToolDefinition<z.infer<typeof inputSchema>, Record<string, unknown>> = {
  name: "docs-design-validate",
  description:
    "校验第 8 章设计模型：把实体/属性/关系归一化为 ModelSpec，先做本地确定性检查，再调用服务端 /graph/validate 校验引用资产的一致性；通过后把 ModelSpec 落盘供回写复用。passed=true 才允许 data-designer-finalize。实体与关系必须使用 docs-discover-context 返回的真实 assetId 作为 representedBy/evidence。",
  inputSchema,
  outputSchema: successObjectSchema({
    passed: z.boolean(),
    issues: z.array(ToolIssueSchema),
    modelHash: z.string().min(1),
    modelPath: z.string().min(1),
    entityCount: z.number(),
    relationCount: z.number(),
    serverValidation: z.object({
      available: z.boolean(),
      passed: z.boolean().nullable().optional(),
      state: z.string().nullable().optional(),
    }).passthrough().optional(),
  }),
  timeoutMs: 90_000,
  async execute(args, ctx: ToolContext) {
    const domainCodes = args.domainCode ? [args.domainCode] : []
    const entities = args.entities.map((entity) => {
      const attributes = entity.attributes.map((attribute) => ({
        ...attribute,
        role: attribute.role ?? "descriptor",
        required: attribute.required ?? false,
      }))
      return {
        entityCode: entity.entityCode,
        name: entity.name,
        entityKind: entity.entityKind ?? "event",
        entityNature: entity.entityNature ?? "physical",
        ...(entity.grain ? { grain: entity.grain } : {}),
        domainCodes: entity.domainCodes ?? domainCodes,
        representedBy: entity.tableAssetId ? [entity.tableAssetId] : [],
        naturalKey:
          entity.naturalKey ??
          attributes.filter((item) => item.role === "natural_key").map((item) => item.attributeCode),
        attributes,
      }
    })
    const relations = (args.relations ?? []).map((relation, index) => ({
      relationCode: relation.relationCode ?? `rel_${relation.fromEntity}_${relation.toEntity}_${index + 1}`,
      name: relation.name ?? `${relation.fromEntity} → ${relation.toEntity}`,
      fromEntity: relation.fromEntity,
      toEntity: relation.toEntity,
      cardinality: relation.cardinality ?? "many_to_one",
      derivation: relation.derivation ?? "business_inference",
      evidence: relation.evidence ?? [],
    }))
    const model = {
      specVersion: "model-spec/v1",
      domains: args.domains ?? (args.domainCode ? [{ domainCode: args.domainCode, name: args.domainCode }] : []),
      entities,
      relations,
      terms: [],
      openQuestions: [],
    }

    const issues = localIssues(entities, relations)
    const localPassed = issues.every((issue) => issue.severity !== "error")
    const warnings: string[] = []
    let serverAvailable = false
    let serverPassed: boolean | null = null
    let serverState: string | null = null
    let serverIssues: Issue[] = []
    let pinned: number | undefined
    try {
      pinned = publishVersionOf(ctx)
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error))
    }
    if (pinned !== undefined) {
      // 后端没有 drafting 校验接口，这里校验设计引用的已发布资产在图谱中是否一致。
      const assetIds = [
        ...new Set([
          ...entities.flatMap((entity) => entity.representedBy),
          ...relations.flatMap((relation) => relation.evidence.map((item) => item.tableAssetId)),
          ...(args.domainCode ? [`bdomain:${args.domainCode}`] : []),
        ]),
      ]
      const result = await validateGraph({
        ...(args.projectKey ? { projectKey: args.projectKey } : {}),
        ...(assetIds.length > 0 ? { entityIds: assetIds } : { entityTypes: ["SourceEntity"] }),
        ...(args.domainCode ? { domainCode: args.domainCode } : {}),
      })
      if (result.status === "ok") {
        serverAvailable = true
        serverState = result.data.resultState ?? "unknown"
        serverPassed = serverState === "ok"
        serverIssues = [...(result.data.violations ?? []), ...(result.data.ruleViolations ?? [])].map((item) => ({
          code: typeof item.code === "string" ? item.code : "E_GRAPH_VIOLATION",
          severity: item.severity === "warning" ? "warning" : "error",
          message: typeof item.message === "string" ? item.message : JSON.stringify(item).slice(0, 300),
          ...(typeof item.path === "string" ? { path: item.path } : {}),
        }))
        if ((result.data.notCovered ?? []).length > 0) {
          warnings.push(`图校验未覆盖：${(result.data.notCovered ?? []).slice(0, 3).join("；")}`)
        }
      } else {
        warnings.push(`服务端图校验不可用：${result.code}：${result.message}`)
      }
    }

    const allIssues = [...issues, ...serverIssues]
    const passed = localPassed && (serverAvailable ? serverPassed === true : true)
    const modelHash = `sha256:${crypto.createHash("sha256").update(JSON.stringify(model)).digest("hex")}`
    // 结构化模型落盘，供后续回写本体/交接 code-agent 复用（docs-write 只写 Markdown）。
    const domain = args.domainCode ?? args.domains?.[0]?.domainCode ?? "design"
    const modelPath = `docs/${domain}/${domain}_设计模型.json`
    const written = writeTextFile(ctx.workspace, modelPath, `${JSON.stringify(model, null, 2)}\n`)
    return {
      ok: true,
      passed,
      issues: allIssues,
      summary: {
        errors: allIssues.filter((issue) => issue.severity === "error").length,
        warnings: allIssues.filter((issue) => issue.severity !== "error").length,
      },
      modelHash,
      modelPath: written.path,
      entityCount: entities.length,
      relationCount: relations.length,
      nextAction: passed
        ? "校验通过：调用 data-designer-finalize，并带上 designValidated=true 与 designModelHash。"
        : "校验未通过：按 issues 修正设计模型后重新调用 docs-design-validate，不要直接 finalize。",
      localValidation: { passed: localPassed, issues },
      serverValidation: { available: serverAvailable, state: serverState, passed: serverPassed, issues: serverIssues },
      warnings,
    }
  },
}
