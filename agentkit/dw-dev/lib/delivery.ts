/**
 * dw-dev 对 req-doc 交付映射的消费与对账。
 *
 * 契约来源：req-doc 在写需求文档时同批生成 `docs/{业务}_交付映射.json`，
 * 承载英文短名、域码、分层、归一化周期与质量规则映射。
 *
 * 兼容策略：
 * - 没有映射文件时完全保持旧行为（G1 仍从文档自由抽取），但必须给 warning；
 * - 映射存在但结构不合法时按 blocker 处理，避免“看起来有映射、实际没消费”。
 */
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import { procsRoot } from "../../shared/lib/procs"
import { headingText, normalize } from "../../shared/lib/md"
import { blocker, warning, type Contract, type Finding, type MetricSpec, type ReqSpec } from "./schema"

export const DELIVERY_SUFFIX = "_交付映射.json"
export const DOC_SUFFIX = "_开发需求.md"

export const DeliveryObjectSchema = z
  .object({
    name: z.string().min(1),
    shortName: z.string().min(1),
    domainCode: z.string().min(1),
    layer: z.string().min(1),
  })
  .passthrough()

export const DeliveryDimensionSchema = z
  .object({
    name: z.string().min(1),
    shortName: z.string().min(1),
  })
  .passthrough()

/** 指标交付种子：B5 口径要素齐全时，G2 只能逐项复制，不得重新推导。 */
export const DeliveryMetricSchema = DeliveryObjectSchema.extend({
  formula: z.string().optional(),
  unit: z.string().optional(),
  precision: z.number().optional(),
  nullHandling: z.string().optional(),
  dedupRule: z.string().optional(),
  timeField: z.string().optional(),
  sla: z.string().optional(),
  owner: z.string().optional(),
  filter: z.string().optional(),
  scenario: z.string().optional(),
}).passthrough()

export const DeliveryMapSchema = z
  .object({
    version: z.number().optional(),
    businessName: z.string().min(1),
    requirementId: z.string().min(1),
    owner: z.string().min(1),
    sourceDoc: z.string().optional(),
    generatedAt: z.string().optional(),
    refresh: z
      .object({
        frequency: z.string().min(1),
        label: z.string().optional(),
        sync: z.string().optional(),
        window: z.string().optional(),
        latestAvailableTime: z.string().optional(),
        historyBackfill: z.string().optional(),
      })
      .passthrough()
      .optional(),
    qualityRules: z
      .array(
        z
          .object({
            type: z.string().min(1),
            label: z.string().optional(),
            dwRuleType: z.string().nullable().optional(),
            /** true 表示 7 类到 dw-dev 5 类是有损映射，契约需写 business_rule_type 保留原语义。 */
            lossy: z.boolean().optional(),
          })
          .passthrough(),
      )
      .optional(),
    businessObjects: z.array(DeliveryObjectSchema).min(1),
    metrics: z.array(DeliveryMetricSchema).min(1),
    dimensions: z.array(DeliveryDimensionSchema).optional(),
  })
  .passthrough()

export type DeliveryObject = z.infer<typeof DeliveryObjectSchema>
export type DeliveryMetric = z.infer<typeof DeliveryMetricSchema>
export type DeliveryDimension = z.infer<typeof DeliveryDimensionSchema>
export type DeliveryMap = z.infer<typeof DeliveryMapSchema>

export type DeliveryRead = {
  delivery: DeliveryMap | null
  path: string | null
  present: boolean
  findings: Finding[]
}

/** 由旧单文件需求文档路径推导同名交付映射路径；目录输入由 handoff 指针解析。 */
export function resolveDeliveryPath(reqPath: string | undefined | null): string | null {
  if (!reqPath) return null
  const normalized = reqPath.replace(/\\/g, "/")
  if (!normalized.endsWith(DOC_SUFFIX)) return null
  return `${normalized.slice(0, -DOC_SUFFIX.length)}${DELIVERY_SUFFIX}`
}

