---
description: 独立触发 C 类逻辑审查，产出审查报告
agent: doc-orchestrator
subtask: false
---

# 任务

对已存在（或已提交结构化中间态）的业务需求做 C 类逻辑审查，报告写入 run 的 `reviews/review-report.md`（不进入 `requirement-docs/`）。

业务名称：`$ARGUMENTS`

如果 `$ARGUMENTS` 不是业务名称（是提问、寒暄或一条指令），不要启动审查：按 `doc-orchestrator` 的「对话分诊」直接回答用户；只是缺业务名称时问一句即可。

这条命令**只审查、不改需求文档**：不调用 `submit-chapter` / `submit-metrics-batch` / `finalize-doc`。

# 执行流程

1. `extract-context({ businessName })`：确认目标文档与场景上下文。
2. 先用 `doc-sessions` 看已提交章节是否齐全；不齐全时读取 `requirement-docs/{domain}/` 下的合成文档（旧版兼容按章目录与 `docs/{业务名称}_开发需求.md`），让 `logic-reviewer` 直接基于文档文本审查，并在报告开头注明「基于文档快照审查，未经过流水线校验」。
3. 章节齐全时，派发 `logic-reviewer`，要求它按 C1 自洽 / C2 可度量 / C3 可落数 / C4 分摊合理 / C5 目标依据五类清单逐项过，结论必须带原文证据。C5 用 `review-context` 返回的 `goalSelection` 与 `dataInventorySummary` 判断，不要重查目录；目录不可用时不要因缺依据报 major/blocker。
4. `logic-reviewer` 调 `submit-review-findings({ findings, finalize: true })` 落当前 run 的 `reviews/review.json`（路径以返回为准）并生成审查报告。
5. 如本次审查发现先前已存在但已修复的问题，沿用原 `id` 并置 `status=fixed`，不要新建重复条目。

# 输出

只回报：

- 审查报告路径
- `blocker / major / minor` 计数
- blocker 的一行摘要（id + 指标 + 问题），最多 5 条
- 若 `blocker > 0`，给出「需修正后才可定稿」的明确结论（对应 `E16_REVIEW_BLOCKED`）

不要粘贴审查报告全文。
