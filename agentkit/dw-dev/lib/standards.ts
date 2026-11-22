/**
 * 七份规范的最小固化版（设计文档第 3 章 / R18 standards_subset）。
 *
 * 平台打包只分发 tool/、plugin/、agent/、command/，工作区没有 standards/ 目录；
 * 因此把规范以文本常量内置，由 dw_standards 按 agent 声明的 subset 返回。
 * 规范文本与设计文档第 3 章一致，省略的是示例与重复说明。
 */

export type StandardId =
  | "01_metrics_spec"
  | "02_code_header_spec"
  | "03_directory_spec"
  | "04_naming_spec"
  | "05_layering_spec"
  | "06_data_quality_spec"
  | "07_schedule_spec"

export const STANDARD_IDS: StandardId[] = [
  "01_metrics_spec",
  "02_code_header_spec",
  "03_directory_spec",
  "04_naming_spec",
  "05_layering_spec",
  "06_data_quality_spec",
  "07_schedule_spec",
]

export const STANDARDS: Record<StandardId, string> = {
  "01_metrics_spec": `# 指标输出规范
每个指标必须包含：metric_code、metric_name、domain、business_process、caliber、formula、
grain、dimensions、unit、precision、null_handling、dedup_rule、time_field、output_table、
output_columns、sla、owner、source_tables。
- metric_code 格式 M_{domain}_{业务对象}_{度量}_{粒度}，G2 经 metric_reserve 注册，全局唯一，同码不同义 REJECT。
- G1/G2 只登记业务短名+语义；output_table/time_field/source_tables 在 G3 由 naming-guardian 分配 FQN 后机械回填并随契约冻结。
- 每个指标恰好一个 output 绑定（output_table + output_columns）；中间列在契约标 binding=process 仅作追溯。
- caliber 必须含可判定条件（状态枚举、时间归属、去重键），禁止“按业务需要”。
- formula 引用的字段必须是 FQN 或已登记别名。
- 文档中指标引用一律“指标名称(M_XXX)”。`,

  "02_code_header_spec": `# 代码头规范（header_parser 唯一真源）
HEADER_BLOCK := '/*' LINE* '*/'（SQL/Scala/Java/Flink）或 '"""' LINE* '"""'（Python）
LINE := \\s*\\*\\s*@(key)\\s*[:：]\\s*(value)
- 必须位于文件第 1~3 行的连续块；中途出现非代码头行即结束。
- 禁止用 --、//、# 书写代码头。
- 必填：@备注 @引擎 @依赖 @数据源 @产出表；可选：@程序参数 @指标编码 @负责人。
- @备注 只作人读描述，不得承载指标编码。
- @依赖：{调度项目}.{前置任务名}，英文逗号分隔，无则填“无”，不得带扩展名。
- @程序参数：--键 值；时间类值必须是 \${变量名}，正文同名同大小写；代码头与正文禁止 \$[。
- @指标编码 逐个须在 metric_registry status=active。
- @产出表 必须是契约登记的 FQN；DDL 的 @产出表 必须与文件名 {database}.{table} 一致。
- @引擎 枚举：kyuubi/spark-sql/hive/doris/starrocks/clickhouse/spark-python/
  spark-scala/spark-java/flink-scala/flink-java/python。
- @数据源 与 catalog 映射表一致（dw.dws->dw_hive、dw.ads->dw_doris）。`,

  "03_directory_spec": `# 目录规范
- design-docs/：00_需求追溯矩阵.md、01_数仓设计说明书.md、02_指标字典.md、03_数据字典.md、
  04_任务依赖与调度.md、05_代码头规范符合性报告.md；文件名固定，全 FQN。
- code/：code/{sql|pyspark|spark-jvm|flink-jvm}/{layer|realtime|batch}/{domain}/{task_name}.{ext}；
  task_name = 调度任务名 = 文件名；layer/domain 必须与 @产出表 FQN 对应。
- DQC：每张非 external 产出表附带 {task_name}_dqc 校验任务，同层同域，@依赖 指向产出任务。
- ddl/：ddl/{hive|doris|starrocks|clickhouse|flink}/{layer|realtime|batch}/{database}.{table}.sql；
  文件名 = FQN 后两段，禁止用 catalog 段；每张表 ×（physical_engine + replicas）恰好一个 DDL。
- contracts/schema_contract.{run_id}.json：dw-modeler 唯一写入，G3 冻结后只读（reopen 除外）。
- scheduling/{task_name}.yaml：与代码 task_name 一一对应；\$[yyyyMMdd-1] 只允许出现在这里。
- runs/{run_id}/：派生报告（机器级 procs 下），不参与判定；gate_log.md 由 state 渲染，禁止手写。`,

  "04_naming_spec": `# 命名规范
- 表 FQN：{catalog}.{database}.{table}；字段 FQN 再加 .{column}；catalog=dw；database=layer。
- catalog+database 唯一决定物理引擎：ods/dwd/dws/dim -> Hive(Kyuubi)，@数据源 dw_hive；
  ads -> Doris，@数据源 dw_doris；Doris 查询副本由契约 replicas 声明。
- B1（ods/dwd/dim）：{layer}_{domain}_{business_process}[_{descriptor}]_{sync}，
  sync ∈ df/di/hf/hi/snap/zip。
- B2（dws/ads）：{layer}_{domain}_{business_process}[_{descriptor}]_{window}，
  window ∈ 1d/1h/7d/1w/1m/nd/td。
- 表名 <=64，全小写下划线；第二段 domain 必须已登记；后缀必须与契约 period、调度周期一致。
- 字段：全小写+下划线，<=32，禁保留字；同义同名、异义禁止同名。
- 度量后缀 _amt/_cnt/_qty/_rate/_flag/_ts/_dt；维度标识后缀 _id/_no/_code/_name/_type/_level。
- 审计列：etl_time datetime、etl_source string，非 external 表必须追加。
- 分区：日表 dt(string,yyyy-MM-dd)；小时表 dt + hour(int,0-23)；禁止 date/day/pt/p_hour。
- 临时表 tmp_{domain}_{用途}_{yyyymmdd}，不入注册表/契约，禁止被依赖。
- 指标编码：M_{domain}_{业务对象}_{度量}_{粒度}。
- 冲突归一化：小写化、去下划线、去单复数 s/_list/_info、去量词后缀后比较。`,

  "05_layering_spec": `# 分层建模规范
- ODS：源系统镜像，external=true，不做清洗转换。
- DWD：同一业务过程一张明细宽表；维度退化字段在注册表登记同义同名；同步策略按上游刷新频率选 di/df/hi/hf。
- DWS：以 grain 为单位的轻度汇总，window 后缀与调度周期一致；禁止跨域 join 产出。
- ADS：面向应用的结果表，主引擎 Doris；一个应用主题一张表，禁止输出裸明细。
- DIM：一致性维度；小维表 snap，大维表 df/zip；拉链表必须含 start_dt/end_dt，end_dt 里程碑 '9999-12-31'。
- 所有非 external 表必须可幂等回刷（INSERT OVERWRITE 或可重算 checkpoint）；禁止 SELECT *。`,

  "06_data_quality_spec": `# 数据质量规范
契约每张非 external 表必须携带 quality_rules，最少含 pk_unique 与 row_count_fluctuation 各一条：
- pk_unique：grain 列组合唯一，重复率 = 0。
- row_count_fluctuation：与前 7 天均值偏差 <= 50%。
- null_rate：核心度量列空值率 <= 1%。
- value_range：枚举列取值 ⊆ 契约登记枚举。
- reconcile：上游明细聚合值与产出表偏差 <= 0.5%（T+1 全量；样例模式跳过）。
- 需求侧 7 类映射：PRIMARY_KEY_UNIQUE→pk_unique、NOT_NULL→null_rate、VALUE_RANGE→value_range、ROW_COUNT_FLUCTUATION→row_count_fluctuation、UPSTREAM_DOWNSTREAM_RECON→reconcile；ROW_COUNT_MOM→row_count_fluctuation 与 METRIC_CONSISTENCY→reconcile 是有损映射，契约必须写 business_rule_type 保留原语义。
落地：每张非 external 产出表附带 {task_name}_dqc 任务，@依赖 指向产出任务，随代码过 G4~G6。
失败：DQC 失败阻断下游依赖，告警分级 P0/P1。`,

  "07_schedule_spec": `# 调度配置规范（DolphinScheduler）
scheduling/{task_name}.yaml 必填：task_name、project、schedule_type(cron)、cron、timeout_min、
retry{times,interval_min}、alarm_group、priority、queue、worker_group、params。
- params 是 \$[...] -> \${变量} 的映射，\$[...] 只允许出现在本文件。
- depends_on 必须与代码头 @依赖 完全一致（dep_check 双向核对）。
- 默认：T+1 SLA 08:00、重试 2 次/间隔 5 分钟、超时 120 分钟、告警组 dw_p1；覆盖必须显式。
示例：
task_name: dws_trade_order_agg_1d
project: dw_project
schedule_type: cron
cron: "0 30 0 * * ? *"
timeout_min: 120
retry: {times: 2, interval_min: 5}
alarm_group: dw_p1
priority: medium
queue: dw_batch
worker_group: default
params: {day: "\$[yyyyMMdd-1]"}
depends_on: [dw_project.dwd_trade_order_detail_df]`,
}

/** 按 agent 声明的 subset 返回规范文本；未知 id 直接报错，避免静默漏注入。 */
export function standardsText(ids: string[]): { text: string; unknown: string[] } {
  const unknown = ids.filter((id) => !(id in STANDARDS))
  const ordered = STANDARD_IDS.filter((id) => ids.includes(id))
  const text = ordered.map((id) => STANDARDS[id]).join("\n\n")
  return { text, unknown }
}

export function allStandardsText(): string {
  return STANDARD_IDS.map((id) => STANDARDS[id]).join("\n\n")
}
