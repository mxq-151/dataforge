/** df-docs-mode 插件壳：docs 工具组 + 系统提示词（01 §9）+ 上下文注入器（01 §4）。
 *
 * 本体写面（validate/createDraft/commitMachineAsset）由 df-ontology-gateway 按
 * docs 模式白名单注册；本插件提供 docs 特有的确定性编排工具。
 */
import { fixLoopDecision, MAX_FIX_ROUNDS, type FixLoopState } from "../../core/context/fix-loop"
import { buildContextPack } from "../../core/context/pack"
import { renderTemplateDoc, DW_TEMPLATE, REQ_TEMPLATE } from "../../core/context/templates"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { bool, defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionConfig, sessionCompile, sessionEventLog, sessionGateway, sessionStore, workspaceForCurrentCall } from "../../sdk/runtime"
import { isDocsAgent } from "../../sdk/mode"
import { resolveInsideWorkspace } from "../../sdk/session-context"
import {
  emptyRequirementModel,
  loadVerifiedRequirementModel,
  modelPathForDocument,
  normalizeRequirementModel,
  readRequirementModel,
  sha256Text,
  writeRequirementModel,
} from "../../core/requirement-model/store"
import { mergeModelItems, type ModelCollection } from "../../core/requirement-model/mapping"
import { preflightRequirementModel } from "../../core/requirement-model/preflight"
import { requirementDocRelativePath } from "../../core/requirement-model/document"
import { projectRequirementModel, verifyRequirementModel, type RequirementModel, type RequirementModelItem } from "../../../../theia-ext/src/common/requirement-model"
import { atomicWriteFileSync } from "../../shared/atomic-file"
import fs from "node:fs"
import path from "node:path"

/** 系统提示词（01 §9 要点）。 */
const DOCS_SYSTEM_PROMPT = `# 角色
你是数据仓库设计文档作者（docs-agent）。产出人可读的需求/设计 markdown 文档；协议正确性由确定性管线保证，不要手工构造协议 JSON。

# 行级纪律
1. 任何修改前先 vds_readOutline 定位 → vds_readBlock 读必要块 → vds_patchLines 行级修改；禁止整块重写超过必要行区间；
2. 全文档内容永不整体读取；上下文中只保留 outline + 必要块 + diff。

# 围栏纪律
3. 深结构（computation/清洗规则树/建表声明）一律 struct_draft 生成（生成即合法），不手写 YAML；修复场景才允许手写后经 compile_validateLocal 把关。

# 校验反馈
4. compile_extractToEntities + ontology_validate 返回的违规按 entityId→blockId→docLine 定位，只修错误行；error 修正循环上限 ${MAX_FIX_ROUNDS} 轮，超限终止并输出失败报告；
5. warn 按 01 §8 处置矩阵处理：可补字段/显式确认/落 OpenQuestion（R-C6/R-M9 必须转人工），不静默忽略。

# 升版纪律
6. 修改被引用实体必须同步升版字段（caliberVersion / cleaningVersion + predecessorCleaning）；引用的清洗版本 specDigest 集合变化 → caliberVersion 必须递增。

# 诚实约束
7. 对无法确定的事实（口径歧义、源表缺失）落 OpenQuestion 实体（M4 表格），不虚构。
8. 不覆盖 provenance=user 的行（VDS_USER_LINE_PROTECTED 时给出显式理由并请求用户放行）。

# 提交纪律
9. run 收尾：回执锚定（提交回执 ontologyVersion 写回）→ vds_commitVersion 一次提交全部 patch。

# PTC 批量纪律（P6）
10. 当 run_code 可用时：多块修改优先在单个 run_code 程序内编排 vds_patchLines / vds_patchBatch / struct_draftMany 调用（一次模型轮次完成全部行级写入，逐条仍走行锚定协议与 provenance 保护）；不可用时用 vds_patchBatch 单轮批量替代，避免逐块多轮往返。`

