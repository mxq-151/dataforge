/**
 * 脚手架与 DDL / 调度模板（设计文档 3.4B/C/F、3.7、R16）。
 *
 * 设计文档要求“脚手架先行、codegen 只做填充”。这里把可确定性推导的部分
 * （DDL 列/分区/注释、scheduling 默认值、pom/requirements/external_tasks）固化成
 * 代码，模型只补业务 SQL / 算子逻辑。
 */
import {
  CATALOG_LAYER_ENGINE,
  ENGINE_DATASOURCE,
  SCHEDULING_DIR,
  type PhysicalEngine,
} from "./constants"
import { codePathOf, dqcPathOf, isHourly, stackOf, tableShortName } from "./contract"
import type { ContractTable } from "./schema"

function quoteComment(value: string | undefined): string {
  if (!value) return ""
  return value.replace(/'/g, "''")
}

function header(lines: string[]): string {
  return ["/*", ...lines.map((line) => ` * ${line}`), " */"].join("\n")
}

function columnName(column: ContractTable["columns"][number]): string {
  return column.fqn.split(".").pop() as string
}

function auditAndNormalColumns(table: ContractTable, includePartition: boolean): ContractTable["columns"] {
  return table.columns.filter((column) => includePartition || !column.partition)
}

/** 按目标引擎生成 DDL（含代码头）。 */
export function buildDdl(table: ContractTable, engine: string): string {
  const datasource = ENGINE_DATASOURCE[engine as PhysicalEngine] ?? CATALOG_LAYER_ENGINE[table.layer]?.datasource ?? "dw_hive"
  const head = header([
    `@备注: 建表 DDL，对应逻辑表 ${table.fqn}`,
    `@引擎: ${engine}`,
    "@依赖: 无",
    `@数据源: ${datasource}`,
    `@产出表: ${table.fqn}`,
  ])
  const tableName = `${table.layer}.${tableShortName(table)}`
  const partitionNames = table.partition_spec.columns

  if (engine === "hive") {
    const body = auditAndNormalColumns(table, false)
      .map((column) => `  ${columnName(column)} ${column.type} COMMENT '${quoteComment(column.comment ?? column.cn_name)}'`)
      .join(",\n")
    const partitions = table.columns
      .filter((column) => column.partition)
      .map((column) => `  ${columnName(column)} ${column.type} COMMENT '${quoteComment(column.comment ?? column.cn_name)}'`)
      .join(",\n")
    return `${head}
CREATE TABLE IF NOT EXISTS ${tableName} (
${body}
)
COMMENT '${quoteComment(table.cn_name ?? table.fqn)}'
PARTITIONED BY (
${partitions}
)
STORED AS PARQUET;`
  }

  if (engine === "doris" || engine === "starrocks") {
    const body = table.columns
      .map((column) => `  ${columnName(column)} ${column.type}${column.comment || column.cn_name ? ` COMMENT '${quoteComment(column.comment ?? column.cn_name)}'` : ""}`)
      .join(",\n")
    const partition = partitionNames[0] ?? "dt"
    const hashColumns = table.grain.join(", ")
    const props = engine === "doris"
      ? `
PROPERTIES (
  "dynamic_partition.enable" = "true",
  "dynamic_partition.time_unit" = "DAY",
  "dynamic_partition.start" = "-92",
  "dynamic_partition.end" = "3",
  "dynamic_partition.prefix" = "p",
  "replication_num" = "3"
)`
      : ""
    return `${head}
CREATE TABLE IF NOT EXISTS ${tableName} (
${body}
)
ENGINE = OLAP
DUPLICATE KEY(${hashColumns})
PARTITION BY RANGE(${partition}) ()
DISTRIBUTED BY HASH(${hashColumns}) BUCKETS 10${props};`
  }

  if (engine === "clickhouse") {
    const body = table.columns
      .map((column) => `  ${columnName(column)} ${column.type}${column.comment || column.cn_name ? ` COMMENT '${quoteComment(column.comment ?? column.cn_name)}'` : ""}`)
      .join(",\n")
    const partition = partitionNames[0] ?? "dt"
    return `${head}
CREATE TABLE IF NOT EXISTS ${tableName} (
${body}
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(${partition})
ORDER BY (${table.grain.join(", ")});`
  }

  // Flink：WITH 参数由目标端补全；这里给出可执行的默认 Kafka JSON 模板
  const body = table.columns
    .map((column) => `  ${columnName(column)} ${column.type}${column.comment || column.cn_name ? ` COMMENT '${quoteComment(column.comment ?? column.cn_name)}'` : ""}`)
    .join(",\n")
  return `${head}
CREATE TABLE IF NOT EXISTS ${tableName} (
${body}
)
WITH (
  'connector' = 'kafka',
  'topic' = '${tableShortName(table)}',
  'properties.bootstrap.servers' = '\${bootstrap_servers}',
  'format' = 'json'
);`
}

export function buildScheduling(
  table: ContractTable,
  options: { project?: string; dependsOn?: string[]; params?: Record<string, string> } = {},
): string {
  const project = options.project ?? table.produced_by?.split(".")[0] ?? "dw_project"
  const taskName = tableShortName(table)
  const depends = options.dependsOn ?? table.sources
    .filter((source) => source !== table.fqn)
    .map((source) => `${project}.${source.split(".")[2]}`)
  const params = options.params ?? { day: "$[yyyyMMdd-1]" }
  const paramText = Object.entries(params)
    .map(([key, value]) => `${key}: "${value}"`)
    .join(", ")
  const dependsText = depends.length > 0 ? `[${depends.join(", ")}]` : "[]"
  return `# 由 dw_scaffold 按契约生成；覆盖默认值必须显式写在本文件（3.7）
task_name: ${taskName}
project: ${project}
schedule_type: cron
cron: "0 30 0 * * ? *"
timeout_min: 120
retry: {times: 2, interval_min: 5}
alarm_group: dw_p1
priority: medium
queue: dw_batch
worker_group: default
params: {${paramText}}
depends_on: ${dependsText}
`
}

export function buildDqcScheduling(
  table: ContractTable,
  options: { project?: string; dependsOn?: string[]; params?: Record<string, string> } = {},
): string {
  const project = options.project ?? table.produced_by?.split(".")[0] ?? "dw_project"
  const taskName = `${tableShortName(table)}_dqc`
  const depends = options.dependsOn ?? [`${project}.${tableShortName(table)}`]
  const params = options.params ?? { day: "$[yyyyMMdd-1]" }
  const paramText = Object.entries(params)
    .map(([key, value]) => `${key}: "${value}"`)
    .join(", ")
  return `task_name: ${taskName}
project: ${project}
schedule_type: cron
cron: "0 50 0 * * ? *"
timeout_min: 60
retry: {times: 2, interval_min: 5}
alarm_group: dw_p1
priority: medium
queue: dw_dqc
worker_group: default
params: {${paramText}}
depends_on: [${depends.join(", ")}]
`
}

/** SQL 实际执行引擎：hive 主引擎走 Kyuubi，其余与物理引擎一致。 */
function sqlEngineOf(table: ContractTable): string {
  return table.physical_engine === "hive" ? "kyuubi" : table.physical_engine
}

/** SQL 实现骨架（codegen 负责补全 SELECT/聚合/去重）。 */
export function buildSqlScaffold(table: ContractTable, project = "dw_project"): string {
  const deps = table.sources.length > 0 ? table.sources.map((source) => `${project}.${source.split(".")[2]}`).join(",") : "无"
  const columns = table.columns.map((column) => `  ${columnName(column)}`).join(",\n")
  const headerText = header([
    `@备注: ${table.cn_name ?? table.fqn}（骨架，需按契约补全加工逻辑）`,
    `@引擎: ${sqlEngineOf(table)}`,
    `@依赖: ${deps}`,
    `@数据源: ${ENGINE_DATASOURCE[table.physical_engine] ?? "dw_hive"}`,
    "@程序参数: --day ${day}",
    `@产出表: ${table.fqn}`,
    ...(table.columns.some((column) => column.metric_codes?.length)
      ? [`@指标编码: ${[...new Set(table.columns.flatMap((column) => column.metric_codes ?? []))].join(",")}`]
      : []),
  ])
  const partition = isHourly(table.period) ? "(dt = '${day}', hour = '${hour}')" : "(dt = '${day}')"
  const source = table.sources[0] ?? table.fqn
  return `${headerText}
INSERT OVERWRITE TABLE ${table.fqn} PARTITION ${partition}
SELECT
${columns}
FROM ${source}
WHERE dt = '\${day}';
`
}

export function buildPysparkScaffold(table: ContractTable, project = "dw_project"): string {
  const deps = table.sources.length > 0 ? table.sources.map((source) => `${project}.${source.split(".")[2]}`).join(",") : "无"
  const firstSource = table.sources[0] ?? table.fqn
  return `"""
 * @备注: ${table.cn_name ?? table.fqn}（骨架，需按契约补全加工逻辑）
 * @引擎: spark-python
 * @依赖: ${deps}
 * @程序参数: --day \${day}
 * @数据源: ${CATALOG_LAYER_ENGINE[table.layer]?.datasource ?? "dw_hive"}
 * @产出表: ${table.fqn}
"""
import sys

from pyspark.sql import SparkSession


def main(day: str) -> None:
    spark = SparkSession.builder.appName("${tableShortName(table)}").enableHiveSupport().getOrCreate()
    source = spark.read.table("${firstSource}")
    result = source.filter(source.dt == day)
    result.write.mode("overwrite").insertInto("${table.fqn}")


if __name__ == "__main__":
    args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
    main(args.get("--day", ""))
`
}

export function buildSparkScalaScaffold(table: ContractTable, project = "dw_project"): string {
  const deps = table.sources.length > 0 ? table.sources.map((source) => `${project}.${source.split(".")[2]}`).join(",") : "无"
  const className = tableShortName(table)
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("")
  return `${header([
    `@备注: ${table.cn_name ?? table.fqn}（骨架，需按契约补全加工逻辑）`,
    "@引擎: spark-scala",
    `@依赖: ${deps}`,
    "@程序参数: --day ${day}",
    `@数据源: ${CATALOG_LAYER_ENGINE[table.layer]?.datasource ?? "dw_hive"}`,
    `@产出表: ${table.fqn}`,
  ])}
import org.apache.spark.sql.SparkSession

object ${className} {
  def main(args: Array[String]): Unit = {
    val params = args.grouped(2).collect { case Array(k, v) => k -> v }.toMap
    val day = params.getOrElse("--day", "")
    val spark = SparkSession.builder().enableHiveSupport().getOrCreate()
    val source = spark.table("${table.sources[0] ?? table.fqn}")
    val result = source.filter(source("dt") === day)
    result.write.mode("overwrite").insertInto("${table.fqn}")
  }
}
`
}

export function buildFlinkScalaScaffold(table: ContractTable, project = "dw_project"): string {
  const deps = table.sources.length > 0 ? table.sources.map((source) => `${project}.${source.split(".")[2]}`).join(",") : "无"
  const className = tableShortName(table)
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("")
  return `${header([
    `@备注: ${table.cn_name ?? table.fqn}（骨架，需按契约补全拓扑）`,
    "@引擎: flink-scala",
    `@依赖: ${deps}`,
    "@程序参数: --day ${day}",
    "@数据源: dw_flink",
    `@产出表: ${table.fqn}`,
  ])}
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment
import org.apache.flink.table.api.bridge.java.StreamTableEnvironment

object ${className} {
  def main(args: Array[String]): Unit = {
    val env = StreamExecutionEnvironment.getExecutionEnvironment
    val tableEnv = StreamTableEnvironment.create(env)
    tableEnv.executeSql(
      s"""
         |INSERT INTO ${table.layer}.${tableShortName(table)}
         |SELECT ${table.columns.map(columnName).join(", ")}
         |FROM ${table.sources.headOption.getOrElse(table.fqn)}
         |""".stripMargin
    )
    env.execute("${tableShortName(table)}")
  }
}
`
}

export function buildCodeScaffold(table: ContractTable, options: { project?: string; stack?: string } = {}): string {
  const stack = options.stack ?? stackOf(table)
  if (stack === "pyspark") return buildPysparkScaffold(table, options.project)
  if (stack === "spark-jvm") return buildSparkScalaScaffold(table, options.project)
  if (stack === "flink-jvm") return buildFlinkScalaScaffold(table, options.project)
  return buildSqlScaffold(table, options.project)
}

/** DQC 骨架：主键唯一 + 行数波动，按契约 grain / quality_rules 填充。 */
export function buildDqcScaffold(table: ContractTable, project = "dw_project"): string {
  const pk = table.quality_rules.find((rule) => rule.rule_type === "pk_unique")
  const keys = (pk?.params as { keys?: string[] } | undefined)?.keys ?? table.grain
  const head = header([
    `@备注: ${table.fqn} 的 DQC 校验（主键唯一 + 行数波动）`,
    `@引擎: ${sqlEngineOf(table)}`,
    `@依赖: ${project}.${tableShortName(table)}`,
    "@程序参数: --day ${day}",
    `@数据源: ${ENGINE_DATASOURCE[table.physical_engine] ?? "dw_hive"}`,
    `@产出表: ${table.fqn}`,
  ])
  return `${head}
-- 规则 1：pk_unique（grain 列组合唯一，重复率必须为 0）
SELECT ${keys.join(", ")}, COUNT(*) AS dup_cnt
FROM ${table.fqn}
WHERE dt = '\${day}'
GROUP BY ${keys.join(", ")}
HAVING COUNT(*) > 1;

-- 规则 2：row_count_fluctuation（与前 7 天均值偏差 <= 50%）
SELECT
  '\${day}' AS dt,
  COUNT(*) AS row_cnt,
  ABS(COUNT(*) - AVG(COUNT(*)) OVER (ORDER BY dt ROWS BETWEEN 7 PRECEDING AND 1 PRECEDING))
    / NULLIF(AVG(COUNT(*)) OVER (ORDER BY dt ROWS BETWEEN 7 PRECEDING AND 1 PRECEDING), 0) AS deviation
FROM ${table.fqn}
WHERE dt >= date_sub('\${day}', 7)
GROUP BY dt;
`
}

export const POM_TEMPLATE = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.dataforge.dw</groupId>
  <artifactId>{{artifactId}}</artifactId>
  <version>1.0.0</version>
  <properties>
    <maven.compiler.source>1.8</maven.compiler.source>
    <maven.compiler.target>1.8</maven.compiler.target>
    <scala.version>{{scalaVersion}}</scala.version>
  </properties>
  <dependencies>
    {{dependencies}}
  </dependencies>
</project>
`

export const REQUIREMENTS_TEMPLATE = `pyspark>=3.5
`

export const EXTERNAL_TASKS_TEMPLATE = `# 外部同步任务白名单（R12）：ODS external 表与查询副本同步任务在此登记
tasks:
  - task_name: ods_example_source_df
    project: dw_project
    output_fqn: dw.ods.ods_example_source_df
    schedule: "0 0 1 * * ?"
`

export function buildPom(options: { artifactId: string; scalaVersion?: string; dependencies?: string }): string {
  return POM_TEMPLATE.replace("{{artifactId}}", options.artifactId)
    .replace("{{scalaVersion}}", options.scalaVersion ?? "2.12.18")
    .replace("{{dependencies}}", options.dependencies ?? "<dependency><groupId>org.apache.spark</groupId><artifactId>spark-sql_2.12</artifactId><version>3.5.0</version><scope>provided</scope></dependency>")
}

export function schedulerDir(): string {
  return SCHEDULING_DIR
}

export function expectedPaths(table: ContractTable): { code: string; dqc: string } {
  return { code: codePathOf(table), dqc: dqcPathOf(table) }
}
