/**
 * 合并文档结构：一份文档 =「分析需求」+「数仓设计」两部分。
 *
 * 边界：
 * - 第 1 部分「分析需求」面向业务方，只保留自由叙述与交付/验收/待确认清单，不再重复指标/清洗/质检表格；
 * - 第 2 部分「数仓设计」面向数据工程，2.2~2.7 每节只有一张表，列头与格式对齐后端
 *   DesignDocContractParser（语料上传后由后端重新解析 2.2~2.7 章节）。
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

export const MERGED_DOCUMENT_MARKER = '<!-- DATAFORGE_DOC_FORMAT: merged-v2 -->'
/** 旧合并文档标记：仅用于识别并迁移到 merged-v2 布局。 */
export const LEGACY_MERGED_DOCUMENT_MARKER = '<!-- DATAFORGE_DOC_FORMAT: merged-v1 -->'

export const ANALYSIS_SECTIONS: MergedDocumentSection[] = [
  { no: '1.1', title: '业务背景与目标', managed: false, placeholder: '请描述业务背景、目标和范围边界。' },
  { no: '1.2', title: '数据现状与数据探索', managed: false, placeholder: '请列出已确认的数据源、表和字段。' },
  { no: '1.3', title: '业务域与主题划分', managed: false, placeholder: '请描述业务域与主题划分。' },
  { no: '1.4', title: '使用方式', managed: true, placeholder: '（由结构化设计文档模型投影）' },
  { no: '1.5', title: '验收标准', managed: true, placeholder: '（由结构化设计文档模型投影）' },
  { no: '1.6', title: '时效、口径与假设', managed: false, placeholder: '请说明口径假设、时效、精度和待确认事项。' },
  { no: '1.7', title: '待确认问题索引', managed: true, placeholder: '（由结构化设计文档模型投影）' },
]

export const DESIGN_SECTIONS: MergedDocumentSection[] = [
  { no: '2.1', title: '数仓分层', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.2', title: '指标定义', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.3', title: '数据清洗', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.4', title: '质检规则', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.5', title: '值域定义', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.6', title: '字段层级', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.7', title: '字段别名', managed: true, placeholder: '（待设计轮定义）' },
  { no: '2.8', title: '物理实现映射', managed: true, placeholder: '（暂无物理实现映射）' },
]

export const MERGED_DOCUMENT_PARTS: MergedDocumentPart[] = [
  { no: 1, title: '分析需求', sections: ANALYSIS_SECTIONS },
  { no: 2, title: '数仓设计', sections: DESIGN_SECTIONS },
]

export const MERGED_DOCUMENT_INTRO = [
  '> 本文档合并两部分：**1. 分析需求**用业务语言描述要做什么（面向业务方评审）；',
  '> **2. 数仓设计**用技术语言描述如何实现（面向数据工程）。',
  '> 指标定义、数据清洗、质检规则、值域定义、字段层级、字段别名只在第 2 部分各保留唯一一张表，',
  '> 表间关联统一在 2.1 承载，清洗/质检物理映射与指标时间绑定统一在 2.8（2.8.1/2.8.2/2.8.3）承载；',
  '> 列头与单元格格式按 2.1~2.8 规范固定（2.2~2.7 供后端语料解析），',
  '> 第 1 部分不再重复建表。本文档是设计与结构化模型的唯一事实源：可按模块审阅、行级修订，',
  '> 写入前由 docs_designDoc validate 校验列头/单元格格式与引用闭合。',
].join('\n')
