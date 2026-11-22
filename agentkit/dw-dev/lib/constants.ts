/**
 * 数仓开发套件（dw-dev）的确定性常量：路径、分层、引擎、命名正则、门禁与错误码。
 *
 * 依据：设计文档 v2.4
 * - 3.1 命名规范（FQN / B1 / B2 / 字段 / 审计字段 / catalog 映射）
 * - 3.2 代码头规范（必填键与 @引擎 枚举）
 * - 3.4 目录规范（交付目录与 DDL 文件名）
 * - 4 门禁与 4.5 状态模型
 *
 * 与文档的偏差（已在设计校验中说明）：
 * - 状态/注册表落在机器级 procs 的 `dw-dev/` JSON 文档，不使用 bun:sqlite；
 * - standards 由 lib/standards.ts 固化并随工具分发，不依赖工作区文件。
 */

import crypto from "node:crypto"
import path from "node:path"
import { procsRoot } from "../../shared/lib/procs"

export const KIT = "dw-dev"
export const CONTRACT_DIR = "contracts"
export const DOCS_DIR = "design-docs"
export const CODE_DIR = "code"
export const DDL_DIR = "ddl"
export const SCHEDULING_DIR = "scheduling"
export const RUNS_DIR = "runs"
export const REPORTS_DIR = "reports"
export const CHILD_RESULTS_DIR = "child-results"
export const REVISIONS_DIR = "revisions"

/**
 * 真实运行标识：`yyyyMMddTHHmmss-{4hex}`。
 * 与业务名/需求名无关，续跑只能靠它找回原状态。
 */
export function newDwRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "")
  return `${stamp}-${crypto.randomBytes(2).toString("hex")}`
}
export const DESIGN_DOC_FILES = [
  "00_需求追溯矩阵.md",
  "01_数仓设计说明书.md",
  "02_指标字典.md",
  "03_数据字典.md",
  "04_任务依赖与调度.md",
  "05_代码头规范符合性报告.md",
] as const

export const CATALOG = "dw"
export const LAYERS = ["ods", "dwd", "dws", "ads", "dim"] as const
export type Layer = (typeof LAYERS)[number]
export const LAYER_SET = new Set<string>(LAYERS)

/**
 * G3.5 是契约冻结后的设计评审 Gate：文档在 G3 渲染一版，人逐章确认后才允许
 * 进入 G4 生成代码与 DDL。G4~G7 编号保持不变，G7 仍做最终一致性检查。
 */
export const GATES = ["G1", "G2", "G3", "G3.5", "G4", "G5", "G6", "G7"] as const
export type GateId = (typeof GATES)[number]
export const GATE_TITLES: Record<GateId, string> = {
  G1: "需求解析",
  G2: "指标规范",
  G3: "建模 + 命名",
  "G3.5": "设计评审",
  G4: "代码 + DDL 生成",
  G5: "审查",
  G6: "运行时校验",
  G7: "文档",
}

/** R16：默认所有 Gate 3 轮，可按 Gate 覆盖。 */
export const GATE_MAX_ATTEMPT: Record<GateId, number> = {
  G1: 3,
  G2: 3,
  G3: 3,
  "G3.5": 3,
  G4: 3,
  G5: 3,
  G6: 3,
  G7: 3,
}

/** 非终态 run 状态（R6：同一工作区只允许一个 active run）。 */
export const ACTIVE_RUN_STATUS = ["running", "blocked", "budget_paused", "pending_review"] as const

/** 代码头枚举（3.2）。 */
export const ENGINES = [
  "kyuubi",
  "spark-sql",
  "hive",
  "doris",
  "starrocks",
  "clickhouse",
  "spark-python",
  "spark-scala",
  "spark-java",
  "flink-scala",
  "flink-java",
  "python",
] as const
export type Engine = (typeof ENGINES)[number]

/** 契约 physical_engine（3.1A）。 */
export const PHYSICAL_ENGINES = ["hive", "doris", "starrocks", "clickhouse", "flink"] as const
export type PhysicalEngine = (typeof PHYSICAL_ENGINES)[number]
export const DDL_ENGINES = ["hive", "doris", "starrocks", "clickhouse", "flink"] as const

/**
 * catalog + database -> 主引擎 / 数据源（3.1A 唯一真源）。
 * dw.dws 的主引擎是 Hive(Kyuubi)，@数据源 dw_hive；查询副本由契约 replicas 声明。
 * starrocks / clickhouse / flink 的 datasource 命名文档未给，这里按同一规则补齐，
 * 否则这些引擎的 DDL/@数据源 无法校验。
 */
