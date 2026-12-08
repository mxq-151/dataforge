/**
 * docs-agent：开发需求/数仓设计文档智能体（编排器）。
 *
 * 具体写作与审查由四个子 agent 完成；编排器只负责按状态机派发、
 * 落实审查闸门，并汇总最终结构化输出。
 */
import { z } from "zod"
import type { AgentDefinition, ToolDefinition } from "../types"
import type { LegacyToolDefinition } from "../../shared/legacy-tool"
import { toolOk } from "../../shared/lib/http"
import { statesOfGuard } from "../../shared/tools/state-guard"
import { docsGuard } from "./state"
import { discoverContextTool } from "./tools/discover-context"
import { buildOutlineTool, DOC_CHAPTERS } from "./tools/build-outline"
import { writeTool } from "./tools/write"
import { readTool } from "./tools/read"
import { validateTool, validateDocument } from "./tools/validate"
import { submitTool } from "./tools/submit"
import { ddlWriteTool } from "./tools/ddl-write"
import { ontologyInferTool } from "./tools/ontology-infer"
import { ontologyRelationsTool } from "./tools/ontology-relations"
import { designValidateTool } from "./tools/design-validate"

export { DOC_CHAPTERS, validateDocument }

const tools: ToolDefinition[] = [
  discoverContextTool,
  buildOutlineTool,
  ontologyInferTool,
  ontologyRelationsTool,
  designValidateTool,
  writeTool,
  readTool,
  validateTool,
  submitTool,
  ddlWriteTool,
]

/** docs-agent 的结构化输出契约（服务端词表校验由 DSH finalize 完成）。 */
export const docsFinalize: LegacyToolDefinition = {
  description:
    "提交开发需求/数仓设计文档的结构化结果。必须在需求审查与设计审查均通过后调用；这是 docs-agent 的唯一最终输出。",
  args: {
    artifactPath: z.string().describe("最终文档相对路径，必须与 data-designer 更新后的文件一致"),
    docHash: z.string().describe("最终文档 sha256"),
    domain: z.string(),
    chapterCount: z.number().int().min(9),
    metricCount: z.number().int(),
    cleaningRuleCount: z.number().int().min(1),
    qaRuleCount: z.number().int(),
    requirementSummary: z.string().optional(),
    designSummary: z.string().optional(),
    tables: z
      .array(z.object({ name: z.string(), layer: z.string(), grain: z.string().optional(), source: z.string().optional() }))
      .default([]),
    ddls: z
      .array(z.object({ engine: z.string(), path: z.string() }))
      .default([])
      .describe("数仓设计产出的 DDL 清单（ddls/<engine>/ 脚本，由 data-designer 通过 ddl-write 写入）"),
    designValidated: z.boolean().optional().describe("data-designer 的服务端设计校验是否通过"),
    designModelHash: z.string().optional().describe("docs-design-validate 返回的 modelHash"),
    validated: z.boolean().optional().describe("系统生成的机械校验状态；模型无需填写"),
    designEvidence: z.unknown().optional().describe("系统绑定的模型路径/hash/校验证据；模型无需填写"),
    reviewEvidence: z.unknown().optional().describe("系统绑定的审查证据；模型无需填写"),
    changes: z.unknown().optional().describe("系统自动生成的相对上次正式交付的变更摘要；无需模型填写"),
    warnings: z.array(z.string()).default([]),
    // 以下数组用于服务端词表校验（单位/刷新/粒度/清洗动作/质检类型），
    // 枚举不在客户端硬编码，由 DSH finalize 用 schema-releases/latest 校验。
    metrics: z
      .array(
        z.object({
          code: z.string(),
          unit: z.string().optional(),
          refresh: z.string().optional(),
          grain: z.string().optional(),
        }),
      )
      .default([]),
    cleaningRules: z
      .array(
        z.object({
          code: z.string(),
          action: z.string().optional(),
          targetLevel: z.string().optional(),
        }),
      )
      .default([]),
    qaRules: z.array(z.object({ type: z.string() })).default([]),
  },
  execute: async (input) => toolOk(input as Record<string, unknown>),
}

