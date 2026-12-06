/**
 * 处理模式（processingMode）判定：先分实时/批，再选引擎与实现方式。
 *
 * 需求文档只描述业务（含时效 SLA），不承载 Spark/Hive/PySpark 等技术术语。
 * 技术选型只来自：
 * 1. 用户显式 processingMode（最高优先级）；
 * 2. 集群技术栈 + workloadType（batch/streaming）。
 *
 * 判定规则（按业务域约定）：
 * - 实时/流式 → Flink（默认 Flink SQL；复杂状态/低层控制才 DataStream）；
 * - 批处理 → Spark（默认 Spark SQL；SQL 难以表达时才 RDD）；
 * - Kyuubi/Trino/Presto 是即席查询网关，不用于数据处理任务；
 * - Doris/StarRocks/ClickHouse 是报表层存储/服务引擎（或 Flink 的实时结果端），
 *   不作为批/流处理模式推荐。
 */

export const PROCESSING_MODES = [
  "sql",
  "spark-sql",
  "hive-sql",
  "spark-dataframe",
  "spark-rdd",
  "pyspark",
  "flink-sql",
  "flink-datastream",
  "python",
] as const

export type ProcessingMode = (typeof PROCESSING_MODES)[number]
export type WorkloadType = "batch" | "streaming"

export interface ClusterComponentInfo {
  role?: string
  version?: string
}

export interface ClusterInfo {
  clusterName?: string
  displayName?: string
  clusterType?: string
  clusterVersion?: string | null
  status?: number
  components?: ClusterComponentInfo[]
}

export interface StackCapabilities {
  /** 当前技术栈可直接支撑的处理模式（不含即席查询/存储引擎）。 */
  modes: ProcessingMode[]
  /** 批计算引擎（Spark 等）。 */
  batchEngines: string[]
  /** 流计算引擎（Flink 等）。 */
  streamingEngines: string[]
  /** 即席查询网关；只用于查询，不用于数据加工。 */
  adhocQueryEngines: string[]
  /** 报表/服务层存储；可作为 source/sink，不作为处理引擎。 */
  olapStores: string[]
  engines: Array<{ engine: string; clusterName: string; version?: string }>
}

export interface StackDerivation {
  capabilities: StackCapabilities
  recommendedMode: ProcessingMode | null
  reasons: string[]
}

const ADHOC_ENGINES = new Set(["kyuubi", "trino", "presto"])
const OLAP_STORES = new Set(["doris", "starrocks", "clickhouse"])

function lower(value: unknown): string {
  return String(value ?? "").trim().toLowerCase()
}

/** 集群注册表 → 计算能力画像；status=0 的集群不参与判定。 */
export function deriveStack(
  clusters: ClusterInfo[],
  workload: WorkloadType | null,
  preferredCluster?: string,
): StackDerivation {
  const modes = new Set<ProcessingMode>()
  const batchEngines = new Set<string>()
  const streamingEngines = new Set<string>()
  const adhocQueryEngines = new Set<string>()
  const olapStores = new Set<string>()
  const engines: StackCapabilities["engines"] = []
  const reasons: string[] = []
  const wanted = lower(preferredCluster)
  for (const cluster of clusters) {
    if (cluster.status !== undefined && cluster.status !== 1) continue
    const clusterName = String(cluster.clusterName ?? "")
    if (wanted && lower(clusterName) !== wanted) continue
    const type = lower(cluster.clusterType)
    const roles = (cluster.components ?? []).map((component) => lower(component.role))
    const all = [type, ...roles].filter(Boolean)
    const version = cluster.clusterVersion ?? cluster.components?.find((component) => lower(component.version))?.version
    const pushEngine = (engine: string): void => {
      engines.push({ engine, clusterName, ...(version ? { version } : {}) })
    }
    if (all.some((item) => item === "spark")) {
      batchEngines.add(clusterName || "spark")
      modes.add("spark-sql")
      modes.add("spark-dataframe")
      modes.add("spark-rdd")
      pushEngine("spark")
      reasons.push(`${clusterName || "spark"}：批计算引擎 Spark → 默认 Spark SQL，复杂场景才 RDD`)
    }
    if (all.some((item) => item === "flink")) {
      streamingEngines.add(clusterName || "flink")
      modes.add("flink-sql")
      modes.add("flink-datastream")
      pushEngine("flink")
      reasons.push(`${clusterName || "flink"}：实时/流计算引擎 Flink → 默认 Flink SQL`)
    }
    if (all.some((item) => ADHOC_ENGINES.has(item))) {
      adhocQueryEngines.add(clusterName || type)
      reasons.push(`${clusterName || type}：即席查询网关，仅用于查询，不参与数据处理选型`)
    }
    if (all.some((item) => OLAP_STORES.has(item))) {
      olapStores.add(clusterName || type)
      reasons.push(`${clusterName || type}：报表/服务层存储，可作为 source/sink，不作为处理引擎`)
    }
  }
  const available = PROCESSING_MODES.filter((mode) => modes.has(mode))
  const recommendedMode: ProcessingMode | null =
    workload === "streaming"
      ? streamingEngines.size > 0
        ? "flink-sql"
        : null
      : workload === "batch"
        ? batchEngines.size > 0
          ? "spark-sql"
          : null
        : null
  if (!recommendedMode && workload) {
    reasons.push(
      workload === "streaming"
        ? "未发现 Flink 流计算集群，无法执行实时计算"
        : "未发现 Spark 批计算集群，无法执行批处理（即席查询/OLAP 存储不能替代）",
    )
  }
  return {
    capabilities: {
      modes: available,
      batchEngines: [...batchEngines],
      streamingEngines: [...streamingEngines],
      adhocQueryEngines: [...adhocQueryEngines],
      olapStores: [...olapStores],
      engines,
    },
    recommendedMode,
    reasons,
  }
}

