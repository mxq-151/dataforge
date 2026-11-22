# req-doc 与 dw-dev 中间产物保留方案

> 范围：只讨论 `req-doc` 与 `dw-dev` 两个持续迭代 kit 的中间产物。
> 判断标准只有一条：**以后会不会有人需要拿它解释「当时为什么这么定」**。
> 本文只出方案，不改代码。

## 1. 结论先行

1. 两个 kit 现在都没有真正的「保留策略」，只有「当前状态 + 覆盖写」：
   - `req-doc` 的 `.work` 是扁平目录，同一工作区换业务会互相覆盖；
   - `dw-dev` 的 `runs/<runId>/` 已按 run 隔离，但报告与状态字段没有分级保留。
2. 必须保留的只有三类：**证据快照、决策日志、修订历史**。
3. 其余中间产物默认走两条路：**可摘要化**（保留结论与引用，丢正文）或**过期即清**（不可再被引用就删）。
4. 清理触发条件建议用**引用可达性**，而不是按时间无差别删除；但当前引用关系没有完整记录，这是本方案最大的前置缺口。
5. `req-doc` 需要把 `.work` 从「单层扁平目录」迁到「按 runId 分目录 + 兼容读层」；`dw-dev` 不需要搬 `runs/`，只需要补引用索引与摘要层。
6. 不建议做「全量留历史」：原始样例、子代理全文回传、每轮预算流水都不应该长期保留。

## 2. 现状摸底

### 2.1 req-doc 实际产出

| 路径 | 关键字段 | 谁写 | 谁读 |
|---|---|---|---|
| `.work/run.json` | `runId`、`businessName`、`parentSessionId`、`parentSessionIdSource`、`createdAt`、`updatedAt`、`previousBusinessNames` | `extract-context`（S0） | `extract-context`、`doc-sessions` |
| `.work/context.json` | `runId`、`businessName`、`targetFile`、`exists`、`extractedAt`、`requestText`、`requestTextTruncated`、`titleTree`、`chaptersPresent`、`existingMetricNames`、`sizeBytes` | S0 | S0.5、S0.6、`doc-sessions`、`finalize-doc`、`submit-*` |
| `.work/data-inventory.json` | `businessName`、`requestText`、`queriedAt`、`source`、`status`、`env`、`keywords`、`stats`、`tables`、`indicators`、`quality`、`previews`、`evidence`、`errors`、`gaps` | `data-inventory`（S0.5） | `goal-candidates`、`check-goal-grounding`、`review-context`、`doc-sessions`、`chapter-writer`（经 ContextPacket `evidencePaths`） |
| `.work/goals.json` | `businessName`、`createdAt`、`candidates[]`（`id/goal/confidence/evidence/dataReadiness`） | `goal-candidates`（S0.6 submit） | `goal-candidates`（select） |
| `.work/goal-selection.json` | `selectedAt`、`goal`、`confidence`、`source`、`evidence`、`goalSource` 相关字段 | `goal-candidates`（select/custom） | `check-goal-grounding`、`review-context`、`doc-sessions`、`chapter-writer`（第 1 章） |
| `.work/sec{1..9}.json` | `chapter`、`payload`、`submittedAt`、`revision`、`writerSessionId` | `submit-chapter` / `submit-metrics-batch` / `patch-chapter` | `doc-sessions`、`review-context`、`validate-json`、`check-logic-graph`、`finalize-doc` |
| `.work/review.json` | `businessName`、`updatedAt`、`reviewerSessionId`、`findings[]`（`id/severity/status/chapter/metric/claim/evidence/suggestion`） | `submit-review-findings` | `review-context`、`finalize-doc`、`doc-sessions` |
| `.work/goal-grounding.json` | 目标是否有数据依据的检查结果、`issues`、时间戳 | `check-goal-grounding` | `s2-gate`、编排器 |
| `.work/logic-errors.json` | 逻辑图检查结果、`issues` | `check-logic-graph` | `s2-gate`、`finalize-doc` |
| `.work/errors.json` | 章节/字段结构校验结果 | `validate-json` | `s2-gate`、编排器 |
| `.work/budget.json` | `limits`、`usage`、`paused`、`pausedReason`、`pausedAt`、`updatedAt`、`trail` | `req-budget`、S0、`data-inventory` | `doc-sessions`、`extract-context`、`data-inventory`、`req-budget` |
| `docs/{业务}_开发需求.md` | 最终 9 章文档 | `finalize-doc` | 用户、`dw-dev` G1 |
| `docs/{业务}_审查报告.md` | 审查结论 | `submit-review-findings`（finalize） | 用户、评审 |
| `docs/{业务}_交付映射.json` | owner、requirementId、指标短名/域码/分层 | `finalize-doc` | `dw-dev`、用户 |

