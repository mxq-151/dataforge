/** 代码模板库（02 §6）：六类模板键 × 引擎 × 语言；骨架由确定性渲染器生成，LLM 只填实现。
 * 模板键 = {作业类型}-{引擎}-[{语言}]；computation kind → 段结构（agg/derived/expr 分化）。
 */
import { sqlArtifactPath, workspaceLayout, type Engine, type Layer } from "../../sdk/workspace"

export type TemplateId =
  | `etl-dwd-${Engine}-sql`
  | `etl-dws-agg-${Engine}-sql`
  | `dq-job-${Engine}`
  | `sync-ods-${Engine}`
  | `etl-dwd-spark-${"java" | "scala" | "python"}`
  | `etl-dwd-flink-${"java" | "scala" | "python"}`

export interface SkeletonInput {
  templateId: string
  baseline: number
  /** 目标表（layer_domain_table 约定）。 */
  targetTable: string
  metric?: {
    entityId: string
    computation?: { kind?: string; fn?: string; fromField?: string[]; formula?: string; nullHandling?: string }
    sourceTable?: string
    unit?: string
  }
  cleaning?: Array<{ entityId: string; rules?: Array<Record<string, unknown>> }>
  qualityRules?: Array<{ entityId: string; payload?: Record<string, unknown>; ruleType?: string; column?: string }>
}

export interface Skeleton {
  file: string
  content: string
  templateId: string
}

const LAYER_BY_PREFIX: Record<string, Layer> = { ods: "ods", dwd: "dwd", dws: "dws", ads: "ads", dim: "dim", dqc: "dqc" }

function parseTable(tableId: string): { layer: Layer; domain: string } {
  const [layer, domain] = tableId.split("_")
  return { layer: LAYER_BY_PREFIX[layer ?? ""] ?? "dwd", domain: domain ?? "app" }
}

function purposeOf(templateId: string): string {
  if (templateId.includes("dws-agg")) return "agg"
  if (templateId.startsWith("dq-job")) return "dqc"
  if (templateId.startsWith("sync-ods")) return "sync"
  return "etl"
}

