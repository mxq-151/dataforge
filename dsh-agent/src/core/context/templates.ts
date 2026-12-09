/** 文档骨架模板（01 §6）：REQ M0–M4 / DW N0–N6；与本体实体载体规范一致。
 * 模板列与 schema 同步器产物联动演进；此处为初始骨架（确定性落位）。
 */

export interface DocTemplate {
  kind: "requirement" | "design"
  fileName: (args: { date: string; seq?: string; domain: string; version?: string }) => string
  modules: Array<{ id: string; title: string; body: string[] }>
}

export const REQ_TEMPLATE: DocTemplate = {
  kind: "requirement",
  fileName: ({ date, seq }) => `docs/REQ-${date}-${seq ?? "01"}.requirement.md`,
  modules: [
    { id: "M0", title: "需求元信息", body: ["| key | value |", "|---|---|", "| requirementId | |", "| 提出人 | |", "| 时间 | |"] },
    { id: "M1", title: "业务背景与目标", body: [""] },
    { id: "M2", title: "数据源清单", body: ["| entityId | 系统 | 库表 | 字段 | 增量方式 |", "|---|---|---|---|---|"] },
    { id: "M3", title: "数据指标需求", body: ["| entityId | 名称 | 口径 | 维度 | 粒度 |", "|---|---|---|---|---|"] },
    { id: "M4", title: "待确认问题", body: ["| entityId | 问题 | 状态 |", "|---|---|---|"] },
  ],
}

export const DW_TEMPLATE: DocTemplate = {
  kind: "design",
  fileName: ({ domain, version }) => `docs/DW-${domain}.v${version ?? 1}.design.md`,
  modules: [
    { id: "N0", title: "设计元信息", body: ["| key | value |", "|---|---|", "| designVersion | 1 |", "| 关联REQ | |", "| 本体发布版本 | |"] },
    { id: "N1", title: "数仓分层与表清单", body: ["| entityId | layerCode | engine | tableKind | 唯一性 |", "|---|---|---|---|---|"] },
    { id: "N2", title: "建表语句", body: [] },
    { id: "N3", title: "清洗规则", body: [] },
    { id: "N4", title: "质检规则", body: ["| entityId | 规则类型 | 检测对象 | 检测列 | 失败处置 |", "|---|---|---|---|---|"] },
    { id: "N5", title: "指标口径明细", body: ["| entityId | 名称 | 单位 | 可加性 | 来源表 |", "|---|---|---|---|---|"] },
    { id: "N6", title: "血缘与交付", body: ["| entityId | 上下游 | 产出任务 | 交付物 | 验收 |", "|---|---|---|---|---|"] },
  ],
}

/** 渲染骨架全文。 */
export function renderTemplateDoc(template: DocTemplate, args: { date: string; seq?: string; domain: string; version?: string }): { artifact: string; content: string } {
  const title = template.kind === "requirement" ? `数据开发需求文档` : `数仓设计文档（${args.domain}）`
  const lines: string[] = [`# ${title}`, ""]
  for (const module of template.modules) {
    lines.push(`## ${module.id} ${module.title}`, "", ...module.body, "")
  }
  return { artifact: template.fileName(args), content: lines.join("\n") }
}
