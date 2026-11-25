---
description: 触发完整需求文档写作流程（派发 doc-writer 写作 → doc-reviewer 审查 → 修复循环最多两轮 → req-finalize；可选 S5 提案回写签核）
agent: doc-orchestrator
subtask: false
---

# 任务

基于 dataforge 本体发布快照，为指定项目/主题域编写开发需求文档，输出到 `requirement-docs/{domain}/{domain}_开发需求.md`，并在 procs 目录产出 `handoff.json` v2 与各域 `delivery-map.json`。

**只读边界**：本体图的唯一写面是 S5 提案签核通道（req-propose / req-approval），且 `decision` 必须来自用户确认；除此之外不写本体、不建快照、不发布。

## 用户输入

业务名称与需求描述：

```text
$ARGUMENTS
```

解析规则：

- 形如 `--project <projectKey>` / `--snapshot <snapshotId>` / `--generation <generationId>` / `--domain <domainCode>` / `--biz <businessName>` 的参数按同名传入工具。
- 其余自由文本是业务诉求描述：**原样作为用户需求原文传给 doc-writer**，不当作业务名硬传；业务名缺省时由工具用域名词或「待定」。
- 只要用户提到「看看有哪些域/指标」，先只跑 `req-dataset` 展示摘要，等确认再继续。

## 执行

按 `doc-orchestrator` 的写审循环执行，不要跳步：

1. 对每个要写的域派发 `doc-writer`（`mode: draft`，带用户需求原文与可选授权；子代理内部完成 req-dataset → req-domain → req-render 骨架 → 分批补全）。
2. 初稿完成后派发 `doc-reviewer`（`round: 1`）；`fail` 时把 issues 按章聚合，以 `mode: repair` 重新派发 `doc-writer`，再审查（`round: 2`）。
3. **最多审查 2 轮**：第 2 轮后仍有 error 级问题就停止，如实汇报遗留问题与文档路径，不 finalize。
4. 审查通过后 `req-finalize({ runId, allowPartial? })`。
5. S5（用户要求生成指标/目标/场景并回写本体时）：推断→展示→用户确认→`req-propose` 落签核→`req-approval` decide(accept)+apply→提示发布新快照→带新 snapshotId 重新走写审循环。

## 汇报

- 结论 + 域清单 + 审查轮次 + 绝对路径（docPath、deliveryPath、handoffPath）。
- 数据版本（snapshotId/instanceVersion/releaseVersion/status）与未验证范围、遗留 warning。
- 绝不宣称超出 `dataset.status` 与审查结论的校验范围。
