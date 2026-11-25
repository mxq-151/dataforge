---
description: 只审查已有需求文档与本体快照的一致性（不重新渲染、不改文件）
agent: doc-orchestrator
subtask: false
---

# 任务

对已渲染的主题域做审查，不重新生成文档。

## 输入

```text
$ARGUMENTS
```

支持 `--run <runId>` / `--domain <domainCode>` / `--project <projectKey>`。没有 runId 时先 `req-dataset` 建一个只读 run（不渲染）再审查。

## 执行

1. `req-validate({ runId, domainCode?, checkGraph: true })`。
2. 需要逐域细看时派发 `doc-reviewer` 与 `metrics-reviewer`，只传 `runId`、`domainCode` 与摘要。
3. 汇总：阻断项、提示项、未验证范围、报告路径（`review-report.md`）。

## 纪律

- 不调用 `req-render`，不修改 `requirement-docs/`。
- 不能把「未验证」说成「已通过」；`dataset.status !== "ok"` 时必须在结论里重复提示。
