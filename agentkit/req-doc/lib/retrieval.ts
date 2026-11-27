/**
 * 需求 → 本体资源检索（2026-11-27）。
 *
 * 后端 `POST /ontology/v1/retrieval/search` 是「召回 + 证据」入口（方案 §6.1）：
 * L1 术语归一、L2 文本召回（中文 bigram + 英文 token）、deep 模式再加一跳关系扩展，
 * 返回 status/score/matchedBy/evidence/gaps。req-doc 不再让模型猜英文表名词根，
 * 也不再把全库清单整包拉进上下文——先检索出「与需求相关的表/指标/清洗规则」，
 * 再按 assetId 读详情。
 *
 * 本模块只做两件事：
 * 1. 把用户需求原文归一成检索词（显式 keywords 优先；缺失时才本地抽取）；
 * 2. 把后端五态响应收成 `RetrievalRunSummary`（证据/缺口/尝试记录，供文档与 run 状态引用）。
 *
 * 注意：物理元数据侧的 `/agent/retrieval/*` 已随 AgentRetrievalController 下线（2026-11-27），
 * 本体未建模时只能如实报 NOT_FOUND，不做元数据兜底冒充（方案 §2 L4 属 P1）。
 */
import type { RetrievalItemVO, RetrievalSearchVO } from "../../shared/lib/ontology"

/** 单条命中（摘要级，不含 payload）。 */
export type RetrievalHit = {
  kind: string
  assetId: string
  name: string
  score: number
  matchedBy?: string
  /** 命中原文片段（证据）；可直接进文档的「检索依据」。 */
  snippet?: string
  gaps: string[]
}

export type RetrievalRunSummary = {
  /** RESOLVED / AMBIGUOUS / PARTIAL / UNMAPPED / NOT_FOUND / UNAVAILABLE / PINNED */
  status: string
  mode: "fast" | "deep"
  terms: string[]
  modelVersion?: number | null
  indexVersion?: number | null
  stale: boolean
  truncated: boolean
  scanCapped: boolean
  relaxed: string[]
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

function displayNameOf(item: RetrievalItemVO): string {
  const name = typeof item.displayName === "string" ? item.displayName.trim() : ""
  if (name) return name
  const assetId = item.assetId ?? ""
  const tail = assetId.includes("/") ? assetId.slice(assetId.lastIndexOf("/") + 1) : assetId
  return tail || assetId || "未命名"
}

/** 后端五态响应 → run 内可持久化的检索摘要（证据保留，payload 不保留）。 */
export function toRetrievalSummary(vo: RetrievalSearchVO, terms: string[], mode: "fast" | "deep"): RetrievalRunSummary {
  const items = Array.isArray(vo.items) ? vo.items : []
  const counts: Record<string, number> = {}
  for (const item of items) {
    const kind = item.kind || "unknown"
    counts[kind] = (counts[kind] ?? 0) + 1
  }
  return {
    status: vo.status || "UNKNOWN",
    mode,
    terms,
    modelVersion: vo.modelVersion ?? null,
    indexVersion: vo.indexVersion ?? null,
    stale: Boolean(vo.stale),
    truncated: Boolean(vo.truncated),
    scanCapped: Boolean(vo.scanCapped),
    relaxed: Array.isArray(vo.relaxed) ? vo.relaxed.filter(Boolean) : [],
    tried: (Array.isArray(vo.tried) ? vo.tried : []).map((entry) => ({
      layer: String(entry.layer ?? ""),
      hits: Number(entry.hits ?? 0),
      reason: entry.reason ?? undefined,
    })),
    gaps: Array.isArray(vo.gaps) ? vo.gaps.filter(Boolean) : [],
    next: Array.isArray(vo.next) ? vo.next.filter(Boolean) : [],
    counts,
    items: items.slice(0, MAX_SUMMARY_HITS).map((item) => ({
      kind: item.kind || "unknown",
      assetId: item.assetId,
      name: displayNameOf(item),
      score: typeof item.score === "number" ? item.score : 0,
      matchedBy: item.matchedBy ?? undefined,
      snippet: item.evidence?.snippet ?? undefined,
      gaps: Array.isArray(item.gaps) ? item.gaps.filter(Boolean) : [],
    })),
  }
}

/** run 重载时把 S0 的检索摘要挂回模型（避免 req-context 只剩 PINNED 状态）。 */
export function pinnedRetrievalSummary(terms: string[], counts: Record<string, number>): RetrievalRunSummary {
  return {
    status: "PINNED",
    mode: "deep",
    terms,
    stale: false,
    truncated: false,
    scanCapped: false,
    relaxed: [],
    tried: [],
    gaps: [],
    next: [],
    counts,
    items: [],
  }
}

/** 检索结果按 kind 取 assetId（保持后端排序，去重）。 */
export function assetIdsOf(vo: RetrievalSearchVO, kinds: string[]): string[] {
  const wanted = new Set(kinds)
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of vo.items ?? []) {
    if (!wanted.has(item.kind)) continue
    if (!item.assetId || seen.has(item.assetId)) continue
    seen.add(item.assetId)
    ids.push(item.assetId)
  }
  return ids
}

/**
 * 字段命中 → 父表 id（2026-11-27 补行为事实表召回）。
 *
 * 表注释常不含业务对象词（「门店渠道销售事实表」没有「客户」），但外键字段注释有
 * （「账单客户代理键（customer）」）；kinds 含 field 时把字段命中归并回父表，
 * 否则行为事实表永远漏召回（req-20261127-153955-ugx3 实测教训）。
 *
 * 字段 assetId 的真实形态是 `table:{cluster}/…/{db}/{table}/{column}`（SourceField
 * entityId 沿用父表 `table:` 前缀，req-20261127-160417-6duj 实测：按 `field:` 前缀
 * 处理会漏切出 `table:table:` 双前缀，10 张表详情 404）。统一取冒号后 body，
 * body ≥5 段（4 段表 + column）才归并，防止把表 id 自己误截成父表。
 */
export function fieldParentTables(vo: RetrievalSearchVO): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of vo.items ?? []) {
    if ((item.kind || "") !== "field" || !item.assetId) continue
    const colon = item.assetId.indexOf(":")
    const body = colon > 0 ? item.assetId.slice(colon + 1) : item.assetId
    const segments = body.split("/").filter(Boolean)
    if (segments.length < 5) continue
    const parent = `table:${segments.slice(0, -1).join("/")}`
    if (seen.has(parent)) continue
    seen.add(parent)
    out.push(parent)
  }
  return out
}