补充事实：

- `S0` 会主动删除 `data-inventory.json`、`goals.json`、`goal-selection.json`，避免上一轮证据给新业务背书。
- `sec{N}.json` 只保留**最新 revision**，旧 revision 没有落盘，因此当前无法支撑「评审对比上一版」。
- `review.json` 的 `findings[].evidence` 是自由文本，没有结构化引用字段。
- `budget.json.trail` 是逐次流水，长期运行会线性增长。

### 2.2 dw-dev 实际产出

| 路径 | 关键字段 | 谁写 | 谁读 |
|---|---|---|---|
| `.dwagent/state.json` | `version`、`activeRunId`、`runs[runId]`：`reqPath`、`deliveryPath`、`status`、`currentStage`、预算、`stages`、`gates[]`、`artifacts{}`、`expected{}`、`attempts{}`、`events[]`、`usage[]`、`reopen`、`review`、`force` | `dw_state` 全部 action | 所有 `dw_*` 工具、`render` |
| `.dwagent/registry.json` | 已分配的域码、表/列/FQN、指标绑定、任务名 | `dw_naming` | `dw_contract`、`dw_submit_contract`、命名校验 |
| `runs/{runId}/req_spec.yaml` | G1 需求规格 | `dw_submit_spec(req_spec)` | G2/G3、`dw_contract`、`dw_docs` |
| `runs/{runId}/metrics.yaml` | G2 指标口径 | `dw_submit_spec(metrics)` | G3、`dw_docs`、契约回填 |
| `contracts/schema_contract.{runId}.json` | 建模契约、表/字段/质量规则/绑定 | `dw_submit_contract` | G3 之后所有 Gate、`dw_docs`、codegen、DDL |
| `runs/{runId}/review_report.json` | G5 审查报告 | `dw-code-reviewer` | G5 门禁、人工 |
| `runs/{runId}/lint_report.json` | 代码头检查结果 | `dw_header` | G4/G7、`dw_docs` |
| `runs/{runId}/ddl_report.json` | DDL 检查结果 | `dw_ddl_check` | G4/G6 |
| `runs/{runId}/quality_report.json` | DQC 样例校验结果 | `dw_quality_check` | G6 |
| `runs/{runId}/sample/{table}.json` | 样例行数据 / history | 人/上游放置 | `dw_quality_check` |
| `runs/{runId}/gate_log.md` | 阶段、裁决、产物、成本摘要 | `dw_state render` | 人工、评审 |
| `runs/{runId}/blocked_report.md` | 阻塞原因、重试计数、人工通道 | `dw_state render` | 人工 |
| `code/`、`ddl/`、`scheduling/`、`design-docs/` | 最终交付产物 | codegen/ddl/doc writer | 用户、G4/G6/G7 |

补充事实：

- `state.json` 一个文件承载所有 run；`runs/{runId}/` 已按 run 隔离，没有覆盖问题。
- `usage[]` 是逐次 token/费用流水；`gate_log.md` 只输出汇总。
- `attempts{}` 是跨 session 重试计数，Gate 通过后不再需要长期保留。
- `gate_log.md`、`blocked_report.md` 是**可重渲染的派生视图**，不是事实源。
- `sample/` 是原始数据，不是证据快照；不应长期保留。

