---
description: 只审查已有需求文档与本体模型清单的一致性（不重新渲染、不改文件）
agent: doc-orchestrator
subtask: false
---

# 任务

对已渲染的需求文档做审查，不重新生成文档。

## 输入

```text
$ARGUMENTS
```

支持 `--run <runId>`。没有 runId 时先 `onto-retrieve` 建一个只读 run（不渲染）再审查。

## 执行

1. `req-validate({ runId, checkGraph: true, checkReasoning: true })`。推理校验为建议性（按 run 固定发布版执行，不阻断）；后端未配置推理引擎时会把 `E_REASONING_UNAVAILABLE` 作为 warning 返回，如实转述即可。
2. 需要细看时派发 `doc-reviewer`（指标契约检查已并入其清单），只传 `runId` 与摘要。
3. 汇总：阻断项、提示项、截断/未完整范围、报告路径（`review-report.md`）。

## 纪律

- 不调用 `req-render`，不修改 `requirement-docs/`。
- 不能把「未完整/截断」说成「已全量校验」；装载 issues 有 warning 时必须在结论里重复提示。
