/**
 * 交付映射：需求文档与 dw-dev 之间的结构化交接产物。
 *
 * 只承载「不适合写进业务正文」的信息：英文短名、域码、分层、归一化刷新周期
 * 与质量规则类型映射。正文仍遵守 R15（业务语言）。
 *
 * 约束：
 * - 每条指标必须有 delivery（shortName/domainCode/layer），否则 R19 阻断；
 * - 第 4 章必须给出 deliveryObjects（表短名/域码/分层）；
 * - 第 5 章刷新周期必须能归一化到 REFRESH_FREQUENCIES。
 */
import {
  DELIVERY_LAYERS,
  DOMAIN_CODE_RE,
  QUALITY_RULE_TYPES,
  REFRESH_FREQUENCIES,
  SHORT_NAME_MAX,
  SHORT_NAME_RE,
  qualityRuleTypeOf,
  refreshFrequencyFromPayload,
  type ChapterId,
} from "./constants"

export type DeliveryIssue = { code: string; chapter: number; message: string }

export type DeliveryObject = {
  name: string
  shortName: string
  domainCode: string
  layer: string
}

export type DeliveryMetric = DeliveryObject & {
  layer: string
  formula: string
  unit: string
  precision: number
  nullHandling: string
  dedupRule: string
  timeField: string
  sla: string
  owner: string
  filter: string
  scenario: string
}

export type DeliveryDimension = {
  name: string
  shortName: string
}

export type DeliveryQualityRule = {
  type: string
  label: string
  dwRuleType: string | null
  lossy: boolean
}

export type DeliveryMap = {
  version: 1
  businessName: string
  requirementId: string
  owner: string
  sourceDoc: string
  generatedAt: string
  refresh: {
    frequency: string
    label: string
    /** dw-dev 同步表后缀（ods/dwd/dim） */
    sync: string
    /** dw-dev 窗口表后缀（dws/ads） */
    window: string
    latestAvailableTime: string
    historyBackfill: string
  }
  qualityRules: DeliveryQualityRule[]
  businessObjects: DeliveryObject[]
  metrics: DeliveryMetric[]
  dimensions: DeliveryDimension[]
}

const CODE = "E19_DELIVERY_INCOMPLETE"

function issue(chapter: number, message: string): DeliveryIssue {
  return { code: CODE, chapter, message }
}

function checkName(kind: string, item: { name?: string; shortName?: string; domainCode?: string; layer?: string }, chapter: number): DeliveryIssue[] {
  const issues: DeliveryIssue[] = []
  const label = item.name || item.shortName || "(未命名)"
  if (!item.name?.trim()) issues.push(issue(chapter, `${kind}「${label}」缺少中文名`))
  if (!item.shortName?.trim()) {
    issues.push(issue(chapter, `${kind}「${label}」缺少英文短名 shortName`))
  } else {
    if (!SHORT_NAME_RE.test(item.shortName)) {
      issues.push(issue(chapter, `${kind}「${label}」短名 ${item.shortName} 必须是小写字母开头的 snake_case`))
    }
    if (item.shortName.length > SHORT_NAME_MAX) {
      issues.push(issue(chapter, `${kind}「${label}」短名超过 ${SHORT_NAME_MAX} 字符`))
    }
  }
  if (!item.domainCode?.trim()) {
    issues.push(issue(chapter, `${kind}「${label}」缺少域码 domainCode`))
  } else if (!DOMAIN_CODE_RE.test(item.domainCode)) {
    issues.push(issue(chapter, `${kind}「${label}」域码 ${item.domainCode} 必须是小写英文字母/数字`))
  }
  if (!item.layer || !(DELIVERY_LAYERS as readonly string[]).includes(item.layer)) {
    issues.push(issue(chapter, `${kind}「${label}」分层必须是 ${DELIVERY_LAYERS.join("/")}`))
  }
  return issues
}

function duplicateIssues(kind: string, items: Array<{ shortName?: string; name?: string }>, chapter: number): DeliveryIssue[] {
  const issues: DeliveryIssue[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const key = item.shortName?.trim()
    if (!key) continue
    if (seen.has(key)) issues.push(issue(chapter, `${kind}短名重复：${key}`))
    seen.add(key)
  }
  return issues
}

