/**
 * docs-agent 的四个子智能体：
 * - req-writer：需求文档编写（数据探索 + 需求章节）
 * - req-reviewer：需求文档审查（9 章/13 项/清洗规则/接地）
 * - data-designer：数据设计（数仓分层、模型、指标/清洗/质检落位）
 * - design-reviewer：设计审查（模型与需求一致性、SQL 可实施性）
 *
 * 每个子 agent 只拥有自己阶段需要的工具；审查结论用 passed/issues 表达，
 * 父编排器依据结论决定前进或回退。
 */
import { z } from "zod"
import { defineSubAgent, type SubAgentSpec } from "../../shared/subagent"
import { buildDesignEvidence, buildReviewEvidence, issueErrors } from "./lib/evidence"
import { loadVerifiedRequirementModel } from "../../shared/requirement-model/store"

const reviewArgs = {
  passed: z.boolean().describe("审查是否通过；存在 error 级问题时必须为 false"),
  summary: z.string(),
  issues: z
    .array(
      z.object({
        code: z.string(),
        severity: z.enum(["error", "warning"]),
        path: z.string().optional(),
        message: z.string(),
        repair: z.string().optional(),
        // 审查闸门恢复/预算归属所需的结构化定位；旧结果缺省时由父状态按 gate 补齐。
        gate: z.string().optional(),
        ownerStage: z.string().optional(),
        chapter: z.number().int().optional(),
        requirementIds: z.array(z.string()).optional(),
        artifactHashes: z.record(z.string(), z.string()).optional(),
      }),
    )
    .default([]),
  artifactPath: z.string().optional().describe("本次审查的文档路径"),
  docHash: z.string().optional().describe("本次审查的文档 sha256，用于确认审查的是最新稿"),
  chapterCount: z.number().int().optional(),
  metricCount: z.number().int().optional(),
  cleaningRuleCount: z.number().int().optional(),
  qaRuleCount: z.number().int().optional(),
  metrics: z
    .array(z.object({ code: z.string(), unit: z.string().optional(), refresh: z.string().optional(), grain: z.string().optional() }))
    .default([]),
  cleaningRules: z
    .array(z.object({ code: z.string(), action: z.string().optional(), targetLevel: z.string().optional() }))
    .default([]),
  qaRules: z.array(z.object({ code: z.string(), type: z.string().optional() })).default([]),
}

/** 指标挖掘模式：guided=带具体示例；autonomous=只给方法与关系数据，默认自主。 */
const METRIC_MINING_MODE = process.env.DATAFORGE_METRIC_MINING === "guided" ? "guided" : "autonomous"