export const CATALOG_LAYER_ENGINE: Record<string, { primary: PhysicalEngine; datasource: string; replica?: PhysicalEngine }> = {
  ods: { primary: "hive", datasource: "dw_hive", replica: "doris" },
  dwd: { primary: "hive", datasource: "dw_hive", replica: "doris" },
  dws: { primary: "hive", datasource: "dw_hive", replica: "doris" },
  dim: { primary: "hive", datasource: "dw_hive", replica: "doris" },
  ads: { primary: "doris", datasource: "dw_doris" },
}

export const ENGINE_DATASOURCE: Record<PhysicalEngine, string> = {
  hive: "dw_hive",
  doris: "dw_doris",
  starrocks: "dw_starrocks",
  clickhouse: "dw_clickhouse",
  flink: "dw_flink",
}

/** 代码头 @引擎 与物理引擎的允许关系。hive 主引擎允许 Kyuubi / Spark SQL / Hive。 */
export const ENGINE_ALLOWED_FOR: Record<PhysicalEngine, string[]> = {
  hive: ["kyuubi", "spark-sql", "hive"],
  doris: ["doris"],
  starrocks: ["starrocks"],
  clickhouse: ["clickhouse"],
  flink: ["flink-scala", "flink-java"],
}

/** 按代码目录约束语言与 @引擎，避免 SQL 文件声称 spark-python。 */
export const CODE_KIND_ENGINE: Record<string, string[]> = {
  sql: ["kyuubi", "spark-sql", "hive", "doris", "starrocks", "clickhouse"],
  pyspark: ["spark-python", "python"],
  "spark-jvm": ["spark-scala", "spark-java"],
  "flink-jvm": ["flink-scala", "flink-java"],
}

export const REQUIRED_HEADER_KEYS = ["备注", "引擎", "依赖", "数据源", "产出表"] as const
export const OPTIONAL_HEADER_KEYS = ["程序参数", "指标编码", "负责人"] as const

/**
 * R5 表名正则。
 * - B1：ods/dwd/dim 用同步后缀；
 * - B2：dws/ads 用窗口后缀。
 * 说明：文档中 dim 的正则只有一段 `[a-z0-9_]+`，无法校验“第二段 domain 已登记”，
 * 这里按 B1 语义统一为 `dim_{domain}_{process}[_{desc}]_{sync}`（设计校验建议 5）。
 */
export const SYNC_SUFFIX = ["df", "di", "hf", "hi", "snap", "zip"] as const
export const WINDOW_SUFFIX = ["1d", "1h", "7d", "1w", "1m", "nd", "td"] as const
export const PERIODS = [...SYNC_SUFFIX, ...WINDOW_SUFFIX] as const

export const TABLE_PATTERNS: Record<string, RegExp> = {
  ods: /^(ods)_[a-z0-9]+_[a-z0-9]+(?:_[a-z0-9]+)*_(df|di|hf|hi|snap|zip)$/,
  dwd: /^(dwd)_[a-z0-9]+_[a-z0-9]+(?:_[a-z0-9]+)*_(df|di|hf|hi|snap|zip)$/,
  // DIM 允许 dim_{domain}[_{desc}]_{sync}（维度表通常没有业务过程段）
  dim: /^(dim)_[a-z0-9]+(?:_[a-z0-9]+)*_(df|di|hf|hi|snap|zip)$/,
  dws: /^(dws)_[a-z0-9]+_[a-z0-9]+(?:_[a-z0-9]+)*_(1d|1h|7d|1w|1m|nd|td)$/,
  ads: /^(ads)_[a-z0-9]+_[a-z0-9]+(?:_[a-z0-9]+)*_(1d|1h|7d|1w|1m|nd|td)$/,
}

export const AUDIT_COLUMNS = ["etl_time", "etl_source"] as const
export const AUDIT_COLUMN_TYPES: Record<string, string> = {
  etl_time: "datetime",
  etl_source: "string",
}

export const COLUMN_RE = /^[a-z][a-z0-9_]*$/
export const COLUMN_MAX_LEN = 32
export const TABLE_MAX_LEN = 64
export const TEMP_TABLE_RE = /^tmp_[a-z0-9]+_[a-z0-9_]+_\d{8}$/