/** 模式与计划文件的一致性：空 files 视为“稍后登记”，不提前拦截。 */
export function processingModeFileIssues(mode: ProcessingMode, files: string[]): string[] {
  if (files.length === 0) return []
  const hasSql = files.some((file) => file.startsWith("sqls/"))
  const hasPython = files.some((file) => file.startsWith("python/"))
  const hasSpark = files.some((file) => file.startsWith("spark-app/"))
  const hasFlink = files.some((file) => file.startsWith("flink-app/"))
  const issues: string[] = []
  switch (mode) {
    case "sql":
    case "hive-sql":
      if (!hasSql) issues.push("该模式要求 sqls/<layer>/ 下的 SQL 脚本")
      if (hasSpark || hasFlink) issues.push("该模式不允许 spark-app/flink-app 作业")
      break
    case "spark-sql":
      if (!hasSql && !hasSpark) issues.push("spark-sql 要求 sqls/ 或 spark-app/")
      if (hasFlink) issues.push("spark-sql 不允许 flink-app")
      break
    case "spark-dataframe":
    case "spark-rdd":
      if (!hasSpark) issues.push("该模式要求 spark-app/ 作业")
      if (hasFlink) issues.push("该模式不允许 flink-app")
      break
    case "pyspark":
      if (!hasPython) issues.push("pyspark 要求 python/<layer>/ 作业")
      if (hasSpark || hasFlink) issues.push("pyspark 不允许 spark-app/flink-app")
      break
    case "flink-sql":
      if (!hasSql && !hasFlink) issues.push("flink-sql 要求 sqls/ 或 flink-app/")
      if (hasSpark) issues.push("flink-sql 不允许 spark-app")
      break
    case "flink-datastream":
      if (!hasFlink) issues.push("flink-datastream 要求 flink-app/ 作业")
      if (hasSpark) issues.push("flink-datastream 不允许 spark-app")
      break
    case "python":
      if (!hasPython) issues.push("python 模式要求 python/<layer>/")
      if (hasSpark || hasFlink) issues.push("python 模式不允许 spark-app/flink-app")
      break
    default:
      issues.push(`未知处理模式：${mode}`)
  }
  return issues
}

export function isProcessingMode(value: unknown): value is ProcessingMode {
  return typeof value === "string" && (PROCESSING_MODES as readonly string[]).includes(value)
}

export function isWorkloadType(value: unknown): value is WorkloadType {
  return value === "batch" || value === "streaming"
}

export interface WorkloadInference {
  workloadType: WorkloadType | null
  confidence: "high" | "medium" | "low"
  batchScore: number
  streamingScore: number
  signals: Array<{ type: WorkloadType; text: string; reason: string }>
}

const STREAMING_SIGNALS: Array<{ reason: string; pattern: RegExp; weight: number }> = [
  { reason: "实时/流式", pattern: /实时|流式|streaming/i, weight: 3 },
  { reason: "秒级/毫秒级延迟", pattern: /秒级|毫秒|亚秒|低延迟|亚秒级/i, weight: 3 },
  { reason: "准实时/分钟级", pattern: /准实时|近实时|分钟级|微批/i, weight: 1 },
]

const BATCH_SIGNALS: Array<{ reason: string; pattern: RegExp; weight: number }> = [
  { reason: "T+1/T+0", pattern: /\bT\s*\+\s*[01]\b/i, weight: 3 },
  { reason: "天级/日级/每日", pattern: /天级|日级|每日|按天|日更|日报|日批次/i, weight: 3 },
  { reason: "离线/批量", pattern: /离线|批量|批处理|全量同步/i, weight: 2 },
  { reason: "小时级", pattern: /小时级|每小时|按小时|整点/i, weight: 1 },
]