## 3. 三类清单

### 3.1 必须保留

保留理由统一是：能回答「当时为什么这么定」，或能支撑评审对比。

| kit | 文件/字段 | 为什么必须保留 |
|---|---|---|
| req-doc | `.work/run.json` 全量 | 运行身份与 `parentSessionId` 溯源；没有它无法解释这是哪次运行、谁触发 |
| req-doc | `.work/context.json` 的 `runId/businessName/targetFile/extractedAt/requestText/titleTree/existingMetricNames` | 输入快照；回答「当时基于什么需求原文和已有文档写的」 |
| req-doc | `.work/goal-selection.json` 全量（`goal/confidence/source/evidence/selectedAt`） | 第 1 章目标的拍板依据；R20 的核心证据 |
| req-doc | `.work/review.json` 的 `findings[]`（`id/severity/status/chapter/claim/evidence/suggestion`） | 审查结论本身；回答「哪些问题被提出、如何关闭」 |
| req-doc | `.work/sec{N}.json` 的**最新版 + 每次 revision 快照** | 支撑评审对比上一版；当前只有最新版，revision 快照需要补 |
| req-doc | `.work/goal-grounding.json`、`.work/logic-errors.json`、`.work/errors.json` 的**最终结论** | 门禁判定依据；只保留最后一次判定，不要每轮全量 |
| req-doc | `docs/{业务}_开发需求.md`、`docs/{业务}_审查报告.md`、`docs/{业务}_交付映射.json` | 最终交付物与交付契约，不属于中间产物，天然保留 |
| dw-dev | `.dwagent/state.json` 的 `runs[].gates[]`、`events[]`、`review`、`reopen`、`force` | 决策日志：谁在哪个 Gate 拍了什么板、是否人工放行/解冻 |
| dw-dev | `.dwagent/state.json` 的 `runs[].artifacts{}`（`path/sha256/producedBy/attempt/status`） | 产物证据快照：证明某版文件由谁在何时产出，不保存文件正文 |
| dw-dev | `.dwagent/state.json` 的 `runs[].reqPath/deliveryPath/status/currentStage` | 运行身份与阶段结论 |
| dw-dev | `runs/{runId}/req_spec.yaml`、`metrics.yaml` | G1/G2 的输入事实，解释后续建模与指标口径从哪来 |
| dw-dev | `contracts/schema_contract.{runId}.json` | 建模拍板结果，G3 之后所有 Gate 的事实源 |
| dw-dev | `runs/{runId}/review_report.json` | G5 审查结论；回答「为什么允许/不允许进入 G6」 |
| dw-dev | `runs/{runId}/gate_log.md`、`blocked_report.md` 的**最终版** | 人工处理与复盘的入口；可由 state 重渲染，但最终版应保留 |
| dw-dev | `code/`、`ddl/`、`scheduling/`、`design-docs/` | 最终交付物，不属于中间产物 |

### 3.2 可摘要化

原则：保留「结论、计数、引用」，丢弃「正文、样本、逐条流水」。

