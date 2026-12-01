/** 9 章固定模板、产物路径与主题域目录命名。 */
import path from "node:path"
import { procsRoot } from "../../shared/lib/procs"

export const REQUIREMENT_DOCS_DIR = "requirement-docs"
export const DOC_SUFFIX = "_开发需求.md"
export const PLACEHOLDER_NEED_INPUT = "需用户提供该章节内容"

/**
 * 套件版本（文档头「生成方式」引用；kit.json kitVersion 必须与此一致，
 * kit-version.test.ts 做漂移守卫——改版本时两处一起改）。
 */
export const KIT_VERSION = "3.8.0"

export type ChapterId = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9

export type ChapterDef = {
  id: ChapterId
  title: string
  /** 该章的主要本体实体来源（渲染/审查提示用） */
  entities: string[]
}

/**
 * 9 章模板与本体实体来源（对齐本体词表 v1.22）。
 * v1.22 已下线 BusinessProcess：业务建模改用 BusinessEntity/BusinessRelation，
 * 表级血缘改用 LineageEdge；业务归属仍用 BusinessDomain，时效要求由
 * Metric.refresh + DataTask 拓扑推导。
 */
export const CHAPTERS: ChapterDef[] = [
  { id: 1, title: "需求背景", entities: ["BusinessGoal", "BusinessDomain"] },
  { id: 2, title: "可分析场景", entities: ["AnalyticScene", "BusinessEntity", "BusinessRelation"] },
  { id: 3, title: "数据指标", entities: ["Metric", "Dimension", "SourceField"] },
  { id: 4, title: "数据范围与加工逻辑", entities: ["SourceEntity", "SourceField", "DataTask", "LineageEdge"] },
  { id: 5, title: "数据时效要求", entities: ["Metric", "DataTask"] },
  { id: 6, title: "数据输出方式", entities: ["DeliveryObject", "Metric"] },
  { id: 7, title: "质量检查要求", entities: ["CleaningRule", "CleaningVersion", "QualityRule"] },
  { id: 8, title: "优先级与验收标准", entities: ["AcceptanceItem"] },
  { id: 9, title: "待确认问题", entities: ["OpenQuestion"] },
]

/** 第 9 章固定分类顺序（与本体 questionCategories 对齐；v1.17 含 quality-gap）。 */
export const QUESTION_CATEGORIES = [
  "caliber",
  "data-availability",
  "data-quality",
  "source-attribution",
  "scope",
  "sla",
  "permission-compliance",
  "technical",
  "quality-gap",
  "other",
] as const

export type QuestionCategory = (typeof QUESTION_CATEGORIES)[number]

const CATEGORY_ALIASES: Record<string, QuestionCategory> = {
  caliber: "caliber",
  口径: "caliber",
  "data-availability": "data-availability",
  数据可得性: "data-availability",
  "data-quality": "data-quality",
  数据质量: "data-quality",
  "source-attribution": "source-attribution",
  来源与归属: "source-attribution",
  scope: "scope",
  交付范围: "scope",
  sla: "sla",
  时效与调度: "sla",
  "permission-compliance": "permission-compliance",
  权限合规: "permission-compliance",
  technical: "technical",
  技术实现: "technical",
  "quality-gap": "quality-gap",
  质量缺口: "quality-gap",
  other: "other",
  其他: "other",
}

export function normalizeCategory(raw: unknown): QuestionCategory {
  const key = String(raw ?? "").trim()
  return CATEGORY_ALIASES[key] ?? CATEGORY_ALIASES[key.toLowerCase()] ?? "other"
}

export function categoryLabel(category: QuestionCategory): string {
  const labels: Record<QuestionCategory, string> = {
    caliber: "口径定义",
    "data-availability": "数据可得性",
    "data-quality": "数据质量",
    "source-attribution": "来源与归属",
    scope: "交付范围",
    sla: "时效与调度",
    "permission-compliance": "权限合规",
    technical: "技术实现",
    "quality-gap": "质量缺口",
    other: "其他",
  }
  return labels[category]
}

/** 主题域目录名：保留中文语义，只去掉路径分隔符与控制字符。同名域追加域码。 */
export function safeDomainDirName(name: string | undefined | null): string {
  const cleaned = String(name ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .trim()
  return (cleaned || "待定").slice(0, 40)
}

export function uniqueDomainDirNames(domains: Array<{ code: string; name: string }>): Map<string, string> {
  const used = new Map<string, string>()
  const taken = new Set<string>()
  for (const domain of domains) {
    let dir = safeDomainDirName(domain.name)
    if (taken.has(dir)) dir = safeDomainDirName(`${domain.name}-${domain.code}`)
    let suffix = 2
    while (taken.has(dir)) {
      dir = safeDomainDirName(`${domain.name}-${domain.code}-${suffix}`)
      suffix += 1
    }
    taken.add(dir)
    used.set(domain.code, dir)
  }
  return used
}

export function requirementDocsDir(root: string): string {
  return path.join(root, REQUIREMENT_DOCS_DIR)
}

export function domainDocDir(root: string, dirName: string): string {
  return path.join(requirementDocsDir(root), dirName)
}

export function domainDocPath(root: string, dirName: string): string {
  return path.join(domainDocDir(root, dirName), `${dirName}${DOC_SUFFIX}`)
}

export function procsReqDocRoot(root: string): string {
  return path.join(procsRoot(root), "req-doc")
}

/** 交付映射查看器固定读这个文件（handoff v2）。 */
export function handoffPath(root: string): string {
  return path.join(procsReqDocRoot(root), "handoff.json")
}

export function makeRunId(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(
    now.getMinutes(),
  )}${pad(now.getSeconds())}`
  const rand = Math.random().toString(36).slice(2, 6)
  return `req-${stamp}-${rand}`
}
