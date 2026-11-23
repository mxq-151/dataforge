---
description: 触发完整需求文档写作流程（S0→S1→S2→S3）
agent: doc-orchestrator
subtask: false
---

# 任务

为用户提交的业务编写开发需求文档，严格遵循《需求文档内容规范》，最终按数据划分的主题域输出到 `requirement-docs/{domain}/{domain}_开发需求.md`（每个域一份完整文档，9 章内嵌其中）。

## 用户输入

业务名称与需求描述：

```text
$ARGUMENTS
```

- 首行（或「业务名称：」前缀）是业务名称，其余是需求描述；需求描述可以为空。业务名只作元数据与章节标注，不参与目录命名。
- **业务名称可以为空**：缺名时不要再问，直接调用 `extract-context`，由工具用 probe 的库名/主题生成占位名；没有线索则用「待定」开跑，把不确定性写入第 9 章。
- 如果用户只是想先看数据（只给库名、主题词或「看看这几张表」），不要建业务 run：先调用 `probe-catalog({ keywords, databaseName?, topic? })` 展示候选（返回值含 `domains`，可直接看到数据划分出的主题域）；用户说「写文档」时直接进入 S0（业务名可省略），并在 S0.5 传 `probeId` 复用证据。

# 执行流程

按 `doc-orchestrator` 的 S0→S1→S2→S3 执行，不要跳步：

1. **S0**：从上方用户输入中解析 `businessName` 与 `requestText`，调用 `extract-context({ businessName?, requestText })`。`businessName` 可省略：工具会先用 probe 的库名/主题生成占位名；没有线索时用「待定」，不会因为缺业务名中断。业务名只作元数据与章节标注，**不参与目录**；之后改名只重写 `> 业务名称：` 行，不会产生第二套目录。
2. **S0.5**：调用 `data-inventory({ businessName, requestText, keywords, probeId? })`，默认 `includeQuality=true`、`includePreview=false`，不传 `env`。检索 ≤5 次、表 ≤25、HTTP ≤32；结果由工具写入当前 run 的 `evidence/data-inventory.json`，路径以返回为准。返回的 `domains` 就是本次的主题域划分（名称/域码/表数/归属依据），**以它为准**，不要自己另编主题域；少于下限（默认 3 张）的小域已并入「其他数据」，其表带 `sourceDomain` 可追溯，`weak=true` 表示合并后仍低于下限。`auth`/`unavailable`/业务错误只降级不中断写作，未核实项登记第 9 章。之前做过 probe 时传 `probeId` 复用证据。
3. **S0.6**：按 `doc-orchestrator` 的「候选业务目标」处理：用户已给明确目标就直接 `goal-candidates({ action:"select", customGoal })`（source=user）；否则基于 S0.5 返回的表/指标/质量摘要生成 2~5 个候选并 `submit`，让用户选择/改写/「你定」，再 `select`。选定结果由工具写入当前 run 的 `decisions/goal-selection.json`，S1 用返回内容。
4. **补充取证**：S0.5 之后仍有精确问题（用户提到已有指标/源系统）时，用 `lookup-catalog` 补查（整轮 ≤3 次）；查不到就登记第 9 章，不要中断写作、不要编造。
5. **S1**：按批次派发，共 4 次：`chapter-writer` 写第 1、2 章 → `metrics-writer` 写第 3 章（每批 ≤ 5 条）→ `chapter-writer` 写第 4、5、6 章 → `chapter-writer` 写第 7、8、9 章。
6. **S2**：先调 `s2-gate`（R13+R14+R20 合并裁决），再派 `logic-reviewer`（首轮用 `review-context`，复审用 `doc-sessions` 的 `taskId` 续跑同一会话）；返工优先 `patch-chapter`，其余按章聚合并用 `task_id` 续跑原 writer，**一轮只派一次**。
7. **S3**：`finalize-doc`（先 `dryRun=true` 预检，通过后立即正式写盘）。一次 finalize 会按 `data-inventory` 划分的主题域各写一份合成文档到 `requirement-docs/{domain}/{domain}_开发需求.md`，并把每个域的交付映射写到 run 的 `outputs/domains/{domain}/delivery-map.json`；多域时不要要求用户先挑域。

预算纪律：S0 会初始化当前 run 的 `budget/budget.json`（calls=60、tokens=200000），`data-inventory` 等工具自动记 calls；需要手动估算 token 时用 `req-budget({ action:"spend", tokens })`。预算是**建议性**的：`budget.over=true` 时收敛查询与派发，但不得因此中断写作或把文档判死；不要为省预算跳过必跑的 S0.5。

# 必须遵守的规范要点

- 文档共 **9 章**，章节标题以 `doc-orchestrator` 的「章节契约」为准：第 6 章是「数据输出方式」、第 7 章是「质量检查要求」、第 8 章是「优先级与验收标准」，没有「敏感数据说明」章节。
- 只有第 3 章标题强制带编号，写作 `## 3. 数据指标`；其余章节渲染时也带编号，但解析按标题文字匹配。
- 第 3 章表格必须且仅有 7 列：指标名称、主题域、业务定义、计算口径、过滤条件、下钻维度、应用场景。
- 第 1 章必须给出 `requirementId`（REQ-001 形式）与 `dataOwner`（数据负责人/归属团队）。
- 第 5 章 `frequency` 只能取 `realtime/hourly/daily/weekly/monthly`；第 7 章 `ruleType` 只能取平台统一 7 类词表。
- 每条指标与每个交付对象都要带内部 `delivery`（英文短名/域码/分层，以及公式/单位/精度/空值处理/去重规则/时间字段/SLA/负责人），但不写进正文；最终由 `finalize-doc` 按主题域生成交付映射（`outputs/domains/{domain}/delivery-map.json`，不进入 `requirement-docs/`）。
- 主题域由数据决定：线索来自 `data-inventory` 返回的 `domains`（topic/domainCode/表注释聚类）。不要按业务名拆目录，也不要把所有域合成一个目录。指标/交付对象尽量写清 `domain`/`delivery.domainCode`，让 finalize 能把它们分到对应域；实在无法归属的会作为跨域共享内容。
- 目标文档已存在时增量合并：不得覆盖已有内容；`E16_MERGE_CONFLICT` 必须问用户，不得自行决定。

# 输出

结束时只回报：

- 主题域数量，以及每个域的目录、表数与各域交付映射路径、文件大小
- 指标条数（按域汇总）
- 未解决的 major/minor 审查结论数
- 待用户确认的问题数（第 9 章）
- 若未完成：卡在哪一步、最后一批错误码原文

需求文档正文保持业务语言（R15），不写分层、目录、包名；落位由 dw-dev 套件按交付映射产出，本命令不输出落位路径。