/** `requirement-docs/`、`requirement-docs/{domain}` 或域内合成文档：从 req-doc handoff 指针按域取交付映射。 */
export function resolveHandoffDelivery(root: string, reqPath: string | undefined | null): string | null {
  if (!reqPath) return null
  const normalized = reqPath.replace(/\\/g, "/").replace(/\/+$/, "")
  const inputSegments = normalized.split("/")
  // 直接给域内合成文档时，按它的父目录（域目录）解析。
  const isDomainDoc =
    normalized.endsWith(DOC_SUFFIX) &&
    inputSegments[inputSegments.length - 3] === "requirement-docs" &&
    Boolean(inputSegments[inputSegments.length - 2])
  const target = isDomainDoc ? inputSegments.slice(0, -1).join("/") : normalized
  const segments = target.split("/")
  const base = segments[segments.length - 1] ?? ""
  const parent = segments[segments.length - 2] ?? ""
  const isRoot = base === "requirement-docs"
  const isDomainDir = parent === "requirement-docs" && Boolean(base)
  if (!isRoot && !isDomainDir) return null
  try {
    const handoff = JSON.parse(
      fs.readFileSync(path.join(procsRoot(root), "req-doc", "handoff.json"), "utf8"),
    ) as {
      docDir?: string
      deliveryPath?: string | null
      domains?: Array<{ name?: string; dir?: string; deliveryPath?: string | null }>
    }
    if (handoff.docDir !== "requirement-docs") return null
    const domains = Array.isArray(handoff.domains) ? handoff.domains : []
    if (isDomainDir) {
      const dir = `requirement-docs/${base}`
      const hit = domains.find((item) => {
        const itemDir = (item.dir ?? "").replace(/\\/g, "/").replace(/\/+$/, "")
        return itemDir === dir || (item.name ?? "").trim() === base
      })
      if (hit) return hit.deliveryPath?.trim() || null
      // 旧 handoff（v1，无 domains）：目录输入只有一个全局映射，仅当目录名与文档一致时才可用。
      return domains.length === 0 ? handoff.deliveryPath?.trim() || null : null
    }
    if (domains.length === 1) return domains[0]?.deliveryPath?.trim() || null
    if (domains.length > 1) return null
    return handoff.deliveryPath?.trim() || null
  } catch {
    return null
  }
}

function absoluteOf(root: string, target: string): string {
  return path.isAbsolute(target) ? target : path.join(root, target)
}

export function readDelivery(root: string, reqPath: string | undefined | null, explicit?: string | null): DeliveryRead {
  const explicitPath = explicit?.trim()
  // 旧 run 可能存了同目录 `_交付映射.json` 的过期指针；它不存在时回退 handoff，避免遮蔽真实映射。
  const explicitExists = explicitPath ? fs.existsSync(absoluteOf(root, explicitPath)) : false
  const resolved =
    (explicitExists ? explicitPath : null) || resolveHandoffDelivery(root, reqPath) || resolveDeliveryPath(reqPath)
  if (!resolved) return { delivery: null, path: null, present: false, findings: [] }
  const file = absoluteOf(root, resolved)
  if (!fs.existsSync(file)) return { delivery: null, path: resolved, present: false, findings: [] }

  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (error) {
    return {
      delivery: null,
      path: resolved,
      present: true,
      findings: [
        blocker("C11_DELIVERY_COVERAGE", "交付映射 JSON", `无法解析交付映射 ${resolved}：${(error as Error).message}`),
      ],
    }
  }
  const parsed = DeliveryMapSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      delivery: null,
      path: resolved,
      present: true,
      findings: parsed.error.issues.map((issue) =>
        blocker("C11_DELIVERY_COVERAGE", `交付映射 ${issue.path.join(".") || "(root)"}`, issue.message),
      ),
    }
  }
  return { delivery: parsed.data, path: resolved, present: true, findings: [] }
}

/** 解析需求文档第 3 章指标表的指标名称（第一列）；无表格返回空数组。 */
export function parseDocMetricNames(markdown: string): string[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n")
  const start = lines.findIndex((line) => {
    const text = headingText(line)
    return text !== null && text.includes("数据指标")
  })
  if (start === -1) return []

  const names: string[] = []
  let rows = 0
  for (let index = start + 1; index < lines.length; index += 1) {
    if (headingText(lines[index]) !== null) break
    if (!/^\s*\|/.test(lines[index])) continue
    rows += 1
    if (rows <= 2) continue
    const cells = lines[index]
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim())
    if (cells[0]) names.push(cells[0])
  }
  return names
}

function itemName(item: Record<string, unknown>): string {
  return String(item.cn_name ?? item.name ?? "").trim()
}

function findSeed(item: Record<string, unknown>, seeds: DeliveryObject[]): DeliveryObject | undefined {
  const name = itemName(item)
  const short = String(item.short_name ?? "").trim()
  const definition = String(item.definition ?? "").trim()
  return (
    seeds.find((candidate) => name && candidate.name === name) ??
    seeds.find((candidate) => !name && definition && definition === candidate.name) ??
    seeds.find((candidate) => short && candidate.shortName === short)
  )
}

function deliveryNameForShort(delivery: DeliveryMap, shortName: string): string | null {
  const hit = delivery.metrics.find((item) => item.shortName === shortName)
  return hit?.name ?? null
}

