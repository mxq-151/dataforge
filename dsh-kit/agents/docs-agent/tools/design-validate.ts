/**
 * docs-design-validate：把第 8 章设计收敛成 ModelSpec，先做本地确定性检查，
 * 再做两层服务端校验：
 * 1. modelSpecValidation —— POST /modeling/revisions/validate 权威校验 ModelSpec 本身
 *    （后端未实现时返回 not_implemented，明确降级为本地检查，不伪装成校验通过）；
 * 2. serverValidation —— POST /graph/validation 校验模型引用的已发布资产在图谱中一致
 *    （这是「引用资产健康度」，不是对新模型的校验，scope 字段显式标注）。
 *
 * 只有 passed=true 的模型才允许 data-designer 提交 finalize；
 * 校验结论写回 facts（designCheckPassed/designCheckHash/designModelPath），供 finalizeGuard 硬校验。
 * modelHash 是落盘 JSON 文件内容的 sha256——finalize/父状态可按 designModelPath 重算比对。
 */
import { createHash } from "node:crypto"
import { z } from "zod"
import { successObjectSchema, ToolIssueSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolContext, ToolDefinition } from "../../types"
import { validateGraph, validateModelingRevision } from "../../../shared/lib/ontology"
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
    "校验第 8 章设计模型：把实体/属性/关系归一化为 ModelSpec，执行本地检查，并调用 /modeling/revisions/validate 权威校验模型本身；接口不可用、网络失败或模型不通过均阻断定稿。/graph/validate 仅作为 referenced-assets 引用资产健康度证据，不能替代 ModelSpec。passed=true 且 modelSpecValidation.passed=true 才允许 data-designer-finalize。modelHash 是落盘模型 JSON 的内容哈希，finalize 与父状态会按 modelPath 重算比对。",
  inputSchema,
  outputSchema: successObjectSchema({
    passed: z.boolean(),
    issues: z.array(ToolIssueSchema),
    modelHash: z.string().min(1),
    modelPath: z.string().min(1),
    entityCount: z.number(),
    relationCount: z.number(),
    modelSpecValidation: z.object({
      available: z.boolean(),
      passed: z.boolean().nullable().optional(),
      degraded: z.boolean().optional(),
    }).passthrough().optional(),
    serverValidation: z.object({
      available: z.boolean(),
      passed: z.boolean().nullable().optional(),
      state: z.string().nullable().optional(),
      scope: z.string().optional(),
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
    let modelSpecAvailable = false
    let modelSpecPassed: boolean | null = null
    let modelSpecIssues: Issue[] = []
    let modelSpecState: string | null = null
    let modelSpecMessage: string | null = null
    let specResult: Awaited<ReturnType<typeof validateModelingRevision>> | null = null
    let pinned: number | undefined
    try {
      pinned = publishVersionOf(ctx)
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error))
    }
    if (pinned === undefined) {
      modelSpecState = "unavailable"
      modelSpecMessage = "当前 run 未钉定可用发布版本，无法执行 ModelSpec 权威校验；设计定稿已阻断"
      modelSpecIssues.push({ code: "E_MODEL_SPEC_UNAVAILABLE", severity: "error", message: modelSpecMessage })
      warnings.push(modelSpecMessage)
    }
    if (pinned !== undefined) {
      // 权威通道：服务端校验 ModelSpec 本身。接口不可用与业务不通过都阻断，
      // 防止把“没有执行权威校验”解释成“校验通过”。
      specResult = await validateModelingRevision({
        ...(args.projectKey ? { projectKey: args.projectKey } : {}),
        model,
      })
      if (specResult.status === "ok" && specResult.data?.ok === true) {
        modelSpecAvailable = true
        modelSpecPassed = true
        modelSpecState = "ok"
        modelSpecIssues = (specResult.data.issues ?? []).map((item) => ({
          code: typeof item.code === "string" ? item.code : "E_MODEL_SPEC",
          severity: item.severity === "warning" ? "warning" : "error",
          message: String(item.message ?? "").slice(0, 300),
          ...(typeof item.path === "string" ? { path: item.path } : {}),
        }))
      } else {
        const businessRejected = specResult.status === "ok" && specResult.data?.ok === false
        modelSpecState = businessRejected ? "failed" : "unavailable"
        modelSpecPassed = false
        if (businessRejected) {
          modelSpecIssues = (specResult.data.issues ?? []).map((item) => ({
            code: typeof item.code === "string" ? item.code : "E_MODEL_SPEC",
            severity: item.severity === "warning" ? "warning" : "error",
            message: String(item.message ?? "").slice(0, 300),
            ...(typeof item.path === "string" ? { path: item.path } : {}),
          }))
          if (!modelSpecIssues.some((issue) => issue.severity === "error")) {
            modelSpecIssues.push({ code: "E_MODEL_SPEC_REJECTED", severity: "error", message: "服务端 ModelSpec 校验未通过" })
          }
        } else {
          modelSpecMessage = specResult.status === "ok"
            ? "服务端 ModelSpec 响应缺少明确 ok=true 校验结论，不能视为通过"
            : `服务端 ModelSpec 权威校验不可用或失败（${specResult.code ?? specResult.status}）：${specResult.message}`
          modelSpecIssues.push({
            code: "E_MODEL_SPEC_UNAVAILABLE",
            severity: "error",
            message: `${modelSpecMessage}；设计定稿已阻断，请恢复接口后重新校验`,
          })
          warnings.push(modelSpecMessage)
        }
      }

      // 引用资产一致性：校验设计引用的已发布资产在图谱中是否存在/一致（不是对新模型的校验）。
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

    const allIssues = [...issues, ...modelSpecIssues, ...serverIssues]
    // 没有钉定发布版或没有拿到 ModelSpec 通过回执时同样不得放行。
    const modelSpecOk = modelSpecAvailable && modelSpecPassed === true
    const passed = localPassed && modelSpecOk && (serverAvailable ? serverPassed === true : true)
    // 结构化模型落盘，供后续回写本体/交接 code-agent 复用（docs-write 只写 Markdown）。
    // modelHash = 落盘文件内容的 sha256：finalize/父状态可按 designModelPath 重算比对，
    // 防止“校验的是 A 模型、提交的是 B 模型”。
    const domain = args.domainCode ?? args.domains?.[0]?.domainCode ?? "design"
    const modelPath = `docs/${domain}/${domain}_设计模型.json`
    const modelContent = `${JSON.stringify(model, null, 2)}\n`
    const written = writeTextFile(ctx.workspace, modelPath, modelContent)
    const modelHash = `sha256:${sha256Text(modelContent)}`
    const serverModelHash = specResult?.status === "ok" ? specResult.data.modelHash : null
    if (serverModelHash && normalizeServerHash(serverModelHash) !== modelHash) {
      modelSpecAvailable = true
      modelSpecPassed = false
      modelSpecState = "hash-mismatch"
      modelSpecIssues.push({
        code: "E_MODEL_SPEC_HASH_MISMATCH",
        severity: "error",
        message: "服务端 ModelSpec 回执 hash 与本次落盘模型不一致，不能作为同一模型的校验证据",
      })
    }
    // validationId 必须来自服务端；后端未提供时用“服务端响应+模型 hash”的
    // 确定性回执摘要，绝不使用本地时间伪造服务端执行 ID。
    const serverReceiptId = specResult?.status === "ok"
      ? (specResult.data as { validationId?: unknown; revisionId?: unknown }).validationId ??
        (specResult.data as { revisionId?: unknown }).revisionId
      : undefined
    const validationId = modelSpecPassed === true
      ? String(serverReceiptId ?? `model-spec-ok:${modelHash}`)
      : ""
    const finalPassed = passed && modelSpecPassed === true &&
      !modelSpecIssues.some((issue) => issue.severity === "error")
    return {
      ok: true,
      passed: finalPassed,
      issues: allIssues,
      summary: {
        errors: allIssues.filter((issue) => issue.severity === "error").length,
        warnings: allIssues.filter((issue) => issue.severity !== "error").length,
      },
      modelHash,
      modelPath: written.path,
      validationId,
      entityCount: entities.length,
      relationCount: relations.length,
      nextAction: finalPassed
        ? "校验通过：调用 data-designer-finalize，并带上 designValidated=true 与 designModelHash。"
        : "校验未通过：按 issues 修正设计模型后重新调用 docs-design-validate，不要直接 finalize。",
      localValidation: { passed: localPassed, issues },
      modelSpecValidation: {
        available: modelSpecAvailable,
        passed: modelSpecAvailable ? modelSpecPassed : false,
        state: modelSpecState,
        validationId,
        modelHash,
        serverModelHash,
        ...(modelSpecMessage ? { message: modelSpecMessage } : {}),
        ...(modelSpecAvailable ? { issues: modelSpecIssues } : {}),
      },
      referencedAssetValidation: {
        available: serverAvailable,
        state: serverState,
        passed: serverPassed,
        scope: "referenced-assets",
        issues: serverIssues,
      },
      // 兼容旧消费者；语义同样明确限定为引用资产，不是新模型校验。
      serverValidation: { available: serverAvailable, state: serverState, passed: serverPassed, scope: "referenced-assets", issues: serverIssues },
      warnings,
    }
  },
}

function sha256Text(text: string): string {
  // 与 shared/lib/util 的 sha256 一致；这里独立引用避免额外依赖环。
  return createHash("sha256").update(text).digest("hex")
}

function normalizeServerHash(value: unknown): string {
  return typeof value === "string" ? value.replace(/^sha256:/, "") : ""
}
