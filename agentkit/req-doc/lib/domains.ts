/**
 * 主题域划分：以 probe / data-inventory 的真实结果为依据，把库表归到若干业务主题域。
 *
 * 优先顺序（越靠前越可信）：
 * 1. 表详情里的 topic（资产平台已标注的主题）；
 * 2. domainCode（英文域码，没有中文主题时使用）；
 * 3. 表注释 / 表名里的业务关键词聚类（零售/交易等常见主题词表）。
 *
 * 原则：
 * - 纯函数、可重放：同样的输入永远得到同样的域划分与域码；
 * - 每张表都带归属依据（basis + reason），下游能解释「为什么分到这个域」；
 * - 完全没有线索时退化为单一「待定」域，不编造主题。
 */
import { safeDomainDirName } from "./constants"

export type DomainBasis = "topic" | "domainCode" | "comment" | "table-name" | "fallback"

export type DomainTableInput = {
  id?: number
  ref?: string
  name?: string
  comment?: string
  topic?: string
  domainCode?: string
}

export type DomainTable = {
  id?: number
  ref: string
  name: string
  basis: DomainBasis
  /** 一句话说明归属依据（命中字段 + 关键词），供返回值与 domains.json 展示。 */
  reason: string
  /** 若该表是从小域并入「其他数据」，保留原主题域名，便于追溯。 */
  sourceDomain?: string
}

export type DomainGroup = {
  /** 目录显示名，直接作为 requirement-docs/{name}/ 的目录名（已做安全处理）。 */
  name: string
  /** 稳定 ASCII 域码，用于交付映射、handoff 与下游定位。 */
  code: string
  /** 内容归属匹配用关键词（域语义词），用于把指标/交付对象分到域。 */
  keywords: string[]
  tables: DomainTable[]
  /** 合并后的域表数低于下限：结构上仍出完整 9 章，但归属依据是 weak 的。 */
  weak?: boolean
  weakReason?: string
  /** 由哪些小域合并而来（含「其他数据」自身）。 */
  mergedFrom?: string[]
}

/** 主题域下限：少于该表数的域不单独成目录，并入「其他数据」。 */
export const MIN_DOMAIN_TABLES = 3

type ThemeRule = { name: string; keywords: string[] }

/** 常见主题词表：只做「多个词命中取最高分」，不做语义推断。 */
const THEME_RULES: ThemeRule[] = [
  { name: "销售渠道", keywords: ["销售", "退货", "渠道", "目录", "门店", "网店", "网站", "网页", "电商", "订单", "交易"] },
  { name: "客户与会员", keywords: ["客户", "会员", "用户", "家庭", "人口", "收入", "地址", "画像"] },
  { name: "商品与库存", keywords: ["商品", "产品", "库存", "仓库", "存货", "采购", "促销", "配送", "物流", "供应商"] },
  { name: "时间与日历", keywords: ["日期", "时间", "日历", "账期"] },
  { name: "客户服务", keywords: ["呼叫", "客服", "工单", "投诉", "售后"] },
  { name: "财务与结算", keywords: ["财务", "结算", "支付", "发票", "账务", "成本", "回款"] },
  { name: "营销与活动", keywords: ["营销", "活动", "广告", "优惠", "优惠券", "领券"] },
  { name: "风控与合规", keywords: ["风控", "风险", "合规", "审计", "反欺诈"] },
]

const FALLBACK_DOMAIN = "其他数据"
const NO_CLUE_DOMAIN = "待定"

function trim(value: string | undefined | null): string {
  return (value ?? "").replace(/\s+/g, " ").trim()
}

function tableRefOf(table: DomainTableInput): string {
  return trim(table.ref) || trim(table.name) || `table#${table.id ?? "?"}`
}

function tableNameOf(table: DomainTableInput): string {
  const ref = tableRefOf(table)
  const fromRef = ref.split(".").filter(Boolean).pop()
  return trim(table.name) || fromRef || ref
}