/** 引擎 × 语言 → 注释前缀与落位文件。 */
function resolveFile(templateId: string, engine: Engine, tableId: string): string {
  const { layer, domain } = parseTable(tableId)
  const purpose = purposeOf(templateId)
  const layout = workspaceLayout("/workspace")
  if (templateId.includes("spark-java")) return `spark-app/src/main/java/com/dataforge/${layer}/${capitalize(domain)}${capitalize(purpose)}.java`
  if (templateId.includes("spark-scala")) return `spark-app/src/main/scala/com/dataforge/${layer}/${capitalize(domain)}${capitalize(purpose)}.scala`
  if (templateId.includes("spark-python")) return `spark-app/src/main/python/com/dataforge/${layer}/${domain}_${purpose}.py`
  if (templateId.includes("flink-python")) return `flink-app/src/main/python/com/dataforge/${layer}/${domain}_${purpose}.py`
  if (templateId.includes("flink-java")) return `flink-app/src/main/java/com/dataforge/${layer}/${capitalize(domain)}${capitalize(purpose)}.java`
  if (templateId.startsWith("dq-job")) return sqlArtifactPath(layout, engine, "dqc", domain, "dqc")
  // 一个目标表对应一个独立作业文件；不能只按“层_域_用途”命名，
  // 否则同一订单域的 detail/review/delivery 会错误复用同一个 SQL 文件。
  const safeTable = tableId.replace(/[^A-Za-z0-9_.-]/g, "_")
  if (safeTable.startsWith(`${layer}_`)) return `sql/${engine}/${layer}/${safeTable}.sql`
  return sqlArtifactPath(layout, engine, layer, domain, purpose)
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/** computation kind → main 段骨架（02 §6：骨架确定性，LLM 填实现细节）。 */
function renderMainSql(input: SkeletonInput): string[] {
  const metric = input.metric
  const kind = metric?.computation?.kind
  const source = metric?.sourceTable ?? input.targetTable
  const lines: string[] = []
  if (input.cleaning && input.cleaning.length > 0) {
    lines.push("-- 清洗规则按 executionOrder 顺序展开（LLM 填充各步过滤/补齐条件）")
    for (const cv of input.cleaning) {
      lines.push(`-- @entity: ${cv.entityId}`)
      const rules = (cv.rules ?? []).slice().sort((a, b) => Number(a["executionOrder"] ?? 0) - Number(b["executionOrder"] ?? 0))
      for (const rule of rules) {
        lines.push(`-- rule ${rule["ruleCode"]} (${rule["action"]}) @ ${rule["target"]}: -- TODO 填充实现`)
      }
    }
  }
  if (kind === "agg") {
    const fromField = metric?.computation?.fromField?.[0] ?? "<column>"
    lines.push(
      `INSERT OVERWRITE TABLE ${input.targetTable} PARTITION (dt = '${"${dt}"}')`,
      "SELECT",
      `       ${metric?.computation?.fn ?? "sum"}(${fromField.split("/")[1] ?? fromField}) AS metric_value, -- TODO 口径核对`,
      `       <grain_columns>`,
      `FROM ${source}`,
      "WHERE dt = '${dt}' -- TODO 增量条件",
      "GROUP BY <grain_columns>;",
    )
  } else if (kind === "expr") {
    const joinPath = (metric as unknown as { computation?: { joinPath?: { joins?: Array<{ leftTable?: string; rightTable?: string }> } } })?.computation?.joinPath
    lines.push(`-- expr 口径：formula = ${metric?.computation?.formula ?? "<formula>"}（LLM 翻译为 SQL）`)
    if (metric?.computation?.nullHandling) {
      lines.push(`-- nullHandling: ${metric.computation.nullHandling}（除法保护分支必填）`)
    }
    if (joinPath?.joins?.length) {
      lines.push(`-- joinPath: ${joinPath.joins.map((j) => `${j.leftTable} ⋈ ${j.rightTable}`).join(", ")}（子查询展开）`)
    }
    lines.push(
      `INSERT OVERWRITE TABLE ${input.targetTable} PARTITION (dt = '${"${dt}"}')`,
      "SELECT -- TODO 按 formula 生成表达式",
      "       N / D AS metric_value,",
      "       <grain_columns>",
      "FROM (SELECT ...) sub -- TODO join 子查询",
      ";",
    )
  } else if (kind === "derived") {
    lines.push(
      `-- derived 口径：derivedFrom 引用既有指标`,
      `INSERT OVERWRITE TABLE ${input.targetTable} PARTITION (dt = '${"${dt}"}')`,
      "SELECT -- TODO 基于 derivedFrom 指标组合",
      ";",
    )
  } else {
    lines.push(`INSERT OVERWRITE TABLE ${input.targetTable} PARTITION (dt = '${"${dt}"}')`, "SELECT -- TODO 实现清洗/加工逻辑", ";")
  }
  return lines
}

/** 模板渲染（确定性骨架）。 */
export function renderSkeleton(input: SkeletonInput, engine: Engine): Skeleton {
  const templateId = input.templateId
  const file = resolveFile(templateId, engine, input.targetTable)
  const comment = file.endsWith(".py") ? "#" : file.endsWith(".java") || file.endsWith(".scala") ? "//" : "--"

  const lines: string[] = [`${comment} @segment header`, `${comment} @publish: ${input.baseline}`]
  for (const metric of input.metric ? [input.metric] : []) {
    lines.push(`${comment} @entity: ${metric.entityId}`)
  }
  for (const cv of input.cleaning ?? []) lines.push(`${comment} @entity: ${cv.entityId}`)
  lines.push(`${comment} 引擎: ${engine}（权威值 = 目标表 SourceEntity.payload.engine）`, `${comment} 基准发布: v${input.baseline}`, "")

  lines.push(`${comment} @segment params`, `${comment} 参数区：dt 等调度参数（LLM 按平台调度约定补齐）`, "", `${comment} @segment main`)
  if (file.endsWith(".py")) {
    lines.push(`${comment} PySpark/PyFlink 骨架（LLM 填充实现）`, `# TODO spark.sql(\"\"\")`, "def main():", "    pass", "")
  } else if (file.endsWith(".java") || file.endsWith(".scala")) {
    lines.push(`${comment} JVM 作业骨架（LLM 填充实现）`, `public class Main { /* TODO */ }`, "")
  } else {
    lines.push(...renderMainSql(input), "")
  }

  if (input.qualityRules && input.qualityRules.length > 0) {
    lines.push(`${comment} @segment dq`)
    for (const rule of input.qualityRules) {
      lines.push(`${comment} @entity: ${rule.entityId}`, `${comment} @rule: ${(rule.ruleType ?? "NOT_NULL").toUpperCase()}(${rule.column ?? "<col>"})`, `${comment} CALL dqc.assert_${(rule.ruleType ?? "not_null").toLowerCase()}('${input.targetTable}', '${rule.column ?? ""}', '${"${dt}"}'); -- TODO 样例执行`, "")
    }
  }
  return { file, content: lines.join("\n"), templateId }
}

export const TEMPLATE_KEYS = [
  "etl-dwd-{engine}-sql",
  "etl-dws-agg-{engine}-sql",
  "dq-job-{engine}",
  "sync-ods-{engine}",
  "etl-dwd-spark-{java|scala|python}",
  "etl-dwd-flink-{java|scala|python}",
] as const