/** 从 sec1/3/4/5/7 组装交付映射；同时返回阻断项（R19）。 */
export function buildDeliveryMap(
  businessName: string,
  sections: Partial<Record<ChapterId, any>>,
  generatedAt: string,
  options: { allowEmptyMetrics?: boolean } = {},
): { map: DeliveryMap | null; issues: DeliveryIssue[] } {
  const issues: DeliveryIssue[] = []
  const ch1 = sections[1] ?? {}
  const ch2 = sections[2] ?? {}
  const ch4 = sections[4] ?? {}
  const ch5 = sections[5] ?? {}
  const ch7 = sections[7] ?? {}
  const metrics: any[] = Array.isArray(sections[3]) ? (sections[3] as any[]) : []

  if (!ch1.requirementId?.trim()) issues.push(issue(1, "缺少需求编号 requirementId"))
  if (!ch1.dataOwner?.trim()) issues.push(issue(1, "缺少数据负责人 dataOwner"))

  const refresh = refreshFrequencyFromPayload(ch5)
  if (!refresh) {
    issues.push(
      issue(5, `刷新周期无法归一化；必须从 ${REFRESH_FREQUENCIES.map((item) => item.label).join("/")} 中选择`),
    )
  }

  const businessObjects: DeliveryObject[] = Array.isArray(ch4.deliveryObjects) ? ch4.deliveryObjects : []
  if (businessObjects.length === 0) issues.push(issue(4, "缺少交付对象 deliveryObjects（表短名/域码/分层）"))
  for (const item of businessObjects) issues.push(...checkName("交付对象", item, 4))
  issues.push(...duplicateIssues("交付对象", businessObjects, 4))

  const dimensions: DeliveryDimension[] = Array.isArray(ch2.deliveryDimensions) ? ch2.deliveryDimensions : []
  if (dimensions.length === 0) issues.push(issue(2, "缺少维度交付种子 deliveryDimensions（维度英文短名）"))
  for (const item of dimensions) {
    const label = String(item?.name ?? item?.shortName ?? "(未命名)").trim()
    if (!String(item?.name ?? "").trim()) issues.push(issue(2, `维度「${label}」缺少中文名`))
    if (!String(item?.shortName ?? "").trim()) {
      issues.push(issue(2, `维度「${label}」缺少英文短名 shortName`))
    } else if (!SHORT_NAME_RE.test(item.shortName)) {
      issues.push(issue(2, `维度「${label}」短名 ${item.shortName} 必须是小写字母开头的 snake_case`))
    }
  }
  issues.push(...duplicateIssues("维度", dimensions, 2))

  if (metrics.length === 0 && !options.allowEmptyMetrics) issues.push(issue(3, "第 3 章指标为空，无法生成交付映射"))
  const deliveryMetrics: DeliveryMetric[] = []
  for (const metric of metrics) {
    const name = String(metric?.name ?? "").trim()
    const seed = metric?.delivery
    if (!seed) {
      issues.push(
        issue(3, `指标「${name || "(未命名)"}」缺少 delivery（shortName/domainCode/layer 及公式/单位/精度/空值/去重/时间字段/SLA/负责人）`),
      )
      continue
    }
    const item: DeliveryMetric = {
      name,
      shortName: String(seed.shortName ?? "").trim(),
      domainCode: String(seed.domainCode ?? "").trim(),
      layer: String(seed.layer ?? "").trim(),
      formula: String(seed.formula ?? "").trim(),
      unit: String(seed.unit ?? "").trim(),
      precision: Number(seed.precision),
      nullHandling: String(seed.nullHandling ?? "").trim(),
      dedupRule: String(seed.dedupRule ?? "").trim(),
      timeField: String(seed.timeField ?? "").trim(),
      sla: String(seed.sla ?? "").trim(),
      owner: String(seed.owner ?? "").trim(),
      filter: String(metric?.filter ?? "").trim(),
      scenario: String(metric?.scenario ?? "").trim(),
    }
    issues.push(...checkName("指标", item, 3))
    for (const [key, label] of [
      ["formula", "公式"],
      ["unit", "单位"],
      ["dedupRule", "去重规则"],
      ["timeField", "时间字段"],
      ["sla", "SLA"],
      ["owner", "负责人"],
      ["scenario", "应用场景"],
    ] as const) {
      if (!item[key]) issues.push(issue(3, `指标「${name || "(未命名)"}」缺少 ${label}（${key}）`))
    }
    if (!Number.isInteger(item.precision) || item.precision < 0 || item.precision > 6) {
      issues.push(issue(3, `指标「${name || "(未命名)"}」precision 必须是 0~6 的整数`))
    }
    if (!["zero", "exclude", "keep_null"].includes(item.nullHandling)) {
      issues.push(issue(3, `指标「${name || "(未命名)"}」nullHandling 必须是 zero/exclude/keep_null`))
    }
    if (/\bdw\.[a-z]/.test(item.formula)) {
      issues.push(issue(3, `指标「${name || "(未命名)"}」公式不得出现 FQN`))
    }
    deliveryMetrics.push(item)
  }
  issues.push(...duplicateIssues("指标", deliveryMetrics, 3))

  const qualityRules: DeliveryQualityRule[] = []
  const rules: any[] = Array.isArray(ch7.rules) ? ch7.rules : []
  for (const rule of rules) {
    const matched = qualityRuleTypeOf(rule?.ruleType)
    if (!matched) {
      issues.push(issue(7, `质量规则类型「${rule?.ruleType ?? "(空)"}」不在统一词表内`))
      continue
    }
    qualityRules.push({
      type: matched.code,
      label: matched.label,
      dwRuleType: matched.dwRuleType,
      lossy: matched.lossy,
    })
  }

  if (issues.length > 0 || !refresh) return { map: null, issues }

  const map: DeliveryMap = {
    version: 1,
    businessName,
    requirementId: String(ch1.requirementId).trim(),
    owner: String(ch1.dataOwner).trim(),
    sourceDoc: "requirement-docs/",
    generatedAt,
    refresh: {
      frequency: refresh.code,
      label: refresh.label,
      sync: refresh.sync,
      window: refresh.window,
      latestAvailableTime: String(ch5.latestAvailableTime ?? "").trim(),
      historyBackfill: String(ch5.historyBackfill ?? "").trim(),
    },
    qualityRules,
    businessObjects,
    metrics: deliveryMetrics,
    dimensions: dimensions.map((item) => ({ name: String(item.name).trim(), shortName: String(item.shortName).trim() })),
  }
  return { map, issues: [] }
}

/** 质量规则词表（供文档/提示词展示）。 */
export function qualityRuleVocabulary(): string {
  return QUALITY_RULE_TYPES.map((item) => `${item.label}(${item.code}->dw:${item.dwRuleType ?? "需人工确认"})`).join("；")
}