| kit | 文件/字段 | 摘要化方式 |
|---|---|---|
| req-doc | `.work/data-inventory.json` 的 `tables/indicators/quality/evidence/gaps` | 保留 `stats`、表 `ref/name/topic/owner/detailStatus`、指标 `name/code/tableRef`、质量 `ruleCount/problemRuleCount`、`evidence[]` 的 `kind/ref/name`、`gaps[]`；丢弃 `keyColumns` 明细、`previews` 行数据、`errors[].message` 长文 |
| req-doc | `.work/data-inventory.json` 的 `requestText` | 与 `context.json` 重复，摘要层只保留 hash 或前 200 字 |
| req-doc | `.work/goals.json` 的 `candidates[]` | 选中后保留每个候选的 `id/goal/confidence/evidence` 摘要，丢弃评分中间计算 |
| req-doc | `.work/budget.json.trail` | 保留 `limits/usage/paused/pausedReason/pausedAt` 与会改变状态的 trail 事件（pause/approve）；逐次 spend 流水按天汇总 |
| req-doc | `.work/review.json` 的已关闭 `findings` | 保留 `id/severity/status/chapter/claim/evidence`；`suggestion` 长文可截断到 200 字 |
| dw-dev | `.dwagent/state.json` 的 `usage[]` | 保留按 agent/stage 的日汇总；逐次调用流水在 run 终态后丢弃 |
| dw-dev | `runs/{runId}/lint_report.json`、`ddl_report.json`、`quality_report.json` | Gate 通过后保留 `passed`、失败规则计数、失败文件清单；逐条 `issues[]` 正文摘要化 |
| dw-dev | `.dwagent/state.json` 的 `attempts{}` | Gate 通过后只保留「最终 attempt 数 + 最后错误码」；逐文件重试明细清理 |
| dw-dev | `runs/{runId}/blocked_report.md` | 已解除阻塞后可由 state 重渲染，只保留最终版或摘要 |
| 两者 | 子代理 `ChildResult` | 不保存每轮全文；只保留每个 agent 的**最新** `status/summary/evidenceRefs/gaps`，历史轮次覆盖 |

### 3.3 过期即清

原则：不可再被文档、审查结论或决策日志引用，且能从事实源重算。

| kit | 文件/字段 | 清除依据 |
|---|---|---|
| req-doc | `.work/data-inventory.json` 的 `previews` 原始行、`errors[].message` 长文 | 样例不是证据；保留 `previews[].status/reason` 摘要即可 |
| req-doc | `.work/goals.json` 未被选中的候选全文 | 选中结果已在 `goal-selection.json`；候选只留摘要 |
| req-doc | `.work/sec{N}.json` 的历史 revision（超过保留窗口） | 只保留最近 N 版（建议 N=3）与所有被 review/finalize 引用过的 revision |
| req-doc | `.work/budget.json.trail` 超过窗口的逐次流水 | 汇总已保留；窗口外流水无解释价值 |
| req-doc | S0 已清理的旧 `data-inventory/goals/goal-selection` | 现有行为，保留 |
| req-doc | 临时锁文件、失败重试中间文件 | 无引用、可重算 |
| dw-dev | `runs/{runId}/sample/{table}.json` | 原始样例数据；质量结论已进 `quality_report` 摘要 |
| dw-dev | `runs/{runId}/quality_report.json` 的逐行结果（G6 通过后） | 保留规则维度汇总即可 |
| dw-dev | `runs/{runId}/lint_report.json` 的逐条 issue（Gate 通过后） | 保留失败规则/文件摘要 |
| dw-dev | `.dwagent/state.json` 的 `expected{}` | 可由契约重算，不承担解释职责 |
| dw-dev | `.dwagent/state.json` 的 `usage[]` 逐次流水（run 终态后） | 汇总在 `gate_log` 与日汇总中 |
| dw-dev | `blocked_report.md` 的旧版本 | 由 state 重渲染；保留最终版 |
| 两者 | 子代理原始回传全文、失败重试中间态 | 结论已进 findings/review/gate；原文不承担「为什么这么定」 |

## 4. 清理触发条件：引用可达性

建议引入「引用索引 + 过期时间」双条件，满足任一保留条件就不删：

1. 被最终文档引用：`docs/{业务}_开发需求.md` 的章节内容/frontmatter 指向的 `sec{N}.json` revision。
2. 被审查结论引用：`review.json.findings[].evidence` / `artifacts` 指向的文件或 revision。
3. 被决策日志引用：`state.events[]`、`state.gates[].reasons`、`gate_log.md` 的产物表指向的路径。
4. 被交付契约引用：`docs/{业务}_交付映射.json`、`contracts/schema_contract.{runId}.json` 引用的上游文件。
5. 在保留窗口内：例如最近 3 个 revision、最近 30 天预算流水、run 终态后 30 天。

执行时机建议：

