/** df-docs-mode 插件壳：docs 工具组 + 系统提示词（01 §9）+ 上下文注入器（01 §4）。
 *
 * 建议性本体校验（validate）由 df-ontology-gateway 按 docs 模式白名单注册；
 * agent 不自动写入本体，手动回写本体由 Theia 右键入口执行。本插件提供 docs 特有的确定性编排工具。
 */
import { fixLoopDecision, MAX_FIX_ROUNDS, type FixLoopState } from "../../core/context/fix-loop"
import { buildContextPack } from "../../core/context/pack"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { bool, defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { sessionConfig, sessionCompile, sessionEventLog, sessionGateway, sessionStore, workspaceForCurrentCall } from "../../sdk/runtime"
import { LAYERS } from "../../sdk/workspace"
import { buildTaskPackage } from "../../core/code/task-package"
import { designDocModelPathForDoc } from "../../../../theia-ext/src/common/design-doc-model/path"
import { isDocsAgent } from "../../sdk/mode"
import { resolveInsideWorkspace } from "../../sdk/session-context"
import {
  emptyDesignDocModel,
  loadVerifiedDesignDocModel,
  modelPathForDocument,
  normalizeDesignDocModel,
  readDesignDocModel,
  sha256Text,
  writeDesignDocModel,
} from "../../core/design-doc-model/store"
import { mergeModelItems, type ModelCollection } from "../../core/design-doc-model/mapping"
import { preflightDesignDocModel } from "../../core/design-doc-model/preflight"
import { designDocRelativePath } from "../../core/design-doc-model/document"
import { projectDesignDocModel, verifyDesignDocModel, defaultLayerPurpose, createDocumentFromDesignDocModel, isMergedDesignDoc, upgradeDesignDocument, type DesignDocModel, type DesignDocItem } from "../../../../theia-ext/src/common/design-doc-model"
import { atomicWriteFileSync } from "../../shared/atomic-file"
import fs from "node:fs"
import path from "node:path"

/** 系统提示词（01 §9 要点）。 */
const DOCS_SYSTEM_PROMPT = `# 角色
你是数据仓库设计文档作者（docs-agent）。产出人可读的单文档（分析需求 + 数仓设计两部分）；协议正确性由确定性管线保证，不要手工构造协议 JSON。

# 落盘路径
0. 只输出一份文档 docs/<域>/<域>_数仓设计.md；结构化设计文档模型由 docs_designDoc 自动维护到隐藏 .vds/design-docs/，不要在 docs/ 下创建第二份设计文档。

# 单文档两部分（分析需求 vs 数仓设计）
0a. 文档固定分为两部分，表达方式必须区分：
   - 「1. 分析需求」：业务语言，面向业务方，说明要什么、为什么、怎么用；禁止出现物理分层、物理表名、引擎、字段类型等工程细节。结构化内容：
     · 指标定义：指标编码、指标名称、业务含义、所属业务域、计算口径（业务可读描述）、统计粒度、时间口径、可下钻维度、过滤条件、数据来源（业务系统/业务表名）、单位、精度、更新频率、可加性。
     · 数据清洗：规则编码、规则名称、业务含义（解决什么脏数据/口径问题）、阶段、动作、来源业务对象、目标业务对象、来源字段、目标字段、规则表达式（业务可读）、异常处理、优先级、生效版本。
     · 质检规则：规则编码、规则名称、规则类型（非空/唯一/枚举/范围/一致性等）、检测目标（业务对象/字段）、规则表达式、严重级别、处理方式、触发方式、阈值。
     · 使用方式：业务交付对象、业务粒度、承载指标、使用场景；验收标准单列。
   - 「2. 数仓设计」：技术语言，面向数据工程，写清物理实现，并逐条对应第 1 部分。结构化内容：
     · 数仓分层：层编码、层名称、职责定义、选层判据、本层表清单。
     · 指标定义：指标编码 → 物理表（层.表）、引擎、物化表达式（SQL/字段口径）、粒度、上游来源表。必须逐条回溯分析需求中的指标，不得新增未出现在分析需求中的指标或口径。
     · 数据清洗：规则编码 → 源表（层.表）、目标表（层.表）、目标层级、实现表达式/参数、异常处理、优先级、版本。必须覆盖分析需求中的每条清洗规则，不得遗漏或私自改变清洗目标。
     · 质检规则：规则编码 → 检测目标（物理表.字段）、规则类型、实现表达式、阈值、严重级别、处置动作、触发时机。必须与分析需求的质检规则一一对应，不得放宽严重级别或删除规则。
     · 交付对象与血缘：交付对象 → 物理表、上游来源、物化指标。
     设计无法满足分析需求时（缺源表/缺字段/口径不可实现），必须明确报告缺口并阻断，不得静默降低要求。
0b. 生成方式（按顺序执行）：
   1) 建骨架：调用 docs_scaffold kind=design 生成单文档；两部分章节固定，不要增删或改编号。
   2) 写分析需求：先探查已发布本体与源表字段，再把指标、清洗、质检、验收与交付对象作为结构化条目，用 docs_designDoc operation=upsert 写入（1.4~1.8、1.10 节由模型自动投影）；1.1~1.3、1.9 用行级写作工具补充业务背景、数据现状、主题划分与口径假设。指标要尽量多挖，体现数据价值。
   3) 写数仓设计：先完成分层选型，再用 docs_designDoc operation=design 提交 layers（层选型，必须显式给出）+ tableMappings（交付对象→物理表，携带物化表达式 expression 与上游来源表 sources）+ cleaningMappings（清洗规则→物理实现）+ qualityMappings（质检规则→物理检测目标），工具会重写 2.1~2.5 节，不生成第二份文档。cleaningMappings 逐条覆盖分析需求的清洗规则（ruleCode → 源表/目标表/目标层级/实现表达式）；qualityMappings 逐条覆盖质检规则（ruleCode → 物理表.字段/规则类型/表达式/阈值），ruleCode 不存在会被阻断；响应携带内联预检 preflight，存在 error 当场修复。分层评估基准：默认至少 ods/dwd/dim；各层定义与选层判据（判据不满足就不得建该层）：
      - dwd 明细层：一行 = 一次业务过程动作（下单、支付、发货、评价等）；对源表做清洗/标准化/维度退化，不做跨业务过程聚合。
      - dws 汇总层：按主题 + 常用维度组合的轻度聚合宽表；仅当 ≥2 个指标或 ≥2 个应用共享同一聚合口径时才建，否则 dwd 直接支撑 ads，不建 dws。
      - ads 应用层：面向单个应用/报表/接口的最终结果表，粒度与展示一致；不要求跨应用复用。
      - dim 维度层：一致性维度（地理、产品、用户等主数据），被多个事实表共享引用。
      - ods 贴源层：已发布源表原样快照，不做加工。
   4) 校验收尾：写入后调用 docs_designDoc operation=validate 检查 hash/投影/预检，error 必须修复；收尾定稿必须用 finalize——预检存在阻断级错误时 finalize 直接失败（E_PREFLIGHT_FAILED），修复后重试直到通过；design 轮响应中的 preflight 同样按 error 处理；托管章节禁止手改；无法确定的事实落 OpenQuestion，不虚构。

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
9. run 收尾：vds_commitVersion 一次提交全部 patch。不要调用或尝试寻找本体草稿/直提工具；本体写入由用户在文档右键「回写本体」手动执行。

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

  // 预检 ground truth：已发布表/维度快照；后端不可达时返回 undefined（降级为模型内校验）。
  const preflightReferenceContext = async (root: string, docPath: string) => {
    try {
      const pack = await buildTaskPackage(store, gateway.client, { task: `preflight ${docPath}`, workspaceRoot: root })
      return {
        publishedTables: pack.entities.tables
          .map(table => String((table.payload as Record<string, unknown> | null | undefined)?.["table"] ?? ""))
          .filter(Boolean),
        publishedDimensions: pack.entities.dimensions
          .map(dimension => String((dimension.payload as Record<string, unknown> | null | undefined)?.["name"] ?? dimension.entityId.split("/").at(-1) ?? ""))
          .filter(Boolean),
      }
    } catch {
      return undefined
    }
  }

  const tools = [
    defineTool<{ kind: "design"; domain: string }>({
      name: "docs_scaffold",
      description: "创建单文档 docs/<域>/<域>_数仓设计.md（分析需求 + 数仓设计两部分，结构化需求模型托管，并入版本链 v1）；不生成其他设计文档",
      parameters: objSchema({ kind: { type: "string", enum: ["design"] }, domain: str }, ["kind", "domain"]),
      execute: (args) => {
        const root = workspaceForCurrentCall(config)
        const artifact = designDocRelativePath(args.domain)
        const abs = resolveInsideWorkspace(root, artifact)
        if (fs.existsSync(abs)) throw new ToolFailure(ErrCodes.E_ARGS, `文档已存在: ${artifact}`)
        let model = emptyDesignDocModel()
        // 单文档两部分：1 分析需求（业务语言）+ 2 数仓设计（技术语言）。
        const content = createDocumentFromDesignDocModel(model, args.domain)
        const documentHash = sha256Text(content)
        model = normalizeDesignDocModel(model, { documentHash })
        const finalContent = projectDesignDocModel(model, content)
        if (sha256Text(finalContent) !== documentHash) throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, "初始设计文档模型投影不一致")
        // 与后续模型写入使用同一安全原子写；悬空/外部符号链接会在写入前拒绝。
        atomicWriteFileSync(abs, finalContent, 0o644)
        writeDesignDocModel(root, artifact, model)
        store.ensureVersioned(artifact)
        return ok({ artifact, modelPath: modelPathForDocument(artifact), parts: 2, sections: 15 })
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
      operation: "validate" | "upsert" | "finalize" | "rebuild" | "design"
      docPath: string
      collection?: ModelCollection
      items?: DesignDocItem[]
      changes?: Array<{ collection: ModelCollection; items: DesignDocItem[] }>
      openQuestions?: DesignDocModel["openQuestions"]
      layers?: Array<{ code: string; purpose?: string }>
      tableMappings?: Array<{
        code?: string
        deliveryCode: string
        layer: string
        table: string
        engine?: string
        grain?: string
        materializes?: string[]
        expression?: string
        sources?: string[]
      }>
      cleaningMappings?: Array<{
        code?: string
        ruleCode: string
        sourceTable?: string
        targetTable?: string
        targetLayer?: string
        engine?: string
        expression?: string
        exception?: string
        priority?: string
        version?: string
      }>
      qualityMappings?: Array<{
        code?: string
        ruleCode: string
        targetTable?: string
        targetField?: string
        ruleType?: string
        expression?: string
        threshold?: string
        severity?: string
        handling?: string
        trigger?: string
      }>
    }>({
      name: "docs_designDoc",
      description: "维护并校验结构化设计文档模型。validate 严格检查 hash/投影/记录映射并返回引用真实性预检；upsert 按稳定 code 批量更新并重新投影；finalize 是定稿门禁，预检存在阻断级错误时直接失败（E_PREFLIGHT_FAILED）；design 写入数仓设计段（分层选型 layers + 交付对象→物理表映射 tableMappings（支持 expression 物化表达式与 sources 上游来源）+ 清洗规则物理实现 cleaningMappings + 质检规则物理检测目标 qualityMappings，整体替换，layers 必须显式提交，purpose 缺省时自动回填标准分层定义）并重写同一文档的第 2 部分「数仓设计」，响应携带内联预检结果。cleaningMappings/qualityMappings 的 ruleCode 必须是设计文档模型中已有的清洗/质检规则。分层只允许在 design 轮定义；禁止绕过本工具修改文档托管章节。",
      parameters: objSchema({
        operation: { type: "string", enum: ["validate", "upsert", "finalize", "rebuild", "design"] },
        docPath: str,
        collection: { type: "string", enum: ["indicators", "cleaningRules", "qualityRules", "acceptanceItems", "deliveryObjects"] },
        items: { type: "array", items: { type: "object" } },
        changes: { type: "array", items: { type: "object" } },
        openQuestions: { type: "array", items: { type: "object" } },
        layers: { type: "array", items: { type: "object" } },
        tableMappings: { type: "array", items: { type: "object" } },
        cleaningMappings: { type: "array", items: { type: "object" } },
        qualityMappings: { type: "array", items: { type: "object" } },
      }, ["operation", "docPath"]),
      execute: async (args) => {
        const root = workspaceForCurrentCall(config)
        const docPath = args.docPath.replaceAll("\\", "/").replace(/^\.\//, "")
        const modelPath = modelPathForDocument(docPath)
        const verified = loadVerifiedDesignDocModel({ workspace: root, docPath })
        if (args.operation === "validate" || args.operation === "finalize") {
          if (!verified.ok || !verified.model) return ok(verified)
          const preflight = preflightDesignDocModel(verified.model, await preflightReferenceContext(root, docPath))
          // finalize 是定稿门禁：预检存在阻断级错误时确定性失败，阻断定稿。
          if (args.operation === "finalize" && !preflight.ok) {
            return ok({
              ok: false,
              code: "E_PREFLIGHT_FAILED",
              message: "定稿预检未通过：引用真实性校验存在阻断级错误，修复后重新 finalize",
              issues: preflight.issues,
              preflight,
              passed: false,
            })
          }
          return ok({ ...verified, preflight, passed: verified.ok && preflight.ok })
        }
        if (args.operation === "design") {
          // 数仓设计轮：分层选型与交付对象→物理表映射只在这里定义（整体替换）。
          if (!verified.ok || !verified.model) return ok(verified)
          const model = verified.model
          const layers = (args.layers ?? []).map(layer => {
            const code = String(layer.code ?? "").trim()
            return {
              code,
              // purpose 缺省时回填标准分层定义（layers.ts），保证设计文档第 2 章始终携带层职责。
              purpose: String(layer.purpose ?? "").trim() || defaultLayerPurpose(code),
            }
          }).filter(layer => layer.code)
          const invalidLayer = layers.find(layer => !(LAYERS as readonly string[]).includes(layer.code))
          if (invalidLayer) {
            return ok({ ok: false, code: "E_DESIGN_LAYER_INVALID", message: `未知分层 ${invalidLayer.code}；合法分层：${LAYERS.join("/")}` })
          }
          // 分层选型必须显式给出：不允许只提交 tableMappings 让投影器隐式推断层。
          if (layers.length === 0) {
            return ok({
              ok: false, code: "E_DESIGN_INVALID",
              issues: ["layers 为空：分层选型是数仓设计职责，请在 design 轮显式提交 layers（整体替换语义，需同时携带 tableMappings）"],
            })
          }
          const deliveryCodes = new Set(model.deliveryObjects.filter(item => item.changeStatus !== "removed").map(item => item.code))
          const indicatorCodes = new Set(model.indicators.filter(item => item.changeStatus !== "removed").map(item => item.code))
          const activeCleaningRules = model.cleaningRules.filter(item => item.changeStatus !== "removed")
          const activeQualityRules = model.qualityRules.filter(item => item.changeStatus !== "removed")
          const cleaningRuleCodes = new Set(activeCleaningRules.map(item => item.code))
          const qualityRuleCodes = new Set(activeQualityRules.map(item => item.code))
          const declaredLayers = new Set(layers.map(layer => layer.code))
          const mappings = (args.tableMappings ?? []).map((mapping, index) => ({
            code: String(mapping.code ?? "").trim() || `TM_${String(index + 1).padStart(2, "0")}`,
            deliveryCode: String(mapping.deliveryCode ?? "").trim(),
            layer: String(mapping.layer ?? "").trim(),
            table: String(mapping.table ?? "").trim().replace(new RegExp(`^${String(mapping.layer ?? "").trim()}\\.`), ""),
            ...(mapping.engine ? { engine: String(mapping.engine).trim() } : {}),
            ...(mapping.grain ? { grain: String(mapping.grain).trim() } : {}),
            materializes: (mapping.materializes ?? []).map(value => String(value).trim()).filter(Boolean),
            ...(mapping.expression ? { expression: String(mapping.expression).trim() } : {}),
            ...(mapping.sources?.length ? { sources: mapping.sources.map(value => String(value).trim()).filter(Boolean) } : {}),
          })).filter(mapping => mapping.deliveryCode && mapping.layer && mapping.table)
          // 清洗/质检物理映射：ruleCode 锚定文档模型中的规则，整体替换；投影驱动 2.3/2.4。
          const cleaningMappings = (args.cleaningMappings ?? []).map((mapping, index) => {
            const targetLayer = String(mapping.targetLayer ?? "").trim()
            let targetTable = String(mapping.targetTable ?? "").trim()
            if (targetLayer && targetTable) targetTable = targetTable.replace(new RegExp(`^${targetLayer}\\.`), "")
            return {
              code: String(mapping.code ?? "").trim() || `CM_${String(index + 1).padStart(2, "0")}`,
              ruleCode: String(mapping.ruleCode ?? "").trim(),
              ...optionalStrings(mapping as Record<string, unknown>, ["sourceTable", "engine", "expression", "exception", "priority", "version"]),
              ...(targetTable ? { targetTable } : {}),
              ...(targetLayer ? { targetLayer } : {}),
            }
          }).filter(mapping => mapping.ruleCode)
          const qualityMappings = (args.qualityMappings ?? []).map((mapping, index) => ({
            code: String(mapping.code ?? "").trim() || `QM_${String(index + 1).padStart(2, "0")}`,
            ruleCode: String(mapping.ruleCode ?? "").trim(),
            ...optionalStrings(mapping as Record<string, unknown>, ["targetTable", "targetField", "ruleType", "expression", "threshold", "severity", "handling", "trigger"]),
          })).filter(mapping => mapping.ruleCode)
          const issues: string[] = []
          const warnings: string[] = []
          for (const mapping of mappings) {
            if (!deliveryCodes.has(mapping.deliveryCode)) issues.push(`${mapping.code}: deliveryCode ${mapping.deliveryCode} 不在设计文档模型交付对象中`)
            if (!layers.some(layer => layer.code === mapping.layer)) issues.push(`${mapping.code}: 层 ${mapping.layer} 未在 layers 中声明`)
            for (const metric of mapping.materializes) {
              if (!indicatorCodes.has(metric)) warnings.push(`${mapping.code}: materializes 引用不存在的指标 ${metric}`)
            }
          }
          for (const code of deliveryCodes) {
            if (!mappings.some(mapping => mapping.deliveryCode === code)) warnings.push(`交付对象 ${code} 没有任何物理表映射`)
          }
          for (const mapping of cleaningMappings) {
            if (!cleaningRuleCodes.has(mapping.ruleCode)) issues.push(`${mapping.code}: ruleCode ${mapping.ruleCode} 不在设计文档模型清洗规则中`)
            if (mapping.targetLayer && !declaredLayers.has(mapping.targetLayer)) issues.push(`${mapping.code}: 目标层 ${mapping.targetLayer} 未在 layers 中声明`)
          }
          for (const mapping of qualityMappings) {
            if (!qualityRuleCodes.has(mapping.ruleCode)) issues.push(`${mapping.code}: ruleCode ${mapping.ruleCode} 不在设计文档模型质检规则中`)
          }
          for (const rule of activeCleaningRules) {
            if (!cleaningMappings.some(mapping => mapping.ruleCode === rule.code)) warnings.push(`清洗规则 ${rule.code} 没有物理实现映射，2.3 节将显示未映射`)
          }
          for (const rule of activeQualityRules) {
            if (!qualityMappings.some(mapping => mapping.ruleCode === rule.code)) warnings.push(`质检规则 ${rule.code} 没有物理检测目标映射，2.4 节将显示未映射`)
          }
          if (issues.length) return ok({ ok: false, code: "E_DESIGN_INVALID", issues, warnings })
          if (mappings.length === 0 && !model.design?.tableMappings?.length) {
            return ok({ ok: false, code: "E_DESIGN_MISSING", message: "tableMappings 为空：数仓分层与物理表映射是数仓设计职责，请在 design 轮提供 layers + tableMappings" })
          }
          const design = { layers, tableMappings: mappings, cleaningMappings, qualityMappings }
          const domain = designDocModelPathForDoc(docPath)!.domain
          // 旧 9 章文档一次性升级为单文档两部分结构（搬运自由章节，托管章节重新投影）。
          const migrated = !isMergedDesignDoc(verified.document)
          const base = migrated ? upgradeDesignDocument(model, verified.document, domain) : verified.document
          const candidate = { ...model, design } as DesignDocModel
          let normalized = normalizeDesignDocModel(candidate, { documentHash: model.documentHash, previous: model })
          const projected = projectDesignDocModel(normalized, base)
          const documentHash = sha256Text(projected)
          normalized = normalizeDesignDocModel(normalized, { documentHash, previous: model })
          const finalDocument = projectDesignDocModel(normalized, projected)
          if (sha256Text(finalDocument) !== documentHash) {
            throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, "设计轮规范化前后投影不一致，拒绝写入")
          }
          const finalVerification = verifyDesignDocModel({ model: normalized, document: finalDocument, actualDocumentHash: documentHash, previous: model })
          if (!finalVerification.ok) return ok({ ok: false, code: "E_DESIGN_INVALID", issues: finalVerification.issues, warnings })
          // 设计轮内联预检：不阻断写盘（定稿门禁在 finalize），让引用问题当场可见。
          const preflight = preflightDesignDocModel(normalized, await preflightReferenceContext(root, docPath))
          atomicWriteFileSync(resolveInsideWorkspace(root, docPath), finalDocument, 0o644)
          writeDesignDocModel(root, docPath, normalized)
          store.ensureVersioned(docPath)
          return ok({
            ok: true,
            operation: "design",
            modelPath,
            design,
            warnings,
            preflight,
            preflightPassed: preflight.ok,
            document: { artifact: docPath, chars: finalDocument.length, migrated },
          })
        }
        if (!verified.document) return ok(verified)
        if (!verified.model && args.operation !== "rebuild") return ok(verified)
        // 已有模型但 hash/投影失效时，托管章节可能包含用户的外部修改。
        // 不允许 upsert/rebuild 直接覆盖；先由用户核对并恢复模型投影，或显式处理差异。
        if (verified.model && !verified.ok) return ok(verified)

        const previous = verified.model
        // rebuild 仅用于已有文档的显式模型初始化；它不会从自由 Markdown 反推条目，
        // 而是建立空模型并保留正文，后续必须通过 upsert 提供结构化事实。
        let draft = previous ?? emptyDesignDocModel()
        const changes = [
          ...(args.collection && args.items?.length ? [{ collection: args.collection, items: args.items }] : []),
          ...(args.changes ?? []),
        ]
        for (const change of changes) {
          if (!Array.isArray(change.items) || change.items.length === 0) continue
          draft = {
            ...draft,
            [change.collection]: mergeModelItems(draft[change.collection], change.items),
          } as DesignDocModel
        }
        if (args.openQuestions) draft = { ...draft, openQuestions: args.openQuestions }
        const identity = verifyDesignDocModel({ model: draft, previous })
        if (!identity.ok) return ok({ ok: false, code: "E_DESIGN_DOC_ID_IMMUTABLE", issues: identity.issues, modelPath })

        // 先归一化再投影：字段别名归一化与旧物理字段迁移会改变投影内容，
        // 必须基于归一化后的模型计算文档 hash，否则会误报“规范化前后投影不一致”。
        let normalized = normalizeDesignDocModel(draft, { documentHash: sha256Text(verified.document), previous })
        const firstProjection = projectDesignDocModel(normalized, verified.document)
        const documentHash = sha256Text(firstProjection)
        normalized = normalizeDesignDocModel(normalized, { documentHash, previous })
        const finalDocument = projectDesignDocModel(normalized, firstProjection)
        if (sha256Text(finalDocument) !== documentHash) {
          throw new ToolFailure(ErrCodes.PC_SEMANTIC_INVALID, "规范化前后设计文档模型投影不一致，拒绝写入")
        }
        const finalVerification = verifyDesignDocModel({ model: normalized, document: finalDocument, actualDocumentHash: documentHash, previous })
        if (!finalVerification.ok) return ok({ ok: false, code: "E_DESIGN_DOC_INVALID", issues: finalVerification.issues, modelPath })

        const absoluteDoc = resolveInsideWorkspace(root, docPath)
        atomicWriteFileSync(absoluteDoc, finalDocument, 0o644)
        writeDesignDocModel(root, docPath, normalized)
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

/** 提取指定字符串字段并 trim，空值丢弃。 */
function optionalStrings(source: Record<string, unknown>, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of keys) {
    const value = String(source[key] ?? "").trim()
    if (value) out[key] = value
  }
  return out
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