/**
 * 用交付映射补齐 req_spec：owner / requirementId / 短名 / 域码。
 * 只填空值，不覆盖模型已经写出的内容。
 */
export function applyDeliveryToReqSpec(
  spec: unknown,
  delivery: DeliveryMap,
): { spec: unknown; applied: string[] } {
  const applied: string[] = []
  if (!spec || typeof spec !== "object") return { spec, applied }
  const clone = structuredClone(spec) as { requirements?: any[] }
  const requirements = Array.isArray(clone.requirements) ? clone.requirements : []

  for (const requirement of requirements) {
    if (!requirement || typeof requirement !== "object") continue
    if (!String(requirement.id ?? "").trim()) {
      requirement.id = delivery.requirementId
      applied.push(`requirement.id=${delivery.requirementId}`)
    }
    if (!String(requirement.owner ?? "").trim()) {
      requirement.owner = delivery.owner
      applied.push(`requirement.owner=${delivery.owner}`)
    }

    const fill = (kind: "business_objects" | "metrics", seeds: DeliveryObject[]) => {
      const list = Array.isArray(requirement[kind]) ? requirement[kind] : []
      for (const item of list) {
        if (!item || typeof item !== "object") continue
        const short = String(item.short_name ?? "").trim()
        const seed = findSeed(item, seeds)
        if (!seed) continue
        if (!short) {
          item.short_name = seed.shortName
          applied.push(`${kind}.${seed.name}.short_name=${seed.shortName}`)
        }
        if (!String(item.domain ?? "").trim()) {
          item.domain = seed.domainCode
          applied.push(`${kind}.${seed.name}.domain=${seed.domainCode}`)
        }
        if (!String(item.cn_name ?? "").trim()) item.cn_name = seed.name
      }
    }

    fill("business_objects", delivery.businessObjects)
    fill("metrics", delivery.metrics)

    // B5/B6：口径要素与过滤/场景按交付映射逐项复制，只填空值。
    const metricList = Array.isArray(requirement.metrics) ? requirement.metrics : []
    for (const item of metricList) {
      if (!item || typeof item !== "object") continue
      const seed = findSeed(item, delivery.metrics) as DeliveryMetric | undefined
      if (!seed) continue
      const pairs: Array<[string, unknown]> = [
        ["formula", seed.formula],
        ["unit", seed.unit],
        ["precision", seed.precision],
        ["null_handling", seed.nullHandling],
        ["dedup_rule", seed.dedupRule],
        ["time_field", seed.timeField],
        ["sla", seed.sla],
        ["owner", seed.owner],
        ["filter", seed.filter],
        ["scenario", seed.scenario],
      ]
      for (const [key, value] of pairs) {
        if (value === undefined || value === null || value === "") continue
        if (item[key] === undefined || item[key] === null || item[key] === "") {
          item[key] = value
          applied.push(`metrics.${seed.name}.${key}`)
        }
      }
    }

    const dimensions = Array.isArray(requirement.dimensions) ? requirement.dimensions : []
    for (const item of dimensions) {
      if (!item || typeof item !== "object") continue
      const name = itemName(item)
      if (!name) continue
      const seed = (delivery.dimensions ?? []).find((candidate) => candidate.name === name)
      if (!seed) continue
      if (!String(item.short_name ?? "").trim()) {
        item.short_name = seed.shortName
        applied.push(`dimensions.${seed.name}.short_name=${seed.shortName}`)
      }
      if (!String(item.cn_name ?? "").trim()) item.cn_name = seed.name
    }
  }

  return { spec: clone, applied }
}

function namesOfRequirements(spec: ReqSpec | null, delivery: DeliveryMap): string[] {
  if (!spec) return []
  const output: string[] = []
  for (const requirement of spec.requirements) {
    for (const item of requirement.metrics) {
      const cn = String(item.cn_name ?? "").trim()
      if (cn) {
        output.push(cn)
        continue
      }
      const byShort = deliveryNameForShort(delivery, String(item.short_name ?? "").trim())
      if (byShort) output.push(byShort)
    }
  }
  return output
}

/**
 * 三方对账：需求文档第 3 章 ↔ 交付映射 ↔ req_spec。
 * 漏项一律 blocker，避免 G1 静默通过。
 */
