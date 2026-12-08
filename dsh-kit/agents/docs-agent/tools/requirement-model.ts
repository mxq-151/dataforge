/**
 * docs-requirement-model：结构化需求条目的校验、显式重建与 upsert。
 *
 * 只有 rebuild 可以从旧 Markdown 提取初始模型；运行时读取/定稿/code/submit
 * 不存在隐式 Markdown→JSON 回退。所有写操作都会重新投影并绑定 documentHash。
 */
import fs from "node:fs"
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { successObjectSchema, ToolIssueSchema } from "../../../shared/lib/tool-output-contract"
import { toolFail } from "../../../shared/lib/http"
import { readTextFile, writeTextFile } from "../../../shared/lib/util"
import {
  REQUIREMENT_MODEL_SCHEMA_VERSION,
  createDocumentFromRequirementModel,
  projectRequirementModel,
  requirementModelItemSchema,
  requirementModelSchema,
  verifyRequirementModel,
  type RequirementCollection,
  type RequirementModel,
  type RequirementModelItem,
} from "../../../../theia-ext/src/common/requirement-model"
import { buildRequirementModelFromLegacyMarkdown } from "../../../../theia-ext/src/common/requirement-model/legacy-markdown-import"
import { preflightRequirementModel } from "../lib/requirement-preflight"
import {
  itemContentHash,
  loadVerifiedRequirementModel,
  modelPathForDocument,
  normalizeRequirementModel,
  readRequirementModel,
  sha256Text,
  writeRequirementModel,
} from "../../../shared/requirement-model/store"
import { validateDocument } from "./validate"
import { assertDocumentPath } from "./write"

const collectionEnum = z.enum([
  "indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects",
])

const itemInput = requirementModelItemSchema

const inputSchema = z.object({
  operation: z.enum(["validate", "rebuild", "upsert"]),
  docPath: z.string().min(1),
  domain: z.string().optional(),
  collection: collectionEnum.optional(),
  items: z.array(itemInput).optional(),
  /** 同一批提交多个集合，避免初稿只有部分章节时被空规则门禁阻断。 */
  changes: z.array(z.object({
    collection: collectionEnum,
    items: z.array(itemInput).min(1),
  })).optional(),
  openQuestions: z.array(z.object({
    code: z.string(), question: z.string(), category: z.string().optional(),
    blocking: z.boolean().optional(), status: z.string().optional(), affects: z.array(z.string()).optional(),
  })).optional(),
  /** rebuild 时允许先保存未通过记录预检的草稿，供模型按 issues 修复；仍需通过结构校验。 */
  draft: z.boolean().optional(),
})

function issueResult(issues: Array<{ code: string; message: string; [key: string]: unknown }>) {
  return issues.map((issue) => ({ severity: "error" as const, ...issue }))
}

function mergeItems(
  current: RequirementModelItem[],
  incoming: RequirementModelItem[],
): RequirementModelItem[] {
  const byCode = new Map(current.map((item) => [item.code.toUpperCase(), item]))
  for (const item of incoming) {
    const key = item.code.toUpperCase()
    const previous = byCode.get(key)
    byCode.set(key, {
      ...previous,
      ...item,
      fields: { ...previous?.fields, ...item.fields },
      ...(previous?.assetId && !item.assetId ? { assetId: previous.assetId } : {}),
      ...(previous?.proposedId && !item.proposedId ? { proposedId: previous.proposedId } : {}),
      contentHash: itemContentHash({ ...previous, ...item }),
    })
  }
  return [...byCode.values()]
}

