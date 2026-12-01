/**
 * 需求 → 本体资源检索（v2，2026-11-28 迁移）。
 *
 * 后端 `POST /ontology/v2/retrieval/search` 是「召回」入口：对已发布资产做全文召回
 * （AND→OR 降级），返回 `hits[{assetId,assetVersion,entityType,name,score}]`、
 * `relaxed`、`tokenizerVersion`、`rankingVersion`。v1 的五态
 * （RESOLVED/AMBIGUOUS/PARTIAL/UNMAPPED/NOT_FOUND）与 kinds/filters/mode 已不存在，
 * 这里按「有命中即 RESOLVED、无命中即 NOT_FOUND」如实收敛，不再自造歧义状态。
 *
 * 本模块只做两件事：
 * 1. 把用户需求原文归一成检索词（显式 keywords 优先；缺失时才本地抽取）；
 * 2. 把 v2 命中响应收成 `RetrievalRunSummary`（命中/评分/缺口，供文档与 run 状态引用）。
 *
 * 注意：物理元数据侧的 `/agent/retrieval/*` 已下线，本体未建模时只能如实报 NOT_FOUND，
 * 不做元数据兜底冒充。
 */
import type { SearchHitVO, SearchResultVO } from "../../shared/lib/ontology"

/** 单条命中（摘要级，不含 payload）。 */
export type RetrievalHit = {
  /** table / field / metric / cleaning / task / 其它实体类型。 */
  kind: string
  entityType: string
  assetId: string
  assetVersion: number
  name: string
  score: number
  gaps: string[]
}

export type RetrievalRunSummary = {
  /** RESOLVED / NOT_FOUND / UNAVAILABLE / PINNED */
  status: string
  mode: "fast" | "deep"
  terms: string[]
  stale: boolean
  truncated: boolean
  scanCapped: boolean
  /** v2 只暴露「是否发生 AND→OR 降级」。 */
  relaxed: boolean
  tried: Array<{ layer: string; hits: number; reason?: string }>
  gaps: string[]
  next: string[]
  counts: Record<string, number>
  items: RetrievalHit[]
}

const MAX_TERMS = 8
const MAX_TERM_LENGTH = 64
const MAX_SUMMARY_HITS = 30

/**
 * 只剔除纯功能词，不剔除领域词：「分析/统计/数据」这类词可能出现在指标名里，
 * 删掉会直接漏召回；而「帮我/写一份/需求文档」这类词只会污染 bigram 覆盖。
 */
const FUNCTION_WORDS = new Set([
  "帮我",
  "帮忙",
  "请",
  // 动作词（2026-11-27 教训：「帮我找用于客户行为分析的表」只剥「帮我」，
  // 整句送检导致 L2 全表同分命中）；「找」是单字，靠 startsWith/endsWith 剥离。
  "找",
  "查找",
  "找一下",
  // 介词与结构后缀：「的表/的指标/的数据」常出现在「XX的表」句尾。
  "用于",
  "的表",
  "的指标",
  "的数据",
  "写一份",
  "写个",
  "写一个",
  "做一个",
  "做个",
  "一份",
  "一个",
  "需求文档",
  "需求",
  "文档",
  "功能",
  "系统",
  "平台",
  "支持",
  "实现",
  "进行",
  "提供",
  "能够",
  "可以",
  "需要",
  "我们",
  "以及",
  "并且",
  "相关",
  "基于",
  "通过",
  "针对",
  "如下",
  "以下",
  "统计",
  "查询",
  "展示",
  "编写",
  "梳理",
  "整理",
])

/** 只剥「句首虚词」与「句尾语气/连接词」：单字「对/为」放在词尾常是实词（核对、行为）。 */
const PREFIX_CHARS = "的了和与及或在对从为按每将把被让使给向于"
const SUFFIX_CHARS = "的了和与及或吗呢吧"

const LATIN_TOKEN = /[A-Za-z][A-Za-z0-9_]{2,}/g

