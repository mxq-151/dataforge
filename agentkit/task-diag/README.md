# task-diag 取数链路

本套件的所有取数都走 dataforge-server 的 telemetry v1，不再引用旧的日志/运行态接口。

服务端地址与凭据由运行环境注入：

- `DATAFORGE_API_HOST`：例如 `http://127.0.0.1:8083`
- `DATAFORGE_AUTH_TOKEN`：登录后得到的 Bearer token

## 工具 → v1 端点

| 工具 | v1 端点 | 说明 |
|---|---|---|
| `diag-capabilities` | `POST /api/telemetry/v1/metrics/query`（`mode=catalog`）<br>`POST /api/telemetry/v1/logs/query`（64 字节配置探测） | 目录（含 `metricSemantics[]` / `engineEvidence[]`）+ 日志通道探测，产出能力表、DS 共享通道与作用域票据 |
| `diag-resolve-target` | `POST /api/telemetry/v1/metadata/query`（`scope=targets`） | 显式 applicationId / jobId 直接 exact；任务名精确优先、必要时模糊，歧义返回 D02；只有 taskInstanceId + taskType 时推导引擎 |
| `diag-upstream-context` | 无 | 只落目标与缺口；DS 任务日志已改为共享通道，不再写成接口缺失 |
| `diag-collect-logs` | `POST /api/telemetry/v1/logs/query` | `dataType` + `stream` + `target` + `ref`；支持引擎通道与 `ds-task-*` 共享通道；遇到校验器日志会确定性抽取 `gate.json` |
| `diag-collect-task-definition` | `POST /api/telemetry/v1/schedule/task-definition/query` | 直查 DS 任务定义（不再依赖日志回显）：任务类型、`rawScript` / `sql`、Spark `mainClass`/`mainJar`/`programParameters`/`deployMode`；返回前脱敏 |
| `diag-collect-kafka-offsets` | `POST /api/telemetry/v1/metrics/query`（`range`，gauge） | topic / consumer group 位点，返回**窗口增量与逐分区增量**；绝对值是 topic 生命周期累计 |
| `diag-trace-upstream` | `POST /api/telemetry/v1/lineage/query` | 原子血缘反查（主路径内嵌在 `diag-upstream-evidence`，不单独给编排器编排）；代理 Marquez：按 Hive 表分区 / Kafka topic / jfs 路径反查 producer job 与最近运行（`state`/`errorClass`/`errorMessage`/`startedAt`/`endedAt`）；`resolved` / `unresolved` / `backend_missing` 三态，缺口返回 D13 + `requirements[]` |
| `diag-upstream-evidence` | （复合工作流：gate → lineage → instances → definition → producer log） | S1.7 确定性主路径，1 次编排动作产出 `upstream.json` + `ambiguities[]`；ambiguities 为空不派 `diag-upstream` 子 agent |
| `diag-get-baseline` | （待实现，端点未定） | S1.8 SLOW baseline（仅 `mode=SLOW`）：同任务历史耗时 P50/P99 与同环比、同时段资源水位与下游延迟基线，产出 `baseline.json`。**当前无实现**：不可用时按 `BASELINE_MISSING` 降级、`baselinePath=none`，不得用日志/指标临时拼基线 |
| `diag-list-instances` | `POST /api/telemetry/v1/schedule/instances/query` | 按工作流名/任务名/状态/时间窗检索 DS 实例；给 `matchProducerEndedAt` 时按 `endTime` 最近且排除校验任务确定性选实例；接口不可用返回 D13 |
| `diag-check-evidence` | 无（读 `findings.json` / `gate.json` / `upstream.json`） | 证据充分性复核：UPSTREAM 必须指到生产任务实例、分区缺失不得归 CODE、单快照不得判停止 |
| `diag-collect-exceptions` | `POST /api/telemetry/v1/exceptions/query` | Flink `exception_summary`；按 `ref.jobId` 取结构化异常，不拍平成日志行 |
| `diag-collect-runtime` | `POST /api/telemetry/v1/metrics/query`（`instant`） | 仅 spark / flink；按 `metricSemantics[]` 解析指标所属组件（Spark JVM 在 `spark.shs`） |
| `diag-compare` | `POST /api/telemetry/v1/metrics/query`（`range` + `rate`） | 只对 counter 发 `rate=true`；gauge / 类型未知自动降级为原值并标注 `rateFallback` |
| 指标数据 | `POST /api/telemetry/v1/metrics/query`（`instant/range/catalog`） | 目录新增 `metricSemantics[]`；未知指标返回 typed `METRIC_NOT_EXPOSED`，不是 400 |
| 作业配置 | `POST /api/telemetry/v1/metadata/query`（`scope=config`） | Spark 走 spark-shs provider，`ref.applicationId` 必填 |

## 归因唯一出口