export const requirementModelTool: ToolDefinition<z.infer<typeof inputSchema>, Record<string, unknown>> = {
  name: "docs-requirement-model",
  description:
    "结构化维护需求事实模型。validate 校验当前模型与 Markdown 绑定；rebuild 仅用于显式整理旧草稿（不会自动补造 assetId/proposedId）；upsert 按稳定 code 追加/更新指标、清洗、质检、验收或交付条目并重新投影。写操作会执行固定 9 章与需求记录预检，返回 modelPath/docHash/issues。禁止绕过该工具直接修改第 5/6/7/9 章托管表格。",
  inputSchema,
  outputSchema: successObjectSchema({
    ok: z.boolean().optional(),
    passed: z.boolean(),
    operation: z.string(),
    modelPath: z.string(),
    docHash: z.string().optional(),
    modelHash: z.string().optional(),
    counts: z.record(z.string(), z.number()).optional(),
    issues: z.array(ToolIssueSchema),
  }),
  maxResultBytes: 256 * 1024,
  maxResultChars: 128_000,
  async execute(args, ctx) {
    const docPath = assertDocumentPath(args.docPath)
    const modelPath = modelPathForDocument(docPath)
    let baseDocument = ""
    try {
      baseDocument = readTextFile(ctx.workspace, docPath)
    } catch {
      if (args.operation !== "rebuild") {
        return toolFail("E_DOC_UNREADABLE", `需求文档不存在：${docPath}`)
      }
    }

    if (args.operation === "validate") {
      const verified = loadVerifiedRequirementModel({ workspace: ctx.workspace, docPath })
      return {
        ok: verified.ok,
        passed: verified.ok,
        operation: args.operation,
        modelPath,
        ...(verified.documentHash ? { docHash: verified.documentHash } : {}),
        issues: verified.issues,
        ...(!verified.ok ? { code: verified.code, message: verified.message } : {}),
      }
    }

    const previous = readRequirementModel(ctx.workspace, docPath)
    let draft: RequirementModel
    if (args.operation === "rebuild") {
      const hash = baseDocument ? sha256Text(baseDocument) : "0".repeat(64)
      draft = buildRequirementModelFromLegacyMarkdown(baseDocument, hash)
      if (args.openQuestions) draft.openQuestions = args.openQuestions
    } else {
      if (!previous) {
        return toolFail("E_REQUIREMENT_MODEL_REQUIRED", "upsert 前必须先显式 rebuild 或创建需求模型", { modelPath })
      }
      draft = previous
    }

    if (args.operation === "upsert") {
      const changes = [
        ...(args.collection && args.items?.length ? [{ collection: args.collection, items: args.items }] : []),
        ...(args.changes ?? []),
      ]
      if (changes.length === 0) {
        return toolFail("E_REQUIREMENT_MODEL_ARGS", "upsert 至少需要 collection+items 或 changes")
      }
      for (const change of changes) {
        const collection = change.collection as RequirementCollection
        draft = {
          ...draft,
          [collection]: mergeItems(draft[collection], change.items as RequirementModelItem[]),
        } as RequirementModel
      }
      if (args.openQuestions) draft = { ...draft, openQuestions: args.openQuestions }
    }

    const identityCheck = verifyRequirementModel({ model: draft, previous })
    if (!identityCheck.ok) {
      return {
        ok: false, passed: false, operation: args.operation, modelPath,
        issues: issueResult(identityCheck.issues),
      }
    }

    const projected = baseDocument
      ? projectRequirementModel(draft, baseDocument)
      : createDocumentFromRequirementModel(draft, args.domain ?? "default")
    const mechanical = validateDocument(projected)
    const preflight = preflightRequirementModel(draft)
    const mechanicalErrors = mechanical.issues.filter((issue) => issue.severity === "error")
    const mappingErrors = preflight.ok ? [] : preflight.issues.map((issue) => ({
      code: issue.code, severity: "error" as const, itemType: issue.itemType,
      itemRef: issue.itemRef, message: issue.message,
    }))
    const allowDraft = args.draft === true && args.operation === "rebuild" && mechanicalErrors.length === 0
    if (mechanicalErrors.length > 0 || (mappingErrors.length > 0 && !allowDraft)) {
      return {
        ok: false,
        passed: false,
        operation: args.operation,
        modelPath,
        issues: [...mechanicalErrors, ...mappingErrors],
        message: "投影后的文档未通过结构/记录预检，未写入模型或 Markdown",
      }
    }

    const documentHash = sha256Text(projected)
    const normalized = normalizeRequirementModel(draft, { documentHash, previous })
    // 规范化只补 contentHash/changeStatus，不改变投影字段；再次投影必须保持一致。
    const finalDocument = projectRequirementModel(normalized, projected)
    const finalHash = sha256Text(finalDocument)
    if (finalHash !== documentHash) {
      return toolFail("E_REQUIREMENT_MODEL_PROJECTION_MISMATCH", "规范化前后投影不一致，拒绝写入")
    }
    writeTextFile(ctx.workspace, docPath, finalDocument)
    writeRequirementModel(ctx.workspace, docPath, normalized)
    const modelHash = sha256Text(fs.readFileSync(`${ctx.workspace.replace(/\/$/, "")}/${modelPath}`, "utf8"))
    return {
      ok: true,
      passed: preflight.ok && mechanical.ok,
      operation: args.operation,
      modelPath,
      docHash: finalHash,
      modelHash,
      counts: Object.fromEntries(["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"]
        .map((key) => [key, normalized[key as RequirementCollection].length])),
      issues: [
        ...mechanical.issues.filter((issue) => issue.severity !== "error"),
        ...mappingErrors.map((issue) => ({ ...issue, severity: "warning" as const })),
      ],
      ...(!preflight.ok ? { draft: true, message: "草稿已保存；记录映射问题仍会阻断 docs-finalize" } : {}),
    }
  },
}
