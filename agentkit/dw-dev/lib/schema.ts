/**
 * dw-dev 的结构化契约（zod）。
 *
 * 对应设计文档：
 * - 5.1 schema_contract.json；
 * - 3.3 metrics.yaml；
 * - G1 的 req_spec.yaml（文档未给 schema，这里补最小可判定契约，设计校验建议 10）；
 * - 3.7 scheduling/{task_name}.yaml；
 * - 3.6 quality_rules；
 * - 3.7 / 3.1A external_tasks.yaml（白名单，补最小字段）。
 */
import { z } from "zod"

export const ColumnSchema = z.object({
  fqn: z.string().min(3),
  type: z.string().min(1),
  partition: z.boolean().optional(),
  /** R9：output 绑定唯一；中间列 process。 */
  binding: z.enum(["output", "process"]).optional(),
  metric_codes: z.array(z.string()).optional(),
  cn_name: z.string().optional(),
  comment: z.string().optional(),
  source_fqn: z.string().optional(),
  audit: z.boolean().optional(),
})

export const PartitionSpecSchema = z.object({
  columns: z.array(z.string()).min(1),
  type: z.string().min(1),
  format: z.string().optional(),
})

export const QualityRuleSchema = z.object({
  rule_type: z.enum(["pk_unique", "row_count_fluctuation", "null_rate", "value_range", "reconcile"]),
  /** 需求侧 7 类业务规则编码；用于保留 rule_type 无法精确表达的语义（有损映射）。 */
  business_rule_type: z
    .enum([
      "PRIMARY_KEY_UNIQUE",
      "NOT_NULL",
      "VALUE_RANGE",
      "ROW_COUNT_FLUCTUATION",
      "ROW_COUNT_MOM",
      "UPSTREAM_DOWNSTREAM_RECON",
      "METRIC_CONSISTENCY",
    ])
    .optional(),
  params: z.record(z.string(), z.unknown()).default({}),
  threshold: z.number().optional(),
  columns: z.array(z.string()).optional(),
  severity: z.enum(["P0", "P1"]).optional(),
})

export const ContractTableSchema = z.object({
  fqn: z.string().min(5),
  cn_name: z.string().optional(),
  layer: z.string().min(1),
  domain: z.string().min(1),
  period: z.string().min(1),
  physical_engine: z.enum(["hive", "doris", "starrocks", "clickhouse", "flink"]),
  replicas: z.array(z.enum(["hive", "doris", "starrocks", "clickhouse", "flink"])).default([]),
  external: z.boolean().default(false),
  partition_spec: PartitionSpecSchema,
  grain: z.array(z.string()).min(1),
  columns: z.array(ColumnSchema).min(1),
  audit_columns: z.array(z.string()).default([]),
  quality_rules: z.array(QualityRuleSchema).default([]),
  sources: z.array(z.string()).default([]),
  produced_by: z.string().optional(),
  /** ODS 外部同步任务名（external=true 时使用）。 */
  sync_task: z.string().optional(),
  /**
   * 技术栈与代码路径：文档 4.5.6 要求 G4 的 expected_artifact 精确到代码文件，
   * 但 5.1 的契约未声明语言。这里补两个可选字段；缺省按 code/sql/{layer}/{domain}/{table}.sql。
   */
  stack: z.enum(["sql", "pyspark", "spark-jvm", "flink-jvm"]).optional(),
  code_path: z.string().optional(),
})

export const ContractSchema = z.object({
  run_id: z.string().min(1),
  tables: z.array(ContractTableSchema).min(1),
  /** 契约里可以内联指标引用；真正的指标口径以 `<runRoot>/dw-dev/metrics.yaml` 为准。 */
  metrics: z
    .array(
      z.object({
        metric_code: z.string().min(1),
        output_table: z.string().min(1),
        output_columns: z.array(z.string()).min(1),
        /** B6：过滤条件与应用场景必须进契约，不得在 G3 静默丢弃。 */
        cn_name: z.string().optional(),
        filter: z.string().optional(),
        scenario: z.string().min(1).optional(),
      }),
    )
    .optional(),
})

export type ColumnSpec = z.infer<typeof ColumnSchema>
export type PartitionSpec = z.infer<typeof PartitionSpecSchema>
export type QualityRule = z.infer<typeof QualityRuleSchema>
export type ContractTable = z.infer<typeof ContractTableSchema>
export type Contract = z.infer<typeof ContractSchema>