export function reconcileDelivery(
  delivery: DeliveryMap,
  docMetrics: string[],
  reqSpec: ReqSpec | null,
): Finding[] {
  const findings: Finding[] = []
  const docSet = new Set(docMetrics.map((name) => normalize(name)).filter(Boolean))
  const mapSet = new Set(delivery.metrics.map((item) => normalize(item.name)).filter(Boolean))
  const reqSet = new Set(namesOfRequirements(reqSpec, delivery).map((name) => normalize(name)).filter(Boolean))

  if (docMetrics.length === 0) {
    findings.push(
      blocker("C11_DELIVERY_COVERAGE", "文档指标表", "需求文档中未解析到第 3 章指标表，无法与交付映射对账"),
    )
  }

  for (const name of docSet) {
    if (!mapSet.has(name)) {
      findings.push(
        blocker("C11_DELIVERY_COVERAGE", "文档→映射", `文档指标「${name}」未出现在交付映射中，禁止静默漏项`),
      )
    }
  }
  for (const name of mapSet) {
    if (!docSet.has(name)) {
      findings.push(
        blocker("C11_DELIVERY_COVERAGE", "映射→文档", `交付映射指标「${name}」不在文档第 3 章，映射已过期`),
      )
    }
    if (!reqSet.has(name)) {
      findings.push(
        blocker("C11_DELIVERY_COVERAGE", "映射→req_spec", `交付映射指标「${name}」未进入 req_spec，G1 漏项`),
      )
    }
  }
  for (const name of reqSet) {
    if (!mapSet.has(name)) {
      findings.push(
        warning("C11_DELIVERY_COVERAGE", "req_spec→映射", `req_spec 指标「${name}」不在交付映射中，需确认是否多写`),
      )
    }
  }

  if (reqSpec) {
    for (const requirement of reqSpec.requirements) {
      if (String(requirement.id ?? "").trim() !== delivery.requirementId) {
        findings.push(
          warning(
            "C11_DELIVERY_COVERAGE",
            "需求编号",
            `req_spec 需求编号 ${requirement.id || "(空)"} 与交付映射 ${delivery.requirementId} 不一致`,
          ),
        )
      }
      if (String(requirement.owner ?? "").trim() !== delivery.owner) {
        findings.push(
          warning(
            "C11_DELIVERY_COVERAGE",
            "数据负责人",
            `req_spec owner ${requirement.owner || "(空)"} 与交付映射 ${delivery.owner} 不一致`,
          ),
        )
      }
    }
  }

  return findings
}

/**
 * B5/B6：G2 产出的 metrics.yaml 必须逐项等于交付映射。
 * 任何字段缺失或不一致都视为“G2 临时推导”，直接阻断。
 */
export function validateDeliveryMetricSpec(metrics: MetricSpec[], delivery: DeliveryMap): Finding[] {
  const findings: Finding[] = []
  const pairs: Array<[keyof DeliveryMetric, keyof MetricSpec]> = [
    ["formula", "formula"],
    ["unit", "unit"],
    ["precision", "precision"],
    ["nullHandling", "null_handling"],
    ["dedupRule", "dedup_rule"],
    ["timeField", "time_field"],
    ["sla", "sla"],
    ["owner", "owner"],
    ["filter", "filter"],
    ["scenario", "scenario"],
  ]

  for (const seed of delivery.metrics) {
    const spec =
      metrics.find((item) => normalize(String(item.cn_name ?? "")) === normalize(seed.name)) ??
      metrics.find((item) => normalize(item.metric_name) === normalize(seed.name))
    if (!spec) {
      findings.push(
        blocker("C11_DELIVERY_COVERAGE", "映射→metrics.yaml", `交付映射指标「${seed.name}」未在 metrics.yaml 中出现`),
      )
      continue
    }
    for (const [mapKey, specKey] of pairs) {
      const expected = seed[mapKey]
      if (expected === undefined || expected === null) {
        findings.push(
          blocker(
            "C11_DELIVERY_COVERAGE",
            "交付映射缺字段",
            `交付映射指标「${seed.name}」缺少 ${String(mapKey)}，G2 无法按值复制；请重新生成需求交付映射`,
          ),
        )
        continue
      }
      if (expected === "" && specKey === "filter") continue // 无过滤条件允许为空
      const actual = (spec as unknown as Record<string, unknown>)[specKey as string]
      if (actual === undefined || actual === null || actual === "") {
        findings.push(
          blocker(
            "C11_DELIVERY_COVERAGE",
            "metrics.yaml 缺字段",
            `metrics.yaml 指标「${seed.name}」缺少 ${String(specKey)}，存在 G2 临时推导`,
          ),
        )
      } else if (String(actual) !== String(expected)) {
        findings.push(
          blocker(
            "C11_DELIVERY_COVERAGE",
            "口径不一致",
            `指标「${seed.name}」的 ${String(specKey)} 与交付映射 ${String(mapKey)} 不一致（期望 ${String(expected)}，实际 ${String(actual)}）`,
          ),
        )
      }
    }
  }

  return findings
}