/** 表注释只取业务主题词部分：去掉「维度表/事实表/快照事实表/信息表」等结构后缀与括号说明。 */
export function commentSubject(comment: string | undefined | null): string {
  let text = trim(comment)
  if (!text) return ""
  text = text.replace(/[（(].*?[）)]/g, "").trim()
  text = text.replace(/(?:快照)?(?:事实表|维度表|维表|信息表|明细表|数据表|表)$/u, "").trim()
  return text
}

function themeScores(text: string): Array<{ rule: ThemeRule; hits: string[] }> {
  return THEME_RULES.map((rule) => ({ rule, hits: rule.keywords.filter((keyword) => text.includes(keyword)) }))
    .filter((item) => item.hits.length > 0)
    .sort((a, b) => b.hits.length - a.hits.length)
}

/** 每个非 topic/domainCode 表：先用注释，再用表名/别名做关键词打分。 */
function classifyByKeywords(table: DomainTableInput): { name: string | null; basis: DomainBasis; reason: string } {
  const subject = commentSubject(table.comment)
  if (subject) {
    const ranked = themeScores(subject)
    if (ranked.length) {
      return {
        name: ranked[0].rule.name,
        basis: "comment",
        reason: `表注释「${trim(table.comment)}」命中「${ranked[0].hits.join("/")}」`,
      }
    }
  }
  // 展示名可能带括号说明与「表」后缀，先清洗；清洗后为空再退回物理表名。
  const alias = commentSubject(table.name)
  const physical = trim(table.ref).split(".").filter(Boolean).pop() ?? ""
  const nameText = alias || physical || tableNameOf(table)
  const ranked = themeScores(nameText)
  if (ranked.length) {
    return {
      name: ranked[0].rule.name,
      basis: "table-name",
      reason: `表名/别名「${nameText}」命中「${ranked[0].hits.join("/")}」`,
    }
  }
  return { name: null, basis: "fallback", reason: subject ? `表注释「${trim(table.comment)}」未命中主题词` : "无主题注释" }
}

function slugCode(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
  return slug
}

function uniqueCode(base: string, used: Set<string>, index: number): string {
  const seed = base || `domain${index}`
  let code = seed
  let suffix = 2
  while (used.has(code)) {
    code = `${seed}_${suffix}`
    suffix += 1
  }
  used.add(code)
  return code
}

function keywordsOf(name: string): string[] {
  const rule = THEME_RULES.find((item) => item.name === name)
  return [...new Set([name, ...(rule?.keywords ?? [])])]
}

type Bucket = { name: string; basis: DomainBasis; keywords: string[]; tables: DomainTable[] }

type MergeableBucket = Bucket & { weak?: boolean; weakReason?: string; mergedFrom?: string[] }

/**
 * 把库表聚成主题域；返回顺序按表数从多到少、同数按名称排序。
 * 少于 `minTableCount`（默认 MIN_DOMAIN_TABLES）的域并入「其他数据」；
 * 若合并后仍不足下限，只保留一个合并域并标 weak，不生成空壳文档。
 */