export const RESERVED_COLUMNS = new Set([
  "select",
  "from",
  "where",
  "group",
  "order",
  "by",
  "join",
  "left",
  "right",
  "inner",
  "outer",
  "union",
  "insert",
  "update",
  "delete",
  "create",
  "table",
  "partition",
  "date",
  "timestamp",
  "user",
  "current_date",
])

/** 指标编码：M_{domain}_{业务对象}_{度量}_{粒度}，至少 4 段。 */
export const METRIC_CODE_RE = /^M_[A-Z][A-Z0-9]*(?:_[A-Z][A-Z0-9]*){3,}$/
export const TASK_NAME_RE = /^[a-z][a-z0-9_]*$/
export const DEP_RE = /^(无|[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*(?:,[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*)*)$/
export const VAR_RE = /^\$\{[A-Za-z_][A-Za-z0-9_.-]*\}$/

export const QUALITY_RULE_TYPES = ["pk_unique", "row_count_fluctuation", "null_rate", "value_range", "reconcile"] as const
export type QualityRuleType = (typeof QUALITY_RULE_TYPES)[number]

/** 错误码分段：W 写盘/状态；N 命名；C 契约；H 代码头；D DDL；P 依赖；Q 质量；G 门禁；M 元数据；R 运行时。 */
export const CODES = {
  STATE_INVALID: "W01_STATE_INVALID",
  ACTIVE_RUN_EXISTS: "W02_ACTIVE_RUN_EXISTS",
  RUN_NOT_FOUND: "W03_RUN_NOT_FOUND",
  STAGE_INVALID: "W04_STAGE_INVALID",
  IDEMPOTENT_REPLAY: "W05_IDEMPOTENT_REPLAY",
  BLOCKED_NEEDS_FORCE: "W06_BLOCKED_NEEDS_FORCE",
  ARTIFACT_CONFLICT: "W07_ARTIFACT_CONFLICT",
  ARTIFACT_MISSING: "W08_ARTIFACT_MISSING",
  EXPECTED_MISSING: "W09_EXPECTED_MISSING",
  REOPEN_REQUIRED: "W10_REOPEN_REQUIRED",
  BUDGET_EXHAUSTED: "W11_BUDGET_EXHAUSTED",
  BUDGET_SOFT: "W12_BUDGET_SOFT",
  UNVERIFIED: "W13_UNVERIFIED",

  NAME_FORMAT: "N01_NAME_FORMAT",
  NAME_CONFLICT: "N02_NAME_CONFLICT",
  NAME_SYNONYM: "N03_NAME_SYNONYM",
  METRIC_CONFLICT: "N04_METRIC_CONFLICT",
  METRIC_FORMAT: "N05_METRIC_FORMAT",
  LAYER_INVALID: "N06_LAYER_INVALID",
  DOMAIN_UNKNOWN: "N07_DOMAIN_UNKNOWN",

  CONTRACT_SCHEMA: "C01_CONTRACT_SCHEMA",
  CONTRACT_TABLE: "C02_CONTRACT_TABLE",
  CONTRACT_PERIOD: "C03_CONTRACT_PERIOD",
  CONTRACT_PARTITION: "C04_CONTRACT_PARTITION",
  CONTRACT_AUDIT: "C05_CONTRACT_AUDIT",
  CONTRACT_BINDING: "C06_CONTRACT_BINDING",
  CONTRACT_THREE_WAY: "C07_CONTRACT_THREE_WAY",
  CONTRACT_SOURCE: "C08_CONTRACT_SOURCE",
  CONTRACT_QUALITY: "C09_CONTRACT_QUALITY",
  CONTRACT_PRODUCER: "C10_CONTRACT_PRODUCER",
  DELIVERY_COVERAGE: "C11_DELIVERY_COVERAGE",
  DELIVERY_MISSING: "W14_DELIVERY_MISSING",

  HEADER_MISSING: "H01_HEADER_MISSING",
  HEADER_FORM: "H02_HEADER_FORM",
  HEADER_REQUIRED: "H03_HEADER_REQUIRED",
  HEADER_ENGINE: "H04_HEADER_ENGINE",
  HEADER_DEP: "H05_HEADER_DEP",
  HEADER_VAR: "H06_HEADER_VAR",
  HEADER_DATASOURCE: "H07_HEADER_DATASOURCE",
  HEADER_METRIC: "H08_HEADER_METRIC",
  HEADER_OUTPUT: "H09_HEADER_OUTPUT",
  HEADER_DS_VAR: "H10_HEADER_DS_VAR",

  DDL_PARSE: "D01_DDL_PARSE",
  DDL_TABLE: "D02_DDL_TABLE",
  DDL_COLUMN: "D03_DDL_COLUMN",
  DDL_TYPE: "D04_DDL_TYPE",
  DDL_PARTITION: "D05_DDL_PARTITION",
  DDL_COMMENT: "D06_DDL_COMMENT",
  DDL_ENGINE: "D07_DDL_ENGINE",
  DDL_FILENAME: "D08_DDL_FILENAME",

  DEP_MISSING: "P01_DEP_MISSING",
  DEP_CYCLE: "P02_DEP_CYCLE",
  DEP_TASK: "P03_DEP_TASK",
  DEP_SCHEDULE: "P04_DEP_SCHEDULE",

  QUALITY_RULE: "Q01_QUALITY_RULE",
  QUALITY_SAMPLE: "Q02_QUALITY_SAMPLE",
  QUALITY_THRESHOLD: "Q03_QUALITY_THRESHOLD",

  GATE_EXPECTED: "G01_GATE_EXPECTED",
  GATE_CONVERGENCE: "G02_GATE_CONVERGENCE",
  GATE_UNVERIFIED: "G03_GATE_UNVERIFIED",
  DESIGN_REVIEW_INDEX: "G04_DESIGN_REVIEW_INDEX",
  DESIGN_REVIEW_CHAPTER: "G05_DESIGN_REVIEW_CHAPTER",
  DESIGN_REVIEW_FINDING: "G06_DESIGN_REVIEW_FINDING",

  METADATA_UNAVAILABLE: "M01_METADATA_UNAVAILABLE",
  METADATA_NOT_FOUND: "M02_METADATA_NOT_FOUND",
  METADATA_AUTH: "M03_METADATA_AUTH",
  METADATA_CONFLICT: "M04_METADATA_CONFLICT",
  METADATA_BAD_REQUEST: "M05_METADATA_BAD_REQUEST",

  RUNTIME_UNAVAILABLE: "R01_RUNTIME_UNAVAILABLE",
  RUNTIME_FAILED: "R02_RUNTIME_FAILED",
  RUNTIME_UNVERIFIED: "R03_RUNTIME_UNVERIFIED",
  WRITE_FORBIDDEN: "R04_WRITE_FORBIDDEN",
} as const

export const LIMITS = {
  apiTimeoutMs: 15_000,
  lintErrorsPerFile: 20,
  retryHardCap: 3,
  costRetryCapSoft: 1,
} as const

export function isLayer(value: string): value is Layer {
  return LAYER_SET.has(value)
}

export function isGate(value: string): value is GateId {
  return (GATES as readonly string[]).includes(value)
}

/** 机器级 procs 下的 dw-dev 状态路径。 */
export function statePath(root: string): string {
  return path.join(procsRoot(root), "dw-dev", "state.json")
}

export function registryPath(root: string): string {
  return path.join(procsRoot(root), "dw-dev", "registry.json")
}

export function runDir(root: string, runId: string): string {
  return path.join(procsRoot(root), "runs", runId, "dw-dev")
}

export function contractFileName(runId: string): string {
  return `${CONTRACT_DIR}/schema_contract.${runId}.json`
}

export function contractPath(root: string, runId: string): string {
  return `${root}/${contractFileName(runId)}`
}

export function reqSpecPath(root: string, runId: string): string {
  return `${runDir(root, runId)}/req_spec.yaml`
}

export function metricsPath(root: string, runId: string): string {
  return `${runDir(root, runId)}/metrics.yaml`
}

/** 从表名取 period/sync/window 后缀。 */
export function periodOfTable(tableName: string): string | null {
  const match = /_([a-z0-9]+)$/.exec(tableName)
  return match ? match[1] : null
}

/** FQN 三段式：dw.{layer}.{table}；四段为字段。 */
export function splitFqn(fqn: string): { catalog: string; database: string; table: string; column?: string } | null {
  const parts = fqn.split(".")
  if (parts.length < 3 || parts.length > 4) return null
  if (!parts.every((part) => /^[a-z][a-z0-9_]*$/.test(part))) return null
  return { catalog: parts[0], database: parts[1], table: parts[2], column: parts[3] }
}

export function tableNameOfFqn(fqn: string): string | null {
  const parts = fqn.split(".")
  return parts.length >= 3 ? parts[2] : null
}