const REQ_WRITER_MINING_LINES =
  METRIC_MINING_MODE === "guided"
    ? [
        "需求文档的职责是定义指标：允许使用未注册的指标编码，不得因为编码未注册而删减指标。",
        "指标编码是稳定主键：首次定义即分配最终编码，禁止 NEW_/TMP_/TEMP_/TEST_ 等临时前缀；指标名称不得包含 NEW_ 等临时标记。",
        "文档支持增量更新：文档已存在时先读取第 5 章已有指标编码，必须原样复用，禁止重命名或重新编号；新增需求只追加新指标。",
        "删除/调整指标时保留原表格行与编码，在表后追加「指标状态」清单：`- 编码：状态=删除|调整；说明=...`；不得删行或改码，code-agent 依赖该清单做增量编码。",
        "docs-discover-context 返回的 documentResources 是本轮去重掉的已有资源标识（表/指标编码/业务域），编写时必须复用其中的指标编码，不得重复定义。",
        "指标不能只复述用户点名的一个，也不能只套用常规五类视角。先调用 docs-ontology-relations 读取实体/关系/枚举，优先围绕业务关系挖掘：",
        "关系差异（订单明细 price vs 支付 payment_value、运费 freight_value vs 商品金额、预计送达 vs 实际签收）、状态转化（created→approved→shipped→delivered/canceled）、时效（下单→支付→发货→签收）、结构（支付方式/分期、品类/卖家/商品、地理）、复购（customer_unique_id）与商品属性（重量/尺寸/图片数/描述长度 vs 成交价）。",
        "每个候选指标写清：依赖的实体关系与基础字段 assetId、过滤/聚合差异、公式、粒度、可下钻维度；五类常规视角只作兜底。",
        "按业务相关性筛选：需求覆盖的指标全部定义，不设数量上限；关系型/差异型/转化型/时效型优先；缺字段的设想写入待确认，不得编造字段。",
      ]
    : [
        "需求文档的职责是定义指标：允许使用未注册的指标编码，不得因为编码未注册而删减指标。",
        "指标编码是稳定主键：首次定义即分配最终编码，禁止 NEW_/TMP_/TEMP_/TEST_ 等临时前缀；指标名称不得包含 NEW_ 等临时标记。",
        "文档支持增量更新：文档已存在时先读取第 5 章已有指标编码，必须原样复用，禁止重命名或重新编号；新增需求只追加新指标。",
        "删除/调整指标时保留原表格行与编码，在表后追加「指标状态」清单：`- 编码：状态=删除|调整；说明=...`；不得删行或改码，code-agent 依赖该清单做增量编码。",
        "docs-discover-context 返回的 documentResources 是本轮去重掉的已有资源标识（表/指标编码/业务域），编写时必须复用其中的指标编码，不得重复定义。",
        "指标不能只复述用户点名的一个，也不能套用固定类别模板。先调用 docs-ontology-relations 读取实体、关系与枚举，自行判断哪些关系具有业务度量价值。",
        "第一步：在第 3 章写「关系度量分析」小节，逐条列出：关系/生命周期/时间差/结构维度 → 业务问题 → 可用度量字段(assetId) → 数据缺口；至少 3 类关系，必须来自工具返回。",
        "第二步：第 5 章每个指标必须引用第 3 章的分析条目（关系编码或分析编号），说明它度量的是哪种差异/转化/时效/结构；没有分析依据的指标不得写入。",
        "按业务相关性筛选：需求覆盖的指标全部定义，不设数量上限；允许未注册，缺字段写入待确认，不得编造。",
      ]

const REQ_REVIEWER_MINING_LINE =
  METRIC_MINING_MODE === "guided"
    ? "检查指标是否围绕业务关系（差异/转化/时效/结构/复购）展开；只写常规五类或只复述用户点名指标时判 warning，要求补充关系型指标。"
    : "检查第 3 章是否有「关系度量分析」，以及第 5 章每个指标是否可追溯到该分析；无依据或只写常规指标时判 warning/error。"

const DESIGN_REVIEWER_TRACE_LINE =
  METRIC_MINING_MODE === "autonomous"
    ? "并核对每个指标是否能追溯到第 3 章的「关系度量分析」条目；无法追溯时判 warning 或 error。"
    : ""

/**
 * 审查结论自洽与证据绑定：
 * 1. passed=true 时不允许同时存在 error 级问题；
 * 2. passed=true 时必须回传本次审查的 docHash，且与子 agent 本轮事实一致——
 *    lastReadDocHash（docs-read 观察）与 validatedDocHash（docs-validate 观察）
 *    存在时必须与之一致，且 docs-validate 必须 ok=true。防止「没读/没校验当前稿
 *    就 passed」或「审查的是旧稿、通过的是新稿」。
 * passed=false 的修复回退不要求证据（允许直接给 issues）。
 */