/** 去掉首尾功能词/虚词；迭代数轮以覆盖「需要支持…」「帮我写一份…」这类叠加前缀。 */
function stripFunctionWords(text: string): string {
  let out = text.trim()
  const words = [...FUNCTION_WORDS].sort((a, b) => b.length - a.length)
  for (let round = 0; round < 4; round += 1) {
    let changed = false
    for (const word of words) {
      if (out.startsWith(word)) {
        out = out.slice(word.length).trim()
        changed = true
      }
      if (out.endsWith(word)) {
        out = out.slice(0, -word.length).trim()
        changed = true
      }
    }
    const trimmed = out
      .replace(new RegExp(`^[${PREFIX_CHARS}]+`), "")
      .replace(new RegExp(`[${SUFFIX_CHARS}]+$`), "")
      .trim()
    if (trimmed !== out) {
      out = trimmed
      changed = true
    }
    if (!changed) break
  }
  return out
}

function normalizeTerm(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_TERM_LENGTH)
}

function pushTerm(out: string[], seen: Set<string>, raw: string): void {
  const term = normalizeTerm(raw)
  if (term.length < 2) return
  if (FUNCTION_WORDS.has(term)) return
  const key = term.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  out.push(term)
}

/**
 * 检索词构建：显式 keywords 优先（最多 8 个），否则从需求原文抽取。
 *
 * 后端按「空格切分」处理 query，中文整句会被当成一个长词（bigram 覆盖被稀释），
 * 所以这里先按标点切段，再把英文 token 与中文短语分别送入；顺序保留出现顺序，
 * 上限 8 与后端 MAX_KEYWORDS 对齐。
 */