| 结论域 | 唯一合法来源 | 落盘 |
|---|---|---|
| 引擎归因 | 引擎 agent（diag-spark / diag-flink / …） | `findings.json` |
| DS 调度归因 | `diag-scheduler`（条件触发，≤6 次） | `scheduler-findings.json` |
| 上游事实 | `diag-upstream-evidence`（主路径）/ `diag-upstream`（歧义兜底，≤4 次） | `upstream.json`（不进 verdict） |
| 跨域融合 | 编排器只排序并列，不写 rootCause；冲突并列标注 | — |

## 子 agent 清单

| subagent | 触发阶段 | 职责 | 结论上限 |
|---|---|---|---|
| `diag-orchestrator` | S0–S6 | 状态机、派发、预算、复核与落盘编排 | — |
| `diag-spark` | S2 | 作业级指标 + 任务日志归因 | L1（仅指标 L2） |
| `diag-flink` | S2 | 异常摘要 + checkpoint/背压归因 | L1（仅指标 L2） |
| `diag-doris` | S2 | FE/BE 进程日志与慢查询审计 | L3 |
| `diag-starrocks` | S2 | 配置层验证路径；环境未部署时只出 UNRESOLVED | L4 |
| `diag-clickhouse` | S2 | server 进程日志归因 | L3 |
| `diag-hbase` | S2 | Master/RegionServer 进程日志归因 | L3 |
| `diag-kafka` | S2 | broker 日志 + 位点窗口增量 | L3 |
| `diag-scheduler` | S1.75 / S2.5 | DS 调度语义归因的唯一出口；平台健康超出范围 | 按证据 |
| `diag-upstream` | S1.7 | 仅解析 `ambiguities`，定稿 `upstream.json` | 不下 verdict |
| `diag-review` | S5.5 | 一次证据复核，回传 pass/issues | 不改写结论 |

`diag-get-baseline` 仍未实现：SLOW 一律 `baselinePath=none`，由引擎 agent 写
`BASELINE_MISSING` 并降级表达；不得用日志或指标临时拼基线。

## 读写闸（`agentkit/shared/plugin/guard.ts`，四套共用）

构建时四套的 `fs/plugin/guard.js` 都由 `shared/plugin` 编译，**字节一致**，物化顺序不再决定谁的规则生效。

- **写**：需求文档 `*_开发需求.md` 与 `requirement-docs/**` **不再拦截**（req-doc 3.0.0 起由
  doc-writer 在写审循环中直接编辑）；证据包 `.diag/runs/<runId>/evidence/**`、四套状态目录（`.docagent` / `.dwagent` /
  `.diagagent` / `.analysisagent`）、`.git`、`node_modules` 与越界路径拒绝（`D08_WRITE_FORBIDDEN`）；
  其余路径（诊断产物、代码、DDL、`analysis/` 等）放行——各套件靠工具层与 prompt 约束自己的产物域。
- **读**：拒绝 `read` / `grep` 访问 `.diag/runs/<runId>/evidence/**` 与 `*.log|*.out|*.err`
  （`D15_READ_FORBIDDEN`）；结论/元数据文件（scope/capabilities/findings/upstream/gate/audit/
  scheduler-findings）、handoff 与项目源码放行。

读闸只拦「日志原文/证据包正文」这一类，不是结论文件白名单——白名单由
`diag-orchestrator` 的 prompt 约束（opencode frontmatter 只支持布尔 `read`）。

## 数据标识

通道身份是「四元组 + 数据类型 + 流」：

```
serviceType → componentId → hostId → dataTypeId (+ stream)
```

- `dataTypeId = log.service`：服务自身运行日志，后端只允许 local-disk / elasticsearch；
- `dataTypeId = log.task`：在服务上运行的任务日志；YARN 后端要求 `taskId` / `jobName`；
- `dataTypeId = log.task` + `serviceType=ds`：DS 调度侧任务日志，后端是 `ds-api`，要求 `ref.jobId`（即 taskInstanceId）或 `jobName`；
- `hostId` 默认 `cluster`；local-disk 命中多个 host 时后端返回 `HOST_REQUIRED`，需在工具参数里显式传 `hostId`；
- 幂等键：`serviceType|componentId|hostId|dataTypeId|stream|<sorted-ref>`。

跨引擎通道返回 D04；本引擎但能力表判定不可用返回 D10；二者都不发后端请求。DS 共享通道不参与 D04。

## 能力判定

- 目录只声明「数据类型 × 支持的后端」，不暴露实例是否配置；
- 因此对每个日志通道做一次 `maxBytes=64`、哨兵关键词的配置探测：
  - 配置了 → `ok`，通道可用；
  - 没配置 → `NOT_CONFIGURED`，能力表带 `code` 与 `requirements[]`；
- 结构化指标通过 `metrics/query (mode=catalog)` 的 `metricSemantics[]` 判定：
  - `available=false` → 实例未暴露；
  - `typeKnown=false` → 可查但 `rate=true` 会被拒绝；
  - 目录没有定义时标 `unverified`，不能当成 0；
