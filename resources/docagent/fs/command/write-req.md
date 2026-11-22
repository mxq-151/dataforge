---
description: 触发完整需求文档写作流程（S0→S1→S2→S3）
agent: doc-orchestrator
subtask: false
---

# 任务

为用户提交的业务编写一份开发需求文档，严格遵循《需求文档内容规范》，输出到 `docs/{业务名称}_开发需求.md`。

业务名称：`$ARGUMENTS`

如果 `$ARGUMENTS` 为空，先向用户确认业务名称，不要自己猜。

如果 `$ARGUMENTS` 不是业务名称（是提问、寒暄或一条指令），不要启动流程：按 `doc-orchestrator` 的「对话分诊」直接回答用户；只是缺业务名称时问一句即可。

# 执行流程

按 `doc-orchestrator` 的 S0→S1→S2→S3 执行，不要跳步：

1. **S0**：`extract-context({ businessName })`。
2. **可选取证**：用户提到已有指标/源系统时，用 `lookup-catalog` 查一次（整轮 ≤3 次）；查不到就登记第 9 章，不要中断写作、不要编造。
3. **S1**：派发 `chapter-writer` 依次完成第 1、2、4、5、6、7、8、9 章；派发 `metrics-writer` 完成第 3 章（每批 ≤ 5 条）。
4. **S2**：`validate-json` → `check-logic-graph` → `logic-reviewer`；有 error/blocker 回退到对应章节。
5. **S3**：`finalize-doc`（先 `dryRun=true` 预检，再正式写盘）。

# 必须遵守的规范要点

- 文档共 **9 章**，第 7 章是「质量检查要求」，没有「敏感数据说明」章节。
- 只有第 3 章标题强制带编号，写作 `## 3. 数据指标`；其余章节渲染时也带编号，但解析按标题文字匹配。
- 第 3 章表格必须且仅有 7 列：指标名称、主题域、业务定义、计算口径、过滤条件、下钻维度、应用场景。
- 第 1 章必须给出 `requirementId`（REQ-001 形式）与 `dataOwner`（数据负责人/归属团队）。
- 第 5 章 `frequency` 只能取 `realtime/hourly/daily/weekly/monthly`；第 7 章 `ruleType` 只能取平台统一 7 类词表。
- 每条指标与每个交付对象都要带内部 `delivery`（英文短名/域码/分层，以及公式/单位/精度/空值处理/去重规则/时间字段/SLA/负责人），但不写进正文；最终由 `finalize-doc` 生成 `docs/{业务}_交付映射.json`。
- 目标文档已存在时增量合并：不得覆盖已有内容；`E16_MERGE_CONFLICT` 必须问用户，不得自行决定。

# 输出

结束时只回报：

- 文档路径、交付映射路径与文件大小
- 指标条数
- 未解决的 major/minor 审查结论数
- 待用户确认的问题数（第 9 章）
- **落位建议**：按 `产物 → 分层 → 目录 → 包名/文件名` 逐条给出，目录只能取 `code/{sql|pyspark|spark-jvm|flink-jvm}/{ods,dwd,dws,dim,ads}/{domain}/`、`ddl/{hive|doris|starrocks|clickhouse|flink}/{分层|realtime|batch}/`、`scheduling/`；后缀只能取 `df/di/hf/hi/snap/zip` 或 `1d/1h/7d/1w/1m/nd/td`
- 若未完成：卡在哪一步、最后一批错误码原文

需求文档正文仍保持业务语言（R15）；分层、目录、包名只写在「落位建议」里，不写进 `docs/` 正文。