/**
 * 从业务文本推断 workloadType。只识别业务时效词，不读取 Spark/Flink/Hive 等技术术语。
 * 逐行打分，避免把“履约时效指标”这类业务指标误判成实时计算。
 */
export function inferWorkloadFromText(text: string): WorkloadInference {
  const signals: WorkloadInference["signals"] = []
  let batchScore = 0
  let streamingScore = 0
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    // 只处理包含频率/时效语义的行，普通指标名（如“履约时效”）不参与。
    if (!/时效|频率|更新|产出|调度|延迟|实时|T\s*\+\s*[01]|每日|按天|小时|分钟|秒级|离线|批量/i.test(line)) {
      continue
    }
    for (const signal of STREAMING_SIGNALS) {
      if (!signal.pattern.test(line)) continue
      streamingScore += signal.weight
      signals.push({ type: "streaming", text: line.slice(0, 160), reason: signal.reason })
    }
    for (const signal of BATCH_SIGNALS) {
      if (!signal.pattern.test(line)) continue
      batchScore += signal.weight
      signals.push({ type: "batch", text: line.slice(0, 160), reason: signal.reason })
    }
  }
  const workloadType: WorkloadType | null =
    streamingScore > batchScore ? "streaming" : batchScore > streamingScore ? "batch" : null
  const gap = Math.abs(streamingScore - batchScore)
  const confidence: WorkloadInference["confidence"] = gap >= 4 ? "high" : gap >= 2 ? "medium" : "low"
  return {
    workloadType,
    confidence: workloadType ? confidence : "low",
    batchScore,
    streamingScore: streamingScore,
    signals: signals.slice(0, 8),
  }
}


/** 从处理模式反推 workload，便于用户只传 processingMode 的场景。 */
export function workloadOfMode(mode: ProcessingMode): WorkloadType | null {
  if (mode.startsWith("flink")) return "streaming"
  if (mode.startsWith("spark")) return "batch"
  return null
}

/** 模式对应的主引擎，便于 facts 展示与子 agent 规范注入。 */
export function engineOfMode(mode: ProcessingMode): "spark" | "hive" | "flink" | "python" | "sql" {
  if (mode.startsWith("spark") || mode === "pyspark") return "spark"
  if (mode.startsWith("hive")) return "hive"
  if (mode.startsWith("flink")) return "flink"
  if (mode === "python") return "python"
  return "sql"
}

/** Spark SQL vs RDD 的判断依据（提示词与计划告警共用）。 */
export const SPARK_STYLE_CRITERIA = {
  sql: [
    "结构化表 join / 聚合 / 窗口 / 去重 / 行列转换",
    "分层汇总、宽表加工、标准 ETL",
    "逻辑能用一条或几条 SQL 清晰表达",
  ],
  rdd: [
    "迭代计算、图计算、机器学习等低层算法",
    "复杂二进制/非结构化解析，SQL 难以表达",
    "自定义分区、shuffle、序列化或执行计划控制",
    "过程式/状态机逻辑，或需要调用外部服务的细粒度 UDF",
  ],
}

/**
 * 根据实施步骤文字给出 Spark 实现方式建议。
 * 只作为软判断：默认 SQL；命中 RDD 特征明显多于 SQL 时才建议 RDD。
 */
export function recommendSparkStyle(steps: string[]): {
  style: "sql" | "rdd"
  sqlScore: number
  rddScore: number
  reasons: string[]
} {
  const text = steps.join(" ")
  const reasons: string[] = []
  let sqlScore = 0
  let rddScore = 0
  const sqlSignals = [
    ["join", /join|关联|拉链/i],
    ["聚合", /聚合|汇总|sum\s*\(|count\s*\(|group\s+by/i],
    ["窗口", /窗口|window|rank|row_number/i],
    ["去重", /去重|dedupe|distinct/i],
    ["行列转换", /行列转换|pivot|unpivot/i],
  ] as const
  const rddSignals = [
    ["迭代", /迭代|iteration|循环计算/i],
    ["图/ML", /图计算|graph|机器学习|ml\b|模型训练/i],
    ["复杂解析", /二进制|非结构化|复杂解析|自定义解析/i],
    ["自定义分区", /自定义分区|partitionby|repartitionand|shuffle/i],
    ["过程式", /状态机|过程式|逐条|低层控制|外部服务/i],
  ] as const
  for (const [label, pattern] of sqlSignals) {
    if (pattern.test(text)) {
      sqlScore += 1
      reasons.push(`SQL 适合：${label}`)
    }
  }
  for (const [label, pattern] of rddSignals) {
    if (pattern.test(text)) {
      rddScore += 1
      reasons.push(`RDD 更适合：${label}`)
    }
  }
  return { style: rddScore > sqlScore ? "rdd" : "sql", sqlScore, rddScore, reasons }
}