function shortOfTable(fqn: string): string {
  const parts = fqn.split(".")
  return parts.length >= 3 ? parts[2] : fqn
}

function columnShortNames(contract: Contract): Map<string, { table: string; layer: string; binding?: string }> {
  const map = new Map<string, { table: string; layer: string; binding?: string }>()
  for (const table of contract.tables) {
    for (const column of table.columns) {
      const name = column.fqn.split(".").pop() as string
      map.set(`${table.fqn}.${name}`, { table: table.fqn, layer: table.layer, binding: column.binding })
      if (!map.has(name)) map.set(name, { table: table.fqn, layer: table.layer, binding: column.binding })
    }
  }
  return map
}

/** G3 对账：交付映射的短名/域码/分层是否在契约中落地。只告警，不替代契约门禁。 */
export function validateDeliveryInContract(contract: Contract, delivery: DeliveryMap): Finding[] {
  const findings: Finding[] = []
  const columns = columnShortNames(contract)
  const tables = new Map(contract.tables.map((table) => [shortOfTable(table.fqn), table]))

  for (const metric of delivery.metrics) {
    const hit = columns.get(metric.shortName)
    if (!hit) {
      findings.push(
        warning(
          "C11_DELIVERY_COVERAGE",
          "映射→契约字段",
          `交付映射指标「${metric.name}」的短名 ${metric.shortName} 未在契约字段中出现，G3 需确认绑定`,
        ),
      )
      continue
    }
    if (hit.binding !== "output") {
      findings.push(
        warning(
          "C11_DELIVERY_COVERAGE",
          "映射→output 绑定",
          `交付映射指标「${metric.name}」的短名 ${metric.shortName} 在契约中不是 binding=output`,
        ),
      )
    }
    if (hit.layer !== metric.layer) {
      findings.push(
        warning(
          "C11_DELIVERY_COVERAGE",
          "映射→分层",
          `交付映射指标「${metric.name}」期望 ${metric.layer}，契约落在 ${hit.layer}`,
        ),
      )
    }
  }

  const contractRules = contract.tables.flatMap((table) => table.quality_rules ?? [])
  for (const rule of delivery.qualityRules ?? []) {
    const exact = contractRules.some((item) => item.business_rule_type === rule.type)
    if (exact) continue
    if (rule.lossy) {
      findings.push(
        warning(
          "C11_DELIVERY_COVERAGE",
          "有损质量规则",
          `交付映射质量规则「${rule.label}(${rule.type})」是有损映射，契约需写 business_rule_type=${rule.type} 保留原语义`,
        ),
      )
      continue
    }
    if (!rule.dwRuleType) {
      findings.push(
        warning(
          "C11_DELIVERY_COVERAGE",
          "映射→质量规则",
          `交付映射质量规则「${rule.label}」没有 dw-dev 对应枚举，G3 需人工确认`,
        ),
      )
      continue
    }
    if (!contractRules.some((item) => item.rule_type === rule.dwRuleType)) {
      findings.push(
        warning(
          "C11_DELIVERY_COVERAGE",
          "映射→质量规则",
          `交付映射质量规则「${rule.label}」未在契约 quality_rules 中落地（期望 ${rule.dwRuleType}）`,
        ),
      )
    }
  }

  for (const object of delivery.businessObjects) {
    const table = tables.get(object.shortName)
    if (!table) {
      findings.push(
        warning(
          "C11_DELIVERY_COVERAGE",
          "映射→契约表",
          `交付对象「${object.name}」的短名 ${object.shortName} 未在契约表中出现`,
        ),
      )
      continue
    }
    if (table.layer !== object.layer) {
      findings.push(
        warning(
          "C11_DELIVERY_COVERAGE",
          "映射→表分层",
          `交付对象「${object.name}」期望 ${object.layer}，契约落在 ${table.layer}`,
        ),
      )
    }
  }

  return findings
}

export function deliverySummary(delivery: DeliveryMap) {
  return {
    businessName: delivery.businessName,
    requirementId: delivery.requirementId,
    owner: delivery.owner,
    refresh: delivery.refresh?.frequency ?? null,
    metrics: delivery.metrics.map((item) => ({ name: item.name, shortName: item.shortName, domainCode: item.domainCode, layer: item.layer })),
    businessObjects: delivery.businessObjects.map((item) => ({
      name: item.name,
      shortName: item.shortName,
      domainCode: item.domainCode,
      layer: item.layer,
    })),
    dimensions: delivery.dimensions ?? [],
    qualityRules: delivery.qualityRules ?? [],
  }
}