- 结构化证据（Flink `exception_summary`）按 `engineEvidence[]` 的 `supportedBackends[].status` 判定；
- `diagnosable` 按 mode 读：SLOW 只认指标通道，仅有日志通道时最多 `partial`（缺 baseline 支撑，报告级别受限）；
- DS 共享通道只在有 `taskInstanceId` 时探测；`jobName` 不全局唯一，不在能力阶段按名字扫描；
- 不可用信号必须带 `code` + `requirements[]`，不允许只写「缺少能力」。

## 当前环境与已知缺口

本机验证环境配置了 `flink-rest`、`victoriametrics`、`ds-api`、`yarn`、`marquez`，没有配置 local-disk / ES，因此：

- Flink 运行态（snapshot / compare / exception summary）可查到真实数据；
- DS 调度侧任务日志可通过 `ds-task-*` 查询；
- Spark 的 `yarn-am` / `yarn-generic` 任务日志可查到真实 executor / AM 输出；
- `spark-driver-log` / `spark-executor-log` 仍会真实返回 `NOT_CONFIGURED`，不是空数组；
- Spark JVM 指标走 `spark.shs`（VictoriaMetrics），作业级指标走 `spark.driver` / `spark.executor`（spark-shs-rest）；
- 数据集血缘（Marquez）与 DS 实例/任务定义查询已可用；缺配置时按 `backend_missing` + `requirements[]` 降级。

能力表分两层，避免 agent 看到运维实现：

- `capabilities.json`：agent 逻辑视图（通道 id/status/stream/coverage、指标族、逻辑缺口），约 3–4 KB；
- `capabilities.full.json`：运维/报告完整表（backend、`requirements[]`、`metricSemantics[]`），由 `diag-save-report` 在报告层确定性合并缺口。

仍需后端补齐的能力：

| 缺口 | 原因 | 需要的接口/配置 |
|---|---|---|
| YARN 运行中容器日志（未挂盘） | 聚合未完成时需回退 NM 本地目录 | 配置 `telemetry.backends.yarn[].node-log-root`，或开启日志聚合 |
| Spark SHS 文本日志 | `/logs` 返回事件日志 zip | 用 local-disk / ES 采集文本日志 |
| Doris / ClickHouse / StarRocks 慢查询 | Doris 已实现；其余仍是 `declared_not_implemented` | 实现对应 slowquery 后端或配置 local-disk slowquery 源 |
| Hudi timeline / compaction | 服务端无 Hudi 元数据接口，Hudi 未登记为可诊断引擎 | 新增 Hudi probe 并登记引擎画像；当前 hudi / pulsar 任务走 `diag-unsupported-report` |
| StarRocks 真实环境 | 未部署 | 部署后配置对应日志源与指标端点 |
| **Spark 结构化执行细节** | 无 event log / stage / executor 结构接口 | SHS REST（stage/task/executor）或解析 event log；当前只能用文本日志 + 指标 |
| DS `stderr` 通道 | 返回内容与 stdout 相同，不能当独立证据 | 修正 `DsApiLogBackend` 的 stream 映射 |


## 验证

```bash
cd /Users/mxq/Desktop/dataforge
npm run build:agentkits
npx vitest run agentkit/task-diag/lib/diag.test.ts agentkit/task-diag/lib/upstream.test.ts
```

真实链路复跑（默认跳过，需 dataforge-server / 有效 token / 演练数据）：

```bash
DIAG_E2E=1 npx vitest run agentkit/task-diag/lib/replay.tmp.test.ts
```

真实链路验证需要 dataforge-server 已启动，并注入 `DATAFORGE_API_HOST` / `DATAFORGE_AUTH_TOKEN`。

## 对接验证（2026-11-21，容器后端）

无需演练数据的只读冒烟（默认跳过；覆盖 catalog / targets / DS 实例 / 血缘 / 三个工具级调用）：

```bash
DIAG_SMOKE=1 npx vitest run agentkit/task-diag/lib/live-smoke.tmp.test.ts
```

- `DATAFORGE_API_HOST` 缺省 `http://127.0.0.1:8082`（All-in-One 容器端口；直接运行后端是 8083，显式注入即可）；
  `DATAFORGE_AUTH_TOKEN` 缺省读 `/tmp/df_token`。
- 期望全部通过：目录可读、未命中任务名返回 typed 结果（不 500）、DS 通道可达、
  `diag-capabilities` 落 scope 票据、`diag-list-instances` 走 scope 检索、
  `diag-resolve-target` 未命中给明确缺口。
- 血缘断言分两阶段（验证「集群注册表动态装配」对诊断链路的作用）：
  - 未注册 marquez 集群：`lineage/query` 返回 typed 缺口（requirements 指到
    `telemetry.lineage.marquez.base-url`），`backend.selected=null`；
  - 注册后（`POST /api/cluster`：`clusterType=marquez`、角色 `api`、`connectInfo=http://127.0.0.1:5000`）
    加 `DIAG_EXPECT_LINEAGE_OK=1` 重跑：`backend.attempts[0].backendId=marquez`，数据集不存在时
    返回 typed `NOT_FOUND`——代理链路已通，只差 Marquez 里有该链路的 OpenLineage 事件。