export const MetricSpecSchema = z.object({
  metric_code: z.string().min(1),
  metric_name: z.string().min(1),
  /** 需求文档中的中文指标名；用于与交付映射逐项对账。 */
  cn_name: z.string().optional(),
  domain: z.string().min(1),
  business_process: z.string().min(1),
  caliber: z.string().min(1),
  formula: z.string().min(1),
  grain: z.union([z.string(), z.array(z.string())]).optional(),
  dimensions: z.array(z.string()).default([]),
  unit: z.string().optional(),
  precision: z.number().int().optional(),
  null_handling: z.string().optional(),
  dedup_rule: z.string().optional(),
  time_field: z.string().optional(),
  /** B6：过滤条件可为空字符串；应用场景必填。 */
  filter: z.string().optional(),
  scenario: z.string().optional(),
  output_table: z.string().optional(),
  output_columns: z.array(z.string()).default([]),
  sla: z.string().optional(),
  owner: z.string().optional(),
  source_tables: z.array(z.string()).default([]),
})

export const MetricsFileSchema = z.object({
  metrics: z.array(MetricSpecSchema).min(1),
})

export type MetricSpec = z.infer<typeof MetricSpecSchema>

const ShortObjectSchema = z.object({
  short_name: z.string().min(1),
  definition: z.string().min(1),
  domain: z.string().optional(),
  grain: z.string().optional(),
  cn_name: z.string().optional(),
  /** B5：需求侧固化的口径要素，G2 逐项复制，不得重新推导。 */
  formula: z.string().optional(),
  unit: z.string().optional(),
  precision: z.number().int().optional(),
  null_handling: z.string().optional(),
  dedup_rule: z.string().optional(),
  time_field: z.string().optional(),
  sla: z.string().optional(),
  owner: z.string().optional(),
  /** B6：过滤条件与应用场景必须随需求进入 G1/G2。 */
  filter: z.string().optional(),
  scenario: z.string().optional(),
  /** G3 由 naming-guardian 分配后回填；G1/G2 必须为空。 */
  fqn: z.string().optional(),
})

export const ReqSpecSchema = z.object({
  run_id: z.string().optional(),
  requirements: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string().optional(),
        owner: z.string().min(1),
        acceptance: z.union([z.string(), z.array(z.string())]).refine(
          (value) => (Array.isArray(value) ? value.length > 0 : value.trim().length > 0),
          "验收口径不能为空",
        ),
        business_objects: z.array(ShortObjectSchema).min(1),
        metrics: z.array(ShortObjectSchema).min(1),
        dimensions: z.array(ShortObjectSchema).default([]),
      }),
    )
    .min(1),
})

export type ReqSpec = z.infer<typeof ReqSpecSchema>

export const ScheduleSchema = z.object({
  task_name: z.string().min(1),
  project: z.string().min(1),
  schedule_type: z.literal("cron"),
  cron: z.string().min(1),
  timeout_min: z.number().int().positive(),
  retry: z.object({ times: z.number().int().min(0), interval_min: z.number().int().positive() }),
  alarm_group: z.string().min(1),
  priority: z.string().min(1),
  queue: z.string().min(1),
  worker_group: z.string().min(1),
  params: z.record(z.string(), z.string()).default({}),
  /** 与代码头 @依赖 完全一致的 {project}.{task} 列表；无依赖为空数组。 */
  depends_on: z.array(z.string()).default([]),
})

export type Schedule = z.infer<typeof ScheduleSchema>

export const ExternalTasksSchema = z.object({
  tasks: z
    .array(
      z.object({
        task_name: z.string().min(1),
        project: z.string().min(1),
        output_fqn: z.string().optional(),
        schedule: z.string().optional(),
      }),
    )
    .default([]),
})

export type ExternalTasks = z.infer<typeof ExternalTasksSchema>

export type LintIssue = { line: number; rule: string; msg: string; fix?: string }
export type LintReport = { file: string; passed: boolean; engine?: string; issues: LintIssue[] }
export type IssueLevel = "blocker" | "error" | "warning"

export type Finding = {
  level: IssueLevel
  code: string
  rule: string
  msg: string
  path?: string
  line?: number
  fix?: string
}

export function blocker(code: string, rule: string, msg: string, extra: Partial<Finding> = {}): Finding {
  return { level: "blocker", code, rule, msg, ...extra }
}

export function warning(code: string, rule: string, msg: string, extra: Partial<Finding> = {}): Finding {
  return { level: "warning", code, rule, msg, ...extra }
}