function reviewFinalizeGuard(input: unknown, facts: Record<string, unknown>): string[] {
  const record = (input ?? {}) as { passed?: unknown; issues?: unknown; docHash?: unknown }
  if (record.passed !== true) return []
  const problems: string[] = []
  const issues = Array.isArray(record.issues) ? record.issues : []
  const errors = issues.filter(
    (item) => item && typeof item === "object" && (item as { severity?: unknown }).severity === "error",
  )
  if (errors.length > 0) return ["passed:true-with-error-issues"]
  if (typeof record.docHash !== "string" || !record.docHash) {
    return ["docHash:missing（审查结论必须回传本次审查的文档 sha256）"]
  }
  if (typeof facts.lastReadDocHash === "string" && facts.lastReadDocHash && facts.lastReadDocHash !== record.docHash) {
    problems.push("docHash:stale-read（docs-read 到的文档与结论 docHash 不一致，请重新读取最新稿）")
  }
  if (facts.validateOk === false) {
    problems.push("docs-validate:not-passed（本轮 docs-validate 未通过，不能 passed=true）")
  }
  if (typeof facts.validatedDocHash === "string" && facts.validatedDocHash &&
      facts.validatedDocHash.replace(/^sha256:/, "") !== String(record.docHash).replace(/^sha256:/, "")) {
    problems.push("docHash:validate-mismatch（docs-validate 校验的文档与结论 docHash 不一致）")
  }
  if (facts.inferenceOk !== true) {
    problems.push("ontology-infer:missing-or-failed（passed=true 前必须成功执行血缘/关系推理）")
  }
  if (Number(facts.inferenceCount ?? 0) <= 0) {
    problems.push("ontology-infer:no-inferences（推理没有返回可用结论，不能宣称已核验）")
  }
  return problems
}

/** 审查子 agent 的机械校验观察：只信工具结果，不信模型自述。 */
const REVIEWER_OBSERVE = {
  "docs-validate": (result: Record<string, unknown>) => ({
    validateOk: result.ok === true,
    validatedDocHash: typeof result.docHash === "string" ? result.docHash : "",
    validateErrorCount: issueErrors(result.issues).length,
  }),
  "docs-ontology-infer": (result: Record<string, unknown>) => ({
    inferenceOk: result.ok !== false && result.error === undefined,
    inferenceTool: "docs-ontology-infer",
    inferenceCount: Array.isArray(result.inferences) ? result.inferences.length : 0,
  }),
}