export function groupInventoryDomains(
  input: DomainTableInput[] | undefined | null,
  options: { minTableCount?: number } = {},
): DomainGroup[] {
  const tables = (input ?? []).filter((item) => Boolean(tableRefOf(item)))
  if (tables.length === 0) {
    return [{ name: NO_CLUE_DOMAIN, code: "pending", keywords: [NO_CLUE_DOMAIN], tables: [] }]
  }

  const byTopic = new Map<string, Bucket>()
  const byCode = new Map<string, Bucket>()
  const byTheme = new Map<string, Bucket>()

  for (const table of tables) {
    const ref = tableRefOf(table)
    const name = tableNameOf(table)
    const topic = trim(table.topic)
    const domainCode = trim(table.domainCode)

    if (topic) {
      const bucket = byTopic.get(topic) ?? { name: topic, basis: "topic" as const, keywords: [topic], tables: [] }
      bucket.tables.push({ id: table.id, ref, name, basis: "topic", reason: `资产主题 topic=「${topic}」` })
      byTopic.set(topic, bucket)
      continue
    }
    if (domainCode) {
      const bucket = byCode.get(domainCode) ?? {
        name: domainCode,
        basis: "domainCode" as const,
        keywords: [domainCode],
        tables: [],
      }
      bucket.tables.push({ id: table.id, ref, name, basis: "domainCode", reason: `资产域码 domainCode=「${domainCode}」` })
      byCode.set(domainCode, bucket)
      continue
    }

    const classified = classifyByKeywords(table)
    const theme = classified.name ?? FALLBACK_DOMAIN
    const bucket = byTheme.get(theme) ?? {
      name: theme,
      basis: classified.name ? classified.basis : ("fallback" as const),
      keywords: keywordsOf(theme),
      tables: [],
    }
    if (classified.name) bucket.basis = classified.basis
    bucket.tables.push({ id: table.id, ref, name, basis: classified.name ? classified.basis : "fallback", reason: classified.reason })
    byTheme.set(theme, bucket)
  }

  const minTableCount = Math.max(1, Math.floor(options.minTableCount ?? MIN_DOMAIN_TABLES))
  const initial: MergeableBucket[] = [...byTopic.values(), ...byCode.values(), ...byTheme.values()]
  initial.sort((a, b) => b.tables.length - a.tables.length || a.name.localeCompare(b.name, "zh-CN"))

  const small = initial.filter((bucket) => bucket.tables.length < minTableCount)
  let buckets: MergeableBucket[] = initial.filter((bucket) => bucket.tables.length >= minTableCount)

  if (small.length) {
    const mergedTables = small.flatMap((bucket) =>
      bucket.tables.map((table) => ({
        ...table,
        sourceDomain: bucket.name,
        reason: `原主题域「${bucket.name}」；${table.reason}`,
      })),
    )
    const mergedFrom = small.map((bucket) => bucket.name)
    const otherIndex = buckets.findIndex((bucket) => bucket.name === FALLBACK_DOMAIN)
    if (otherIndex >= 0) {
      const other = buckets[otherIndex]
      buckets[otherIndex] = {
        ...other,
        tables: [...other.tables, ...mergedTables],
        mergedFrom: [...new Set([...(other.mergedFrom ?? []), ...mergedFrom])],
      }
    } else {
      buckets.push({
        name: FALLBACK_DOMAIN,
        basis: "fallback",
        keywords: keywordsOf(FALLBACK_DOMAIN),
        tables: mergedTables,
        mergedFrom,
      })
    }
  }

  // 合并后仍不足下限：明确标 weak，说明表数少与归属依据弱。
  buckets = buckets.map((bucket) => {
    if (bucket.tables.length >= minTableCount) return bucket
    return {
      ...bucket,
      weak: true,
      weakReason: `合并后仅 ${bucket.tables.length} 张表，仍少于下限 ${minTableCount} 张；归属依据 weak`,
    }
  })

  buckets.sort((a, b) => b.tables.length - a.tables.length || a.name.localeCompare(b.name, "zh-CN"))

  const used = new Set<string>()
  return buckets.map((bucket, index) => {
    const base = slugCode(bucket.name)
    return {
      name: safeDomainDirName(bucket.name),
      code: uniqueCode(base, used, index + 1),
      keywords: bucket.keywords,
      tables: bucket.tables,
      ...(bucket.weak ? { weak: true, weakReason: bucket.weakReason } : {}),
      ...(bucket.mergedFrom?.length ? { mergedFrom: bucket.mergedFrom } : {}),
    }
  })
}

/** 域归属打分：指标/交付对象的文字命中多少个域关键词。 */
export function domainMatchScore(domain: Pick<DomainGroup, "keywords" | "name">, text: string): number {
  const normalized = trim(text)
  if (!normalized) return 0
  let score = 0
  for (const keyword of new Set([domain.name, ...domain.keywords])) {
    if (keyword && normalized.includes(keyword)) score += 1
  }
  return score
}

/** 把一条指标/交付对象分到最匹配的域；一个域都命不中时返回 null（视为跨域共享内容）。 */
export function bestDomainFor(text: string, domains: DomainGroup[]): DomainGroup | null {
  let best: { domain: DomainGroup; score: number } | null = null
  for (const domain of domains) {
    const score = domainMatchScore(domain, text)
    if (score <= 0) continue
    if (!best || score > best.score) best = { domain, score }
  }
  return best?.domain ?? null
}
