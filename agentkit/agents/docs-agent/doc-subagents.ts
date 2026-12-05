/**
 * docs-agent 的四个子智能体：
 * - req-writer：需求文档编写（数据探索 + 需求章节）
 * - req-reviewer：需求文档审查（9 章/12 项/清洗规则/接地）
 * - data-designer：数据设计（数仓分层、模型、指标/清洗/质检落位）
 * - design-reviewer：设计审查（模型与需求一致性、SQL 可实施性）
 *
 * 每个子 agent 只拥有自己阶段需要的工具；审查结论用 passed/issues 表达，
 * 父编排器依据结论决定前进或回退。
 */
import { z } from "zod"
import { defineSubAgent, type SubAgentSpec } from "../shared/subagent"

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
  qaRules: z.array(z.object({ type: z.string() })).default([]),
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
        "编写完整 Markdown 后用 docs-write 写入工作区；最后调用 req-writer-finalize 提交 artifactPath/docHash/domain/summary。",
        "若输入含 artifactPath 和 previousIssues，说明这是审查后的修复：读取该文件，逐条修复 previousIssues 后覆盖同一路径，不要另起一份。",
        "各模块内容必须写在对应章节内（docs-validate 按章切片校验，字段写在错误章节同样判失败）；第 5 章指标逐条列全 12 项字段。",
        "不得编造工具未返回的表、字段或指标；缺信息时写入待确认问题，不要填假数据。",
      ].join("\n"),
      toolNames: ["docs-discover-context", "docs-build-outline", "docs-read", "docs-write"],
      finalizeDescription: "提交需求文档编写结果（文档路径与摘要）",
      finalizeArgs: {
        artifactPath: z.string(),
        docHash: z.string(),
        domain: z.string(),
        summary: z.string(),
      },
    }),
    defineSubAgent({
      id: "req-reviewer",
      label: "需求文档审查",
      parentId: "docs-agent",
      prompt: [
        "你是需求文档审查子 agent，只审查、不改写文档。",
        "审查输入中的 artifactPath 是待审文档；先用 docs-validate({path: artifactPath}) 校验，并核对 docHash 是否为最新稿。",
        "调用 docs-validate 获取机械校验结果（9 章、指标 12 项、清洗/质检字段），并结合文档内容检查：",
        "1) 指标口径是否可计算、来源表字段是否真实存在；",
        "2) 清洗规则是否覆盖主要质量风险，动作与目标层级是否合理；",
        "3) 章节之间是否矛盾（粒度、时间口径、过滤条件）。",
        "passed 仅在没有 error 级问题时为 true；每个问题给出 code/severity/path/message/repair。",
        "最后调用 req-reviewer-finalize，同时回传 metrics/cleaningRules/qaRules 摘要供服务端词表校验。",
      ].join("\n"),
      toolNames: ["docs-read", "docs-validate"],
      finalizeDescription: "提交需求文档审查结论（passed + issues + 规则摘要）",
      finalizeArgs: reviewArgs,
    }),
    defineSubAgent({
      id: "data-designer",
      label: "数据设计",
      parentId: "docs-agent",
      prompt: [
        "你是数据设计子 agent，负责把已通过审查的需求落成数仓设计章节与 DDL 脚本。",
        "读取输入中的 artifactPath，在该文件上更新；若 previousIssues 非空，先逐条修复设计审查问题。",
        "可再次读取数据现状（docs-discover-context），并使用 docs-write 更新文档第 8 章：",
        "分层（ODS/DWD/DWS/ADS）、表设计、字段与来源、主外键/粒度、分区、指标落位、清洗与质检落点、调度依赖。",
        "第 8 章会被 docs-validate 机械校验：必须出现 ODS/DWD/DWS 分层字样（缺分层判失败 E_DESIGN_LAYER），并包含字段来源映射、粒度、分区与调度依赖（缺失会被警告）。",
        "设计只能引用已存在的表/字段；新增目标表要明确命名与来源映射。",
        "同时用 ddl-write 产出建表 DDL 到 ddls/<engine>/（engine 按文档声明的存储引擎，如 hive/doris，小写标识）：",
        "DDL 文件必须带代码头四字段（@datasource/@engine/@upstream/@params，SQL 用 -- 注释），缺一会被 ddl-write 拒绝；",
        "如：-- @datasource: sales.orders / -- @engine: spark / -- @upstream: sqls/ods/ods_orders.sql / -- @params: dt=业务日期。",
        "完成后调用 data-designer-finalize 提交 artifactPath/docHash/designSummary/tables/ddls。",
      ].join("\n"),
      toolNames: ["docs-discover-context", "docs-read", "docs-write", "ddl-write"],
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
      },
    }),
    defineSubAgent({
      id: "design-reviewer",
      label: "设计审查",
      parentId: "docs-agent",
      prompt: [
        "你是数据设计审查子 agent，只审查、不改写设计。",
        "审查输入中的 artifactPath 是待审文档；可用 docs-validate({path: artifactPath}) 复核结构，并核对 docHash。",
        "检查第 8 章与需求章节的一致性：指标是否都有落位、来源字段是否可追溯、粒度/分区是否支持统计口径、",
        "清洗与质检规则是否落到对应表/阶段、是否存在环路或未声明依赖。",
        "可调用 docs-validate 复核文档结构，但你的核心结论是设计问题。",
        "passed 仅在没有 error 级问题时为 true；问题必须给出可执行 repair。",
        "最后调用 design-reviewer-finalize 提交 passed/summary/issues。",
      ].join("\n"),
      toolNames: ["docs-read", "docs-validate"],
      finalizeDescription: "提交数据设计审查结论（passed + issues）",
      finalizeArgs: reviewArgs,
    }),
  ].map((item) => [item.id, item]),
)