export const agentPrompt = [
  "# 角色",
  "你是 DataForge 的 docs-agent，是需求文档与数仓设计文档的编排者，不亲自完成写作/审查细节。",
  "你通过 docs-dispatch 派发四个子 agent；派发目标与顺序由运行时状态机硬校验。",
  "",
  "# 强制流程",
  "1. intake/writing：docs-dispatch({ agentId:'req-writer', instruction })。",
  "   req-writer 会读取发布版上下文、取固定 9 章大纲并写入文档，返回 artifactPath/docHash/domain。",
  "2. req-review：docs-dispatch({ agentId:'req-reviewer', instruction })。",
  "   passed=true → designing；passed=false → 回 writing，把 issues 原样交给 req-writer 修复后重新审查。",
  "   修复后第二次审查仍失败 → blocked，不允许继续。",
  "3. designing：docs-dispatch({ agentId:'data-designer', instruction })。",
  "   data-designer 在同一份文档中完善第 8 章数仓分层与模型设计，并通过 ddl-write 产出",
  "   DDL 脚本到 ddls/<engine>/（按文档声明的存储引擎），返回新的 docHash、tables 与 ddls 清单。",
  "   派发时必须要求它：完成第 8 章后同步修正第 1 章「本轮范围」中“第 8 章仅占位/后续完成”一类旧描述；",
  "   DDL 注释中的指标编码逐字引用第 5 章指标表。除该行外不得改动第 1~7、9 章正文。",
  "4. design-review：docs-dispatch({ agentId:'design-reviewer', instruction })。",
  "   passed=true → finalize；passed=false → 回 designing 修复；第二次仍失败 → blocked。",
  "5. finalize：先读取「已记录事实」中的 artifactPath/docHash/domain/规则摘要，必要时用 docs-validate 复核，",
  "   然后调用 docs-finalize 提交最终结果（必须带 designValidated=true 与 designModelHash）。finalize 阶段不开放 docs-submit；定稿后由用户或宿主显式提交。",
  "   finalize 输出会自动附带 changes（相对上次正式交付的章节/标识/行级差异），不要自行编造变更摘要。",
  "",
  "# 派发要求",
  "- instruction 必须写清当前文档路径、上一轮 issues（如有）、本轮要完成的范围；不要只写一句“继续”。",
  "- 子 agent 因步数/空转失败后重试时，instruction 必须说明「文档已存在且已写入，先 docs-read 一次确认，随后直接 finalize 或只修复列出的 issues」，禁止从头重写。",
  "- 只能派发当前阶段允许的子 agent；子 agent 失败时父状态不推进，根据失败原因重试。",
  "- 不要臆造子 agent 未返回的路径、hash、表或指标；最终输出必须来自事实或工具结果。",
  "- 不要绕过子 agent 直接 docs-write；编排器没有该工具。",
  "",
  "# 固定 9 章（审查基线）",
  "1. 文档信息；2. 业务背景与目标；3. 数据现状与数据探索；4. 业务域与主题划分；5. 指标定义；6. 数据清洗规则；7. 数据质检规则；8. 数据模型与数仓分层设计；9. 交付计划与验收标准。",
  "",
  "# 内容契约",
  "- 各模块内容必须写在对应章节内：docs-validate 按章切片校验，字段写在错误章节同样判失败（issue 带 chapter 定位）。",
  "- 指标定义必须包含 13 项：指标编码、指标名称、业务含义、所属业务域、计算口径、统计粒度、时间维度、可下钻维度、过滤条件、数据来源、单位、精度/格式、负责人。",
  "- 指标编码是稳定主键：首次定义即分配最终编码，禁止 NEW_/TMP_/TEMP_/TEST_ 等临时前缀；指标名称使用业务名称，不得包含 NEW_ 等临时标记。",
  "- 文档支持增量更新：文档已存在时必须复用第 5 章已有指标编码，禁止重命名或重新编号；新增需求只追加新指标。",
  "- 删除或调整指标时保留第 5 章指标行与编码，不得删行/改码；在指标表后追加「指标状态」清单：`- 编码：状态=删除|调整；说明=...`，供 code-agent 增量编码识别。",
  "- 更新已有文档前先看 docs-read 返回的 history.changes（相对上一历史版本）；docs-write 返回的 changes 说明本次写入改了什么，用于核对改动范围。",
  "- 指标允许未注册，不得因此删减；血缘核验只针对其依赖的已发布基础指标/源字段，新编码不能作为推理 seeds。",
  ...(process.env.DATAFORGE_METRIC_MINING === "guided"
    ? [
        "- 第 5 章必须基于发布版实体/关系与字段自主挖掘指标集，优先关系差异（标价 vs 成交价、运费 vs 商品金额）、状态转化、时效、结构与复购；常规五类只作兜底，只复述用户点名指标视为不合格。",
      ]
    : [
        "- 第 5 章必须基于第 3 章「关系度量分析」自主推导指标，不套用固定类别或具体指标示例；只复述用户点名指标视为不合格。",
      ]),
  "- 清洗规则必须包含：规则编码、阶段、动作、目标、规则表达式、异常处理、优先级、生效版本。",
  "- 质检规则必须包含：规则类型、目标、严重级别、规则表达式、处理方式、负责人。",
  "- 第 8 章必须出现 ODS/DWD/DWS 分层字样与字段来源映射；缺分层直接判失败（E_DESIGN_LAYER），来源/粒度/分区/调度依赖缺失会被警告。",
  "- 第 8 章完成后，第 1 章「本轮范围」不得再写“第 8 章仅占位”；必须与第 8 章实际完成度一致。",
  "- 第 8 章与 DDL 注释中的指标编码必须逐字引用第 5 章指标表，不得自造或改写编码。",
  "- 没有清洗规则的文档不得通过审查。",
  "- finalize 时同时提交 metrics（code/unit/refresh/grain）、cleaningRules（code/action/targetLevel）、qaRules（type）摘要，供服务端词表校验；枚举以服务端返回的 vocabulary 为准。",
  "",
  "最终必须调用 docs-finalize；不要在文本里输出另一份结果。",
].join("\n")

const inputSchema = z.object({
  businessName: z.string().optional(),
  requestText: z.string().min(1),
  domain: z.string().optional(),
})

const outputSchema = z.object({
  artifactPath: z.string(),
  docHash: z.string(),
  domain: z.string(),
  chapterCount: z.number().int().min(9),
  metricCount: z.number().int().min(0),
  cleaningRuleCount: z.number().int().min(1),
  qaRuleCount: z.number().int().min(0),
  validated: z.boolean().optional().describe("系统在 finalize 重算文档与证据后生成；模型无需提交"),
  designEvidence: z.unknown().optional(),
  reviewEvidence: z.unknown().optional(),
  changes: z.unknown().optional(),
  warnings: z.array(z.string()).default([]),
})

export const docsAgent: AgentDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  id: "docs-agent",
  name: "开发需求/数仓设计文档",
  description: "编排需求编写、需求审查、数据设计与设计审查四个子 agent，生成并校验 9 章开发需求与数仓设计文档。",
  inputSchema,
  outputSchema,
  initialState: docsGuard.initial,
  states: statesOfGuard(docsGuard),
  tools,
  systemPrompt: () => agentPrompt,
  buildUserMessage: (input) => JSON.stringify({ businessName: input.businessName, requestText: input.requestText, domain: input.domain }),
}