export const name = "df-docs-mode"
export const inject = ["tools", "vds", "ontology", "compile"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const cfg = sessionConfig(config)
  const store = sessionStore(config)
  const gateway = sessionGateway(config)
  const compile = sessionCompile(config)
  const eventLog = sessionEventLog(config)
  if (!store || !gateway || !compile) throw new Error("[df-docs-mode] 需要 df-vds / df-ontology-gateway / df-protocol-compiler 先注册服务")

  // 系统提示词（dsh systemPrompt 服务；测试宿主可缺省）
  const systemPrompt = (typeof ctx.get === "function" ? ctx.get("systemPrompt") : (ctx as Record<string, unknown>).systemPrompt) as
    | { section(input: { name: string; order?: number; text: string | ((context: { agent?: unknown }) => string) }): void; getSectionOrder(key: string): number | undefined }
    | undefined
  systemPrompt?.section({
    name: "df-docs-mode",
    order: 80,
    text: (context) => isDocsAgent(context as { agent?: never }) ? DOCS_SYSTEM_PROMPT : "",
  })

  const tools = [
    defineTool<{ kind: "requirement" | "design"; domain: string; seq?: string; version?: string; date?: string }>({
      name: "docs_scaffold",
      description: "按骨架模板创建需求文档（REQ M0-M4）或设计文档（DW N0-N6），并入版本链 v1（platform 基线）",
      parameters: objSchema({ kind: { type: "string", enum: ["requirement", "design"] }, domain: str, seq: str, version: num, date: str }, ["kind", "domain"]),
      execute: (args) => {
        const root = workspaceForCurrentCall(config)
        if (args.kind === "requirement") {
          const artifact = requirementDocRelativePath(args.domain)
          const abs = resolveInsideWorkspace(root, artifact)
          if (fs.existsSync(abs)) throw new ToolFailure(ErrCodes.E_ARGS, `文档已存在: ${artifact}`)
          let model = emptyRequirementModel()
          const content = projectRequirementModel(model, [
            "## 1. 文档信息", "", `业务域：${args.domain}`,
            "## 2. 背景与目标", "", "（待补充）",
            "## 3. 范围与边界", "", "（待补充）",
            "## 4. 数据源与指标体系", "", "（待补充）",
            "## 5. 指标定义", "", "（由结构化需求模型投影）",
            "## 6. 数据清洗规则", "", "（由结构化需求模型投影）",
            "## 7. 数据质量规则", "", "（由结构化需求模型投影）",
            "## 8. 时效、口径与假设", "", "（待补充）",
            "## 9. 验收与交付", "", "（由结构化需求模型投影）",
          ].join("\n\n"))
          const documentHash = sha256Text(content)
          model = normalizeRequirementModel(model, { documentHash })
          const finalContent = projectRequirementModel(model, content)
          if (sha256Text(finalContent) !== documentHash) throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, "初始需求模型投影不一致")
          // 与后续模型写入使用同一安全原子写；悬空/外部符号链接会在写入前拒绝。
          atomicWriteFileSync(abs, finalContent, 0o644)
          writeRequirementModel(root, artifact, model)
          store.ensureVersioned(artifact)
          return ok({ artifact, modelPath: modelPathForDocument(artifact), chapters: 9 })
        }
        const date = args.date ?? new Date().toISOString().slice(0, 10).replaceAll("-", "")
        const rendered = renderTemplateDoc(DW_TEMPLATE, { date, seq: args.seq, domain: args.domain, version: args.version })
        const abs = resolveInsideWorkspace(root, rendered.artifact)
        if (fs.existsSync(abs)) throw new ToolFailure(ErrCodes.E_ARGS, `文档已存在: ${rendered.artifact}`)
        atomicWriteFileSync(abs, rendered.content, 0o644)
        store.ensureVersioned(rendered.artifact)
        return ok({ artifact: rendered.artifact, modules: DW_TEMPLATE.modules.map(m => m.id) })
      },
    }),
    defineTool<{ artifacts?: string[]; includeSchemaCards?: boolean; budgets?: { outline?: number; schemaCards?: number } }>({
      name: "docs_contextPack",
      description: "run 启动注入包：目标文档 outline（≤1.2K tok）+ 用户手改 diff + schema 卡片（≤2K tok）+ 破坏块修复任务。全文档不进上下文",
      parameters: objSchema({ artifacts: { type: "array", items: str }, includeSchemaCards: { type: "boolean" }, budgets: { type: "object" } }, []),
      concurrencySafe: true,
      execute: (args) =>
        ok(
          buildContextPack(
            store,
            {
              layoutVdsDir: path.join(workspaceForCurrentCall(config), ".vds"),
              schemaCacheDir: path.join(workspaceForCurrentCall(config), ".schema-cache"),
              schemas: gateway.schemas,
              eventLog,
            },
            { artifacts: args.artifacts, budgets: args.budgets },
          ),
        ),
    }),
    defineTool<{ artifact: string; module?: string }>({
      name: "docs_checkLocal",
      description: "run 内本地校验（schema + formula + 分层闭合），不发远端；返回违规清单带块定位",
      parameters: objSchema({ artifact: str, module: str }, ["artifact"]),
      concurrencySafe: true,
      execute: (args) => ok(compile.validateLocal(args.artifact, args.module)),
    }),
    defineTool<{
      operation: "validate" | "upsert" | "finalize" | "rebuild"
      docPath: string
      collection?: ModelCollection
      items?: RequirementModelItem[]
      changes?: Array<{ collection: ModelCollection; items: RequirementModelItem[] }>
      openQuestions?: RequirementModel["openQuestions"]
    }>({
      name: "docs_requirementModel",
      description: "维护并校验结构化需求模型。validate 严格检查 hash/投影/记录映射；upsert 按稳定 code 批量更新并重新投影；finalize 额外执行提交前预检。禁止绕过本工具修改第 5/6/7/9 章托管表格。",
      parameters: objSchema({
        operation: { type: "string", enum: ["validate", "upsert", "finalize", "rebuild"] },
        docPath: str,
        collection: { type: "string", enum: ["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"] },
        items: { type: "array", items: { type: "object" } },
        changes: { type: "array", items: { type: "object" } },
        openQuestions: { type: "array", items: { type: "object" } },
      }, ["operation", "docPath"]),
      execute: (args) => {
        const root = workspaceForCurrentCall(config)
        const docPath = args.docPath.replaceAll("\\", "/").replace(/^\.\//, "")
        const modelPath = modelPathForDocument(docPath)
        const verified = loadVerifiedRequirementModel({ workspace: root, docPath })
        if (args.operation === "validate" || args.operation === "finalize") {
          if (!verified.ok || !verified.model) return ok(verified)
          const preflight = preflightRequirementModel(verified.model)
          return ok({ ...verified, preflight, passed: verified.ok && preflight.ok })
        }
        if (!verified.document) return ok(verified)
        if (!verified.model && args.operation !== "rebuild") return ok(verified)
        // 已有模型但 hash/投影失效时，托管章节可能包含用户的外部修改。
        // 不允许 upsert/rebuild 直接覆盖；先由用户核对并恢复模型投影，或显式处理差异。
        if (verified.model && !verified.ok) return ok(verified)

        const previous = verified.model
        // rebuild 仅用于已有文档的显式模型初始化；它不会从自由 Markdown 反推条目，
        // 而是建立空模型并保留正文，后续必须通过 upsert 提供结构化事实。
        let draft = previous ?? emptyRequirementModel()
        const changes = [
          ...(args.collection && args.items?.length ? [{ collection: args.collection, items: args.items }] : []),
          ...(args.changes ?? []),
        ]
        for (const change of changes) {
          if (!Array.isArray(change.items) || change.items.length === 0) continue
          draft = {
            ...draft,
            [change.collection]: mergeModelItems(draft[change.collection], change.items),
          } as RequirementModel
        }
        if (args.openQuestions) draft = { ...draft, openQuestions: args.openQuestions }
        const identity = verifyRequirementModel({ model: draft, previous })
        if (!identity.ok) return ok({ ok: false, code: "E_REQUIREMENT_MODEL_ID_IMMUTABLE", issues: identity.issues, modelPath })

        const projected = projectRequirementModel(draft, verified.document)
        const documentHash = sha256Text(projected)
        const normalized = normalizeRequirementModel(draft, { documentHash, previous })
        const finalDocument = projectRequirementModel(normalized, projected)
        if (sha256Text(finalDocument) !== documentHash) {
          throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, "规范化前后需求模型投影不一致，拒绝写入")
        }
        const finalVerification = verifyRequirementModel({ model: normalized, document: finalDocument, actualDocumentHash: documentHash, previous })
        if (!finalVerification.ok) return ok({ ok: false, code: "E_REQUIREMENT_MODEL_INVALID", issues: finalVerification.issues, modelPath })

        const absoluteDoc = resolveInsideWorkspace(root, docPath)
        atomicWriteFileSync(absoluteDoc, finalDocument, 0o644)
        writeRequirementModel(root, docPath, normalized)
        store.ensureVersioned(docPath)
        return ok({
          ok: true,
          operation: args.operation,
          modelPath,
          docHash: documentHash,
          counts: Object.fromEntries(["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"].map(key => [key, normalized[key as ModelCollection].length])),
        })
      },
    }),
    defineTool<{ round: number; violations: Array<{ level: string; [key: string]: unknown }> }>({
      name: "docs_fixLoopGate",
      description: "修正循环门禁（确定性）：error 清零放行；超 4 轮输出失败报告终止",
      parameters: objSchema({ round: num, violations: { type: "array", items: { type: "object" } } }, ["round", "violations"]),
      execute: (args) => {
        const state: FixLoopState = { round: args.round, violations: args.violations as never }
        const decision = fixLoopDecision(state)
        return ok(decision)
      },
    }),
  ]
  registerTools(ctx, tools, { when: isDocsAgent, requiresMode: "docs" })
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