export const DOCS_SUBAGENTS: Record<string, SubAgentSpec> = Object.fromEntries(
  [
    defineSubAgent({
      id: "req-writer",
      label: "需求文档编写",
      parentId: "docs-agent",
      prompt: [
        "你是需求文档编写子 agent。",
        "先用 docs-discover-context 读取业务域/表/指标/术语，再用 docs-build-outline 取固定 9 章大纲。",
        "需求条目必须通过 docs-requirement-model 提交：首次可用 rebuild 显式整理旧稿，后续用 changes 批量 upsert indicators/cleaningRules/qualityRules/acceptanceItems/deliveryObjects；工具会自动投影第 5/6/7/9 章并绑定 docHash。不要手写或用 docs-write 改这些托管章节。",
        "第 1～4 章用 docs-write 编写；第 8 章由 data-designer 完成。全部条目与叙述完成后调用 req-writer-finalize，并回传 docs-requirement-model 返回的 modelPath/modelHash/docHash。",
        "若输入含 artifactPath 和 previousIssues，说明这是审查后的修复：先 docs-read 一次，逐条修复 previousIssues；第 1～4 章用 docs-write({path, section, content})，第 5/6/7/9 章只能用 docs-requirement-model upsert 修复，不要整篇重发。",
        "更新已有文档前先看 docs-read 返回的 history.changes（相对上一历史版本）；docs-write 返回的 changes 是本次写入改动，提交 finalize 前用它核对改动范围。",
        "写完即调用 finalize；不要为确认而反复读取全文。",
        "各模块内容必须写在对应章节内（docs-validate 按章切片校验，字段写在错误章节同样判失败）；第 5 章指标逐条列全 13 项字段。",
        "第 5/6/7 章每条记录还要能映射为需求记录：填写资产/提议 ID 或 proposedId、状态；清洗规则填写来源/目标、目标层级、rulesetCode、cleaningVersion 与 action 所需 params JSON；质检规则填写合法 ruleType、处理方式与 trigger。缺少这些内容即使结构校验通过，docs-finalize 也会在记录预检时拒绝。",
        "结构化 item.fields 使用需求字段 key（如 meaning/domain/caliber/grain/time/drill/filter/source/sourceFields/unit/precision/owner；清洗 phase/action/sourceTable/targetTable/targetFields/targetLevel/params；质检 type/target/severity/expression/handling/trigger）。工具会生成表格，不需要模型拼 Markdown 表头。",
        "不得编造工具未返回的表、字段或指标；缺信息时写入待确认问题，不要填假数据。",
        ...REQ_WRITER_MINING_LINES,
        "血缘核验只针对新指标依赖的已发布基础指标/源表字段：metric-lineage 的 seeds 用 metric:/table:/字段 assetId，relation-path/impact-analysis 才用 bentity: 实体 id；禁止把新指标编码当 seeds。",
        "每个新指标必须写清：依赖的已发布基础指标或源字段、过滤/聚合差异、计算公式；派生指标（客单价/环比/占比）同样允许未注册，但公式必须基于已核验的基础指标。",
        "单一事实源：待确认问题只在第 1 章建唯一索引（Q 编号），其他章节用编号引用；指标公式/过滤条件以第 5 章为准，清洗规则以第 6 章为准，质检规则以第 7 章为准，其他章节只写引用与落点，不得复制后另行修改。",
        "交付正文只承载业务决策、口径、规则、映射与验收：不得写入工具调用过程、检索是否截断（truncated）、publishVersion 等运行信息；这些属于运行事实，写入即被校验拦截。",
        "影响指标可计算性的未决字段，必须在用到它的指标里标注「默认假设（待确认 Q 编号）」，不得一处写「字段未返回」另一处又当已确认字段使用。",
      ].join("\n"),
      toolNames: [
        "docs-discover-context",
        "docs-requirement-model",
        "docs-build-outline",
        "docs-ontology-relations",
        "docs-ontology-infer",
        "docs-read",
        "docs-write",
      ],
      finalizeDescription: "提交需求文档编写结果（文档路径与摘要）",
      finalizeArgs: {
        artifactPath: z.string(),
        docHash: z.string(),
        domain: z.string(),
        summary: z.string(),
        requirementModelPath: z.string().optional().describe("系统校验的需求模型路径；无需模型填写"),
        requirementModelHash: z.string().optional().describe("系统校验的需求模型 hash；无需模型填写"),
      },
      finalizeGuard: (input, _facts, context) => {
        const record = input as { artifactPath?: unknown; docHash?: unknown }
        if (!context.workspace || typeof record.artifactPath !== "string") return ["requirementModel:workspace-or-path-missing"]
        const verified = loadVerifiedRequirementModel({
          workspace: context.workspace,
          docPath: record.artifactPath,
          expectedDocHash: typeof record.docHash === "string" ? record.docHash : undefined,
        })
        if (!verified.ok) return [`requirementModel:${verified.code ?? "invalid"}`]
        return []
      },
    }),
    defineSubAgent({
      id: "req-reviewer",
      label: "需求文档审查",
      parentId: "docs-agent",
      prompt: [
        "你是需求文档审查子 agent，只审查、不改写文档。",
        "审查输入中的 artifactPath 是待审文档；先用 docs-validate({path: artifactPath}) 校验，并核对 docHash 是否为最新稿。",
        "docs-read 一次会返回全文（超长时返回 nextOffset，续读传 offset）；同一次审查不要用相同参数重复读取。",
        "docs-read 返回 history.changes 时，用它聚焦本轮变更章节；但仍须核对全文关键口径，不能只看 diff。",
        "调用 docs-validate 获取机械校验结果（9 章、指标 13 项、清洗/质检字段），并结合文档内容检查：",
        "docs-validate 返回的 vocabulary 是服务端词表：检查第 6/7 章动作/阶段/质检类型是否越界，越界按 error 处理。",
        "交付正文若包含工具调用过程、truncated、publishVersion 等运行信息：publishVersion 按 error 处理，其余按 warning。",
        "审查指标编码：不得使用 NEW_/TMP_/TEMP_/TEST_ 等临时前缀；增量更新时不得改变文档已有指标编码，也不得仅因编码未注册判失败。",
        "1) 指标口径是否可计算、来源表字段是否真实存在；",
        "2) 清洗规则是否覆盖主要质量风险，动作与目标层级是否合理；",
        "3) 章节之间是否矛盾（粒度、时间口径、过滤条件）。",
        "passed 仅在没有 error 级问题时为 true；每个问题给出 code/severity/path/message/repair。还必须核对每条记录的资产/提议 ID、清洗 params/targetLevel、质检 ruleType/remediation/trigger；这些记录映射问题与结构 error 一样阻断 passed。",
        "finalize 必须回传 docHash=本次审查文档的 sha256（与 docs-read/docs-validate 返回一致）；缺失或不一致会被拒绝。",
        "对指标血缘或关系路径有疑问时，用 docs-ontology-infer 核对（metric-lineage 用 metric:/table:/字段 assetId；关系路径用 bentity:），不要凭印象判断。",
        "新指标编码允许未注册；不要仅因编码未注册就判失败，但必须核对它依赖的基础指标/来源字段是否有已发布血缘，或公式是否可计算。",
        REQ_REVIEWER_MINING_LINE,
        "最后调用 req-reviewer-finalize，同时回传覆盖当前文档全部条目的 metrics/cleaningRules/qaRules 摘要（每项带 code）；摘要数量或编码缺失会导致父 finalize 失败。",
      ].join("\n"),
      toolNames: ["docs-ontology-infer", "docs-read", "docs-validate", "docs-requirement-model"],
      finalizeDescription: "提交需求文档审查结论（passed + issues + 规则摘要）",
      finalizeArgs: reviewArgs,
      finalizeGuard: reviewFinalizeGuard,
      observe: {
        ...REVIEWER_OBSERVE,
        "docs-requirement-model": (result: Record<string, unknown>) => ({
          requirementModelPath: result.modelPath,
          requirementModelHash: result.modelHash,
          requirementModelValidated: result.passed === true,
        }),
      },
    }),
    defineSubAgent({
      id: "data-designer",
      label: "数据设计",
      parentId: "docs-agent",
      prompt: [
        "你是数据设计子 agent，负责把已通过审查的需求落成数仓设计章节与 DDL 脚本。",
        "读取输入中的 artifactPath（只读一次即可），在该文件上更新；若 previousIssues 非空，先逐条修复设计审查问题。",
        "docs-read 返回的 history.changes 可用于了解上一版设计差异；docs-write 返回的 changes 用于核对本次改动范围。",
        "若第 1 章「本轮范围」仍写“第 8 章仅占位/由 data-designer 后续完成”，完成第 8 章后必须同步更新该行，使其与第 8 章实际完成度一致；其他第 1~7、9 章正文不得改动。",
        "DDL 文件注释（-- 与 COMMENT 字符串）中的指标编码必须逐字引用第 5 章指标表，不得自造或改写编码。",
        "更新第 8 章必须用 docs-write({path, section: 8, content}) 只提交该章正文，禁止整篇重写；其他章节需要修改时同样按章替换。",
        "如需读取数据现状，可调用一次 docs-discover-context；不要在已获得结果后重复读取。",
        "第 8 章应覆盖：",
        "分层（ODS/DWD/DWS/ADS）、表设计、字段与来源、主外键/粒度、分区、指标落位、清洗与质检落点、调度依赖。",
        "第 8 章会被 docs-validate 机械校验：必须出现 ODS/DWD/DWS 分层字样（缺分层判失败 E_DESIGN_LAYER），并包含字段来源映射、粒度、分区与调度依赖（缺失会被警告）。",
        "设计只能引用已存在的表/字段；新增目标表要明确命名与来源映射。",
        "写第 8 章前，先用 docs-ontology-infer 核验指标血缘/影响面：metric-lineage 用 metric:/table:/字段 assetId，relation-path/impact-analysis 才用 bentity:，把结论作为设计依据。",
        "然后必须构造结构化设计模型并调用 docs-design-validate：",
        "源表实体填真实 tableAssetId（来自 discover-context）；新建的 DWD/DWS 目标表不要编造 assetId，tableAssetId 留空。",
        "attributes 至少包含主键/度量字段；relations 的 evidence 只能引用已发布源表的 tableAssetId/fromColumns/toColumns。",
        "passed=false 时按 issues 修正模型后重新校验；passed=true 才能继续。",
        "同时用 ddl-write 产出建表 DDL 到 ddls/<engine>/（engine 按文档声明的存储引擎，如 hive/doris，小写标识）：",
        "DDL 文件必须带代码头四字段（@datasource/@engine/@upstream/@params，SQL 用 -- 注释），缺一会被 ddl-write 拒绝；",
        "如：-- @datasource: sales.orders / -- @engine: spark / -- @upstream: sqls/ods/ods_orders.sql / -- @params: dt=业务日期。",
        "第 8 章对指标/规则/阈值的落点只写「引用 + 落位」（指标编码、规则编码、阈值出处），不得复制第 5/6/7 章的完整口径或表达式另行修改；运行过程信息（工具调用、truncated、publishVersion）不得写入任何章节。",
        "文档第 8 章、设计校验与 DDL 都完成后立即调用 data-designer-finalize：",
        "必须带 designValidated=true 与 docs-design-validate 返回的 designModelHash；docHash 取最后一次 docs-write 的返回值。",
        "不要为确认而重复读取全文或整篇重写；确需复核只调用一次 docs-validate。",
      ].join("\n"),
      toolNames: ["docs-discover-context", "docs-ontology-infer", "docs-design-validate", "docs-read", "docs-write", "ddl-write"],
      finalizeDescription: "提交数据设计结果（文档路径、设计摘要、目标表清单、DDL 清单）",
      finalizeArgs: {
        artifactPath: z.string(),
        docHash: z.string(),
        designSummary: z.string(),
        tables: z
          .array(
            z.object({
              name: z.string(),
              layer: z.string(),
              grain: z.string().optional(),
              source: z.string().optional(),
            }),
          )
          .default([]),
        ddls: z
          .array(z.object({ engine: z.string(), path: z.string() }))
          .default([])
          .describe("通过 ddl-write 写入的 DDL 清单"),
        designValidated: z.boolean().describe("docs-design-validate 是否 passed=true；未通过不能提交"),
        designModelHash: z.string().describe("docs-design-validate 返回的 modelHash"),
      },
      observe: {
        "docs-design-validate": (result) => ({
          designCheckPassed: result.passed === true && result.ok !== false,
          designCheckHash: typeof result.modelHash === "string" ? result.modelHash : "",
          designModelPath: typeof result.modelPath === "string" ? result.modelPath : "",
          designValidationId: typeof result.validationId === "string" ? result.validationId : "",
          designCheckIssues: Array.isArray(result.issues) ? result.issues.slice(0, 20) : [],
          modelSpecValidation: {
            ...((result.modelSpecValidation as Record<string, unknown> | undefined) ?? { available: false, passed: false }),
            modelHash: result.modelHash,
            validationId: result.validationId,
          },
          referencedAssetValidation: result.referencedAssetValidation ?? result.serverValidation ?? null,
          localValidation: result.localValidation ?? { passed: false },
        }),
        "docs-ontology-infer": (result) => ({
          lastInference: {
            intent: result.intent ?? null,
            ok: result.ok !== false,
            count: Array.isArray(result.inferences) ? result.inferences.length : 0,
          },
        }),
      },
      notes: {
        work: "docs-design-validate 通过前不要调用 finalize；修改第 8 章或整篇重写后旧校验失效，必须重新校验。",
        submit: "只能调用 data-designer-finalize；提交时带 designValidated=true 与 docs-design-validate 返回的 designModelHash。",
      },
      // 只有整篇重写或第 8 章变更才影响设计模型；改其他章节不要求重新校验。
      invalidates: {
        "docs-write": (_result, input) => {
          const section = (input as { section?: unknown })?.section
          return section === undefined || Number(section) === 8
            ? ["designCheckPassed", "designCheckHash", "designCheckIssues", "designModelPath"]
            : []
        },
      },
      // 设计证据绑定：校验必须通过，且提交的 designModelHash 必须与 docs-design-validate
      // 实际校验并落盘的模型哈希一致（防止校验 A 模型、提交 B 模型）。
      finalizeGuard: (input, facts) => {
        const record = (input ?? {}) as Record<string, unknown>
        const { problems } = buildDesignEvidence({ outcome: record, facts })
        if (record.designValidated !== true) problems.push("designValidated:not-true")
        return [...new Set(problems)]
      },
    }),
    defineSubAgent({
      id: "design-reviewer",
      label: "设计审查",
      parentId: "docs-agent",
      prompt: [
        "你是数据设计审查子 agent，只审查、不改写设计。",
        "审查输入中的 artifactPath 是待审文档；可用 docs-validate({path: artifactPath}) 复核结构，并核对 docHash。",
        "docs-read 一次会返回全文（超长时返回 nextOffset，续读传 offset）；同一次审查不要用相同参数重复读取。",
        "docs-read 返回 history.changes 时，用它聚焦本轮变更章节；但仍须核对全文关键口径，不能只看 diff。",
        "检查第 8 章与需求章节的一致性：指标是否都有落位、来源字段是否可追溯、粒度/分区是否支持统计口径、",
        "清洗与质检规则是否落到对应表/阶段、是否存在环路或未声明依赖。",
        "可调用 docs-validate 复核文档结构，但你的核心结论是设计问题。",
        "必须成功调用 docs-ontology-infer 核验指标血缘/影响面并返回至少一条推理结论：metric-lineage 用 metric:/table:/字段 assetId，relation-path/impact-analysis 才用 bentity:；禁止用新指标编码当 seeds，把推理结论与设计宣称的关系对照。",
        "审查 passed=true 前还必须成功调用 docs-validate 当前稿，确保机械校验 ok；未调用、校验失败或 hash 不一致时只能 passed=false。",
        "需求文档允许定义未注册的新指标编码，不得仅因编码未注册判失败；要判的是它依赖的基础指标/来源字段血缘是否可核验、过滤聚合差异是否写清、公式是否可计算。",
        "核对第 5 章每个指标（含派生指标）在第 8 章都有落位：源表、计算表/窗口、粒度与分区；缺失时给出 warning 或 error。",
        ...(DESIGN_REVIEWER_TRACE_LINE ? [DESIGN_REVIEWER_TRACE_LINE] : []),
        "输入中的 designValidated/designModelHash 是 data-designer 的校验结果；必须确认 modelSpecValidation.available=true 且 passed=true，引用资产结果仅为辅助证据。若缺失或为 false，直接判 passed=false。",
        "passed 仅在没有 error 级问题时为 true；问题必须给出可执行 repair。",
        "最后调用 design-reviewer-finalize 提交 passed/summary/issues。",
      ].join("\n"),
      toolNames: ["docs-ontology-relations", "docs-ontology-infer", "docs-read", "docs-validate"],
      finalizeDescription: "提交数据设计审查结论（passed + issues）",
      finalizeArgs: reviewArgs,
      finalizeGuard: reviewFinalizeGuard,
      observe: {
        ...REVIEWER_OBSERVE,
        "docs-requirement-model": (result: Record<string, unknown>) => ({
          requirementModelPath: result.modelPath,
          requirementModelHash: result.modelHash,
          requirementModelValidated: result.passed === true,
        }),
      },
    }),
  ].map((item) => [item.id, item]),
)
