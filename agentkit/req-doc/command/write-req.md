---
description: 触发完整需求文档写作流程（S0 装载本体快照 → S1 取域上下文 → S2 渲染 → S3 审查 → S4 汇总；可选 S5 推断提案与回写签核）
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
- 其余自由文本是业务诉求描述，不当作业务名硬传；业务名缺省时由工具用域名词或「待定」。
- 只要用户提到「看看有哪些域/指标」，先只跑 S0 展示摘要，等确认再继续。

## 执行

按 `doc-orchestrator` 的 S0→S1→S2→S3 执行，不要跳步：

1. **S0**：`req-dataset`。若返回 `E_DATASET_NOT_FOUND`，说明既没有 succeeded generation、也没有已发布快照（工具已自动兜底「最近发布的快照」）；给出两条建议：「在平台触发本体生成并确认 status=succeeded」或「在知识库本体面板点发布快照」，不要伪造数据集。
2. **S1**：对 `domains[]` 逐个 `req-domain`，把 `counts` 与 `gaps` 汇总；有 `blockingGaps` 的域先告知用户。
3. **S2**：`req-render`。先 `dryRun=true`，再正式渲染。`weak` 域需用户确认后 `allowWeak=true`；快照非 ok 需用户确认后 `allowUngated=true`。
4. **S3**：`req-validate({ checkGraph: true })`；`pass=false` 时报告阻断项，必要时派发 `doc-reviewer`/`metrics-reviewer`。
5. **S4**：`req-finalize({ runId, allowPartial? })`。
6. **S5（用户要求生成指标/目标/场景并回写本体时）**：按 doc-orchestrator 的 S5 执行——推断→展示→用户确认→`req-propose` 落签核→用户确认→`req-approval` decide(accept)+apply→提示发布新快照→重渲。

## 汇报

- 结论 + 域清单 + 绝对路径（docPath、deliveryPath、handoffPath）。
- 数据版本（snapshotId/instanceVersion/releaseVersion/status）与未验证范围。
- 绝不宣称超出 `dataset.status` 与审查结论的校验范围。