- `req-doc`：`finalize-doc` 成功后、下一次 S0 开始时。
- `dw-dev`：`dw_state finish` 进入终态后、`dw_state render` 前。
- 两者都提供 `retention --dry-run`，先输出将删除清单，再执行。

**当前缺口**：引用关系没有结构化记录。

- `review.json.findings[].evidence` 是自由文本，不能稳定解析出文件/revision。
- `state.events[]` 有 `target/detail`，但没有统一的 `refs[]`。
- `sec{N}.json` 没有 revision 文件，无法引用「上一版」。
- `gate_log.md` 的产物表有路径与 sha，但它是派生视图，不适合作为唯一事实源。

## 5. 目录形态调整

### 5.1 req-doc：按 runId 分目录

```text
.work/
  runs.index.json                 # { activeRunId, runs: [{runId,businessName,status,updatedAt}] }
  runs/<runId>/
    run.json
    inputs/context.json
    evidence/data-inventory.json
    decisions/goals.json
    decisions/goal-selection.json
    chapters/sec1.json ... sec9.json
    revisions/sec1/0001.json ...  # 每次提交/修订前快照
    reviews/review.json
    reviews/goal-grounding.json
    reviews/logic-errors.json
    reviews/errors.json
    budget.json
    events.ndjson                 # run 级决策/清理事件
    child-results/<agent>.json    # 只保留最新
```

要点：

- `runId` 是目录键，业务名只出现在 `run.json` 与 `docs/*.md`。
- 同一会话切换业务会生成新 `runId`，旧目录保留，不再互相覆盖。
- `runs.index.json` 只做导航，不是事实源；事实源是各 run 目录内的文件。
- 不把最终 `docs/*.md` 移进 `.work`，交付物保持原位。

### 5.2 dw-dev：保留现有 `runs/`，补索引与摘要

```text
.dwagent/
  state.json                      # 决策日志与运行状态
  registry.json                   # 当前注册表（不按历史版本保留）
  runs/<runId>/
    refs.json                     # 本 run 的引用索引
    summaries/                    # 报告摘要、usage 汇总
runs/<runId>/                     # 保持现有路径，避免破坏人工与工具
  req_spec.yaml
  metrics.yaml
  review_report.json
  lint_report.json
  ddl_report.json
  quality_report.json
  gate_log.md
  blocked_report.md
contracts/schema_contract.<runId>.json
code/ ddl/ scheduling/ design-docs/
```

要点：

- `runs/<runId>/` 已经是 run 级隔离，不搬目录，降低迁移风险。
- `refs.json` 记录本 run 内文件之间的引用，供清理判断。
- `summaries/` 放可摘要化后的报告与 usage 汇总，原始报告按窗口保留。
- `registry.json` 只保留当前状态；不要为「历史命名」做版本库，历史命名可由 `state.events` + contract 追溯。

## 6. 旧状态目录兼容读层

迁移期必须保证正在写的文档不被卡住。

### 6.1 req-doc

统一一个解析函数：

```text
resolveWorkFile(root, runId, name):
  1. .work/runs/<runId>/<name>        # 新布局
  2. .work/<name>                     # 旧布局（只读回退）
```

- 读：先新后旧；两边都存在时以新为准，并在事件里记一次 `legacy-shadowed`。
- 写：只写新布局；旧文件不删、不改，保留一个发布周期。
- `runId` 解析顺序：`runs.index.json.activeRunId` → 旧 `.work/run.json` → 旧 `context.json.runId` → 新生成。
- `doc-sessions` 增加可选 `runId`；不传时用 active，不允许从业务名反推。

### 6.2 dw-dev

- `state.json` 的 `version: 1` 继续可读；新字段只加可选字段。
- `runs/<runId>/` 路径不变；新 `refs.json`、`summaries/` 缺失时按空处理。
- `gate_log.md`/`blocked_report.md` 旧文件继续可读；重新 render 时覆盖为新版。
- 不要为了清历史去改 `state.json` 的旧 run 结构；只追加清理事件。