export function buildRetrievalTerms(requirement?: string, keywords?: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const keyword of keywords ?? []) {
    if (typeof keyword === "string") pushTerm(out, seen, keyword)
    if (out.length >= MAX_TERMS) return out
  }
  if (out.length > 0) return out

  const text = (requirement ?? "").trim()
  if (!text) return out

  const segments = text.split(/[\s,，。；;、:：!！?？/|\\()（）[\]【】{}<>《》"'“”‘’]+/)
  for (const segment of segments) {
    const raw = segment.trim()
    if (!raw) continue
    // 英文/数字 token（表名、指标 code、字段名）
    for (const match of raw.matchAll(LATIN_TOKEN)) {
      pushTerm(out, seen, match[0])
      if (out.length >= MAX_TERMS) return out
    }
    // 中文短语：先把混排的英文/数字剥掉，再按功能词收边；
    // bigram 覆盖由后端计算，这里只保证送进去的是短语而不是整句。
    for (const run of raw.split(/[A-Za-z0-9_]+/)) {
      const cjk = stripFunctionWords(run)
      if (/[\u4e00-\u9fff]/.test(cjk)) pushTerm(out, seen, cjk)
      if (out.length >= MAX_TERMS) return out
    }
  }
  return out
}

/**
 * v1.22 词表的实体类型 → req-doc 的 kind。
 * 清洗域把 Rule/RuleContainer 的具体子类统一归到 cleaning；维度层级/值映射归到 dimension。
 */
const KIND_BY_ENTITY: Record<string, string> = {
  SourceEntity: "table",
  SourceField: "field",
  Metric: "metric",
  Dimension: "dimension",
  DimensionLevel: "dimension",
  DimensionValueMap: "dimension",
  AnalyticScene: "scene",
  BusinessGoal: "goal",
  QualityRule: "quality",
  AcceptanceItem: "acceptance",
  DeliveryObject: "delivery",
  OpenQuestion: "question",
  CleaningRule: "cleaning",
  CleaningVersion: "cleaning",
  CompositeRule: "cleaning",
  RuleSet: "cleaning",
  CustomAction: "cleaning",
  OperatorRegistry: "cleaning",
  BusinessDomain: "domain",
  BusinessEntity: "entity",
  BusinessRelation: "relation",
  LineageEdge: "lineage",
  BusinessTerm: "term",
  DataTask: "task",
  /** 历史类型名（v1.3 前）；保留只为读旧数据。 */
  Task: "task",
}

/** v2 hits 只回 entityType；这里归一成 req-doc 的 kind。 */
export function kindOfEntity(entityType: string): string {
  return KIND_BY_ENTITY[entityType] ?? (entityType ? entityType.toLowerCase() : "unknown")
}

function nameOf(hit: SearchHitVO): string {
  const name = typeof hit.name === "string" ? hit.name.trim() : ""
  if (name) return name
  const assetId = hit.assetId ?? ""
  const tail = assetId.includes("/") ? assetId.slice(assetId.lastIndexOf("/") + 1) : assetId
  return tail || assetId || "未命名"
}

/** v2 命中响应 → run 内可持久化的检索摘要（命中即 RESOLVED，空即 NOT_FOUND）。 */
export function toRetrievalSummary(vo: SearchResultVO, terms: string[], mode: "fast" | "deep"): RetrievalRunSummary {
  const hits = Array.isArray(vo.hits) ? vo.hits : []
  const counts: Record<string, number> = {}
  for (const hit of hits) {
    const kind = kindOfEntity(hit.entityType)
    counts[kind] = (counts[kind] ?? 0) + 1
  }
  const resolved = hits.length > 0
  return {
    status: resolved ? "RESOLVED" : "NOT_FOUND",
    mode,
    terms,
    stale: false,
    truncated: hits.length > MAX_SUMMARY_HITS,
    scanCapped: false,
    relaxed: Boolean(vo.relaxed),
    tried: [],
    gaps: resolved
      ? vo.relaxed
        ? ["AND 检索无结果，已降级为 OR 召回；结果可能包含弱相关资产"]
        : []
      : ["未命中任何已发布资产"],
    next: resolved
      ? []
      : ["请补充业务对象/指标名（如「支付订单」「复购率」）后重试，或确认该场景尚未建模"],
    counts,
    items: hits.slice(0, MAX_SUMMARY_HITS).map((hit) => ({
      kind: kindOfEntity(hit.entityType),
      entityType: hit.entityType,
      assetId: hit.assetId,
      assetVersion: typeof hit.assetVersion === "number" ? hit.assetVersion : 0,
      name: nameOf(hit),
      score: typeof hit.score === "number" ? hit.score : 0,
      gaps: [],
    })),
  }
}

/** run 重载时把 S0 的检索摘要挂回模型（避免 onto-context 只剩 PINNED 状态）。 */
export function pinnedRetrievalSummary(terms: string[], counts: Record<string, number>): RetrievalRunSummary {
  return {
    status: "PINNED",
    mode: "deep",
    terms,
    stale: false,
    truncated: false,
    scanCapped: false,
    relaxed: false,
    tried: [],
    gaps: [],
    next: [],
    counts,
    items: [],
  }
}

/** 检索结果按 kind 取 assetId（保持后端排序，去重）。 */
export function assetIdsOf(vo: SearchResultVO, kinds: string[]): string[] {
  const wanted = new Set(kinds)
  const ids: string[] = []
  const seen = new Set<string>()
  for (const hit of vo.hits ?? []) {
    if (!wanted.has(kindOfEntity(hit.entityType))) continue
    if (!hit.assetId || seen.has(hit.assetId)) continue
    seen.add(hit.assetId)
    ids.push(hit.assetId)
  }
  return ids
}

/**
 * 字段命中 → 父表 id（补行为事实表召回）。
 *
 * 表注释常不含业务对象词（「门店渠道销售事实表」没有「客户」），但外键字段注释有
 * （「账单客户代理键（customer）」）；字段命中归并回父表，否则行为事实表永远漏召回。
 *
 * 字段 assetId 的真实形态是 `table:{cluster}/…/{db}/{table}/{column}`（SourceField
 * entityId 沿用父表 `table:` 前缀）。统一取冒号后 body，body ≥5 段（4 段表 + column）
 * 才归并，防止把表 id 自己误截成父表。
 */
export function fieldParentTables(vo: SearchResultVO): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const hit of vo.hits ?? []) {
    if (kindOfEntity(hit.entityType) !== "field" || !hit.assetId) continue
    const colon = hit.assetId.indexOf(":")
    const body = colon > 0 ? hit.assetId.slice(colon + 1) : hit.assetId
    const segments = body.split("/").filter(Boolean)
    if (segments.length < 5) continue
    const parent = `table:${segments.slice(0, -1).join("/")}`
    if (seen.has(parent)) continue
    seen.add(parent)
    out.push(parent)
  }
  return out
}
