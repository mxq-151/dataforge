/**
 * 合并文档结构：一份文档 =「分析需求」+「数仓设计」两部分。
 *
 * 边界：
 * - 第 1 部分「分析需求」面向业务方，只描述业务语义（指标口径、清洗含义、质检规则、使用方式）；
 * - 第 2 部分「数仓设计」面向数据工程，描述物理实现（分层、物理表、源表血缘）。
 *
 * 两部分都由结构化需求模型托管投影；本文件只定义章节骨架与占位文案。
 */

export interface MergedDocumentSection {
  /** 章节编号，如 1.4 / 2.1。 */
  no: string
  title: string
  /** true = 由需求模型托管投影；false = 允许 Agent/用户自由撰写。 */
  managed: boolean
  /** 自由章节的初始占位文案。 */
  placeholder: string
}

export interface MergedDocumentPart {
  no: number
  title: string
  sections: MergedDocumentSection[]
}

export const MERGED_DOCUMENT_MARKER = '<!-- DATAFORGE_DOC_FORMAT: merged-v1 -->'

export const ANALYSIS_SECTIONS: MergedDocumentSection[] = [
  { no: '1.1', title: '业务背景与目标', managed: false, placeholder: '请描述业务背景、目标和范围边界。' },
  { no: '1.2', title: '数据现状与数据探索', managed: false, placeholder: '请列出已确认的数据源、表和字段。' },
  { no: '1.3', title: '业务域与主题划分', managed: false, placeholder: '请描述业务域与主题划分。' },
  { no: '1.4', title: '指标定义', managed: true, placeholder: '（由结构化需求模型投影）' },
  { no: '1.5', title: '数据清洗', managed: true, placeholder: '（由结构化需求模型投影）' },
  { no: '1.6', title: '质检规则', managed: true, placeholder: '（由结构化需求模型投影）' },
  { no: '1.7', title: '使用方式', managed: true, placeholder: '（由结构化需求模型投影）' },
  { no: '1.8', title: '验收标准', managed: true, placeholder: '（由结构化需求模型投影）' },
  { no: '1.9', title: '时效、口径与假设', managed: false, placeholder: '请说明口径假设、时效、精度和待确认事项。' },
  { no: '1.10', title: '待确认问题索引', managed: true, placeholder: '（由结构化需求模型投影）' },
]

export const DESIGN_SECTIONS: MergedDocumentSection[] = [
  { no: '2.1', title: '数仓分层', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.2', title: '指标定义', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.3', title: '数据清洗', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.4', title: '质检规则', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.5', title: '值域定义', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.6', title: '字段层级', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.7', title: '字段别名', managed: true, placeholder: '（待设计轮定义）' },
]

export const MERGED_DOCUMENT_PARTS: MergedDocumentPart[] = [
  { no: 1, title: '分析需求', sections: ANALYSIS_SECTIONS },
  { no: 2, title: '数仓设计', sections: DESIGN_SECTIONS },
]

export const MERGED_DOCUMENT_INTRO = [
  '> 本文档合并两部分：**1. 分析需求**用业务语言描述要做什么（面向业务方评审）；',
  '> **2. 数仓设计**用技术语言描述如何实现（面向数据工程）。',
  '> 业务条目经 docs_designDoc upsert/finalize 维护，分层与物理表映射经',
  '> docs_designDoc operation=design 维护；请勿手改托管表格。',
].join('\n')