## 7. 迁移步骤与成本

按可独立上线排序：

| 步骤 | 内容 | 影响面 | 成本/风险 | 可否独立上线 |
|---|---|---|---|---|
| 1 | 增加 `resolveWorkFile` 读回退；doc-sessions 支持可选 runId | req-doc 读路径 | 低 | 是 |
| 2 | 增加 `runs.index.json` 与 per-run 目录，双写一个周期 | req-doc 全部工具 | 中 | 是，但需与步骤 1 一起 |
| 3 | 为 `sec{N}.json` 增加 revision 快照 | submit/patch/finalize | 中 | 是 |
| 4 | 为 review findings、state events 增加结构化 `refs[]` | req-doc 审查、dw-dev 状态 | 中 | 两者可分别上线 |
| 5 | 增加 `data-inventory`/报告/usage 的摘要层 | 两 kit 的读模型 | 中 | 是 |
| 6 | 增加 `retention --dry-run` 与清理执行 | 两 kit 的终态流程 | 中高 | 建议在 3/4 之后 |
| 7 | 停止旧扁平写路径，做一次显式 compaction | req-doc | 高 | 最后做，需人工确认 |

建议节奏：

- 先做 1+2，解决同会话多业务覆盖，不涉及删除，风险最低。
- 再做 3+4，补齐「修订历史」和「引用可达性」两个前提。
- 最后做 5+6+7，必须有 dry-run 与回滚开关。

## 8. 还没有满足的前提

这些不补，清理方案不能安全执行：

1. **修订历史没有落盘**：`sec{N}.json` 只保存最新 revision，必须新增 `revisions/sec{N}/<revision>.json` 或在提交前快照。
2. **引用关系没有结构化字段**：`review.json.findings[].evidence` 是自由文本；`state.events[]` 没有统一 `refs[]`。需要新增 `evidenceRefs/artifactRefs`，否则「引用可达性」无法自动判断。
3. **没有摘要 schema**：`data-inventory`、`lint_report`、`quality_report`、`usage` 目前只有全量结构，没有稳定的 summary 结构。
4. **没有 run 级清理事件**：需要在 `events.ndjson` / `state.events[]` 记录 `retention.cleanup`、`retention.skip`，否则删除不可审计。
5. **dw-dev 的 `runs/` 不在 `.dwagent` 下**：清理器需要同时读 `state.json` 与工作区 `runs/`，并处理路径越界。
6. **`ChildResult` 全文没有统一落盘位置**：当前只约定摘要回传，若要保留最新摘要，需要确定 `child-results/<agent>.json` 的写入方与覆盖规则。

## 9. 不建议做的事情

- 不做全量事件溯源，不为每个中间文件保存所有版本。
- 不长期保存子代理原始回传、失败重试中间态、逐次预算流水。
- 不长期保存样例数据、预览原始行、日志原文。
- 不把最终交付物（`docs/`、`code/`、`ddl/`、`design-docs/`）搬进状态目录。
- 不对 `registry.json` 做历史版本库；它是当前注册表，不是决策日志。
- 不在 Gate 未通过时自动清理失败报告；失败证据必须保留到该 Gate 关闭。
- 不做「按业务名删除」；所有清理必须以 `runId` 和引用索引为准。
- 不把清理逻辑分散到各 kit 自己实现；保留策略共享，清单按 kit 配置。

## 10. 验收标准

1. 任意一个终态 run，能只靠保留集回答：输入是什么、目标怎么定的、谁在哪个 Gate 放行/阻塞、最终契约是什么。
2. 任意一个被删除文件，都能在 `retention` 事件里找到「为什么删、当时是否被引用」。
3. 同一会话切换业务，不覆盖旧业务的 `.work` 文件；旧目录仍可按 `runId` 读取。
4. 旧扁平 `.work` 与旧 `state.json` 在不迁移的情况下仍能跑通现有流程。
5. `retention --dry-run` 在真实历史上跑一遍，删除清单中不出现被 review/gate/decision 引用的文件。
