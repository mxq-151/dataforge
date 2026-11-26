---
description: 触发完整需求文档写作流程（req-model 建装 → doc-writer 写作 → doc-reviewer 审查 → 修复循环最多两轮 → req-finalize；需求文档由用户手动推送到后端）
agent: doc-orchestrator
subtask: false
---

# 任务

基于 dataforge 本体模型清单（`/model/current` 钉定 modelVersion，`/tables` `/assets` `/business-*` 新读面），结合用户需求编写一份 9 章开发需求文档，输出到 `requirement-docs/{dirName}/{dirName}_开发需求.md`，并在 procs 目录产出 `handoff.json` v2 与 `delivery-map.json`。

**边界**：agent 对本体只读，且**不推送需求文档到后端**——定稿后由用户手动推送（平台需求页或 `POST /ontology/v1/requirements`）；用户给回需求 id 后 agent 可用 `req-requirement` 只读查询状态与产物。提案生成、签核（decision）、生效（apply-batch）全部由用户完成。

## 用户输入

业务名称与需求描述：

```text
$ARGUMENTS
```

解析规则：

- 形如 `--model-version <modelVersion>` / `--keyword <kw>` / `--cluster <c>` / `--database <db>` / `--biz <businessName>` 的参数按同名传入 `req-model`。
- 用户未显式给 `--keyword` 时，你**必须**从需求原文提取英文表名词根作为 keyword 传给 `req-model`（1—3 个词、空格分隔，如「客户行为分析和客户画像」→ `customer household income`、「销售分析」→ `sales order`）。匹配规则是表名子串、大小写不敏感、多词 OR——**中文词命中不了表名**；生产环境全库上千张表，无关键词全量装载会拖垮装载且让文档失焦。
- 提取不出有把握的词根时，先跑不带 keyword 的 `req-model`：返回 `E_SCOPE_WIDE`（全库表数超阈值）就**停下向用户确认范围**（展示 databases 与业务域清单、给出你建议的关键词），确认后再带 `--keyword` 重装；不要硬着头皮全量写作。
- 其余自由文本是业务诉求描述：**原样作为用户需求原文传给 doc-writer**，不当作业务名硬传。
- 只要用户提到「看看有哪些库表/指标/业务过程」，先只跑 `req-model` 展示摘要（或 `req-context`），等确认再继续。

## 执行

按 `doc-orchestrator` 的写审循环执行，不要跳步：

1. `req-model` 建 run（装载清单、钉 modelVersion）。
2. 派发 `doc-writer`（`mode: draft`，带用户需求原文与可选授权；子代理内部完成 req-context 取上下文 → req-render 骨架 → 分批补全）。
3. 初稿完成后派发 `doc-reviewer`（`round: 1`）；`fail` 时把 issues 按章聚合，以 `mode: repair` 重新派发 `doc-writer`，再审查（`round: 2`）。
4. **最多审查 2 轮**：第 2 轮后仍有 error 级问题就停止，如实汇报遗留问题与文档路径，不 finalize。
5. 审查通过后 `req-finalize({ runId })`。
6. 推送交接（agent 不推送；**默认不执行也不主动提**）：仅当审查通过并 finalize 成功、且用户问及后续步骤时，才说明在平台需求页手动创建需求（或 `POST /ontology/v1/requirements`，body `{ title, document }`）并触发 `POST /requirements/{id}/generate`；用户给回需求 id 后用 `req-requirement({ requirementId })` 轮询 status 与 artifacts。未定稿或用户未问起时，一律不输出推送相关内容。

## 汇报

- 结论 + 审查轮次 + 绝对路径（docPath、deliveryPath、handoffPath）。
- 模型版本（modelVersion / manifestHash / 装载范围与截断）与遗留 warning。
- **不输出推送交接/推送提示**：汇报中不出现「推送」「创建需求」「给回需求 id」等内容；用户主动问起时再说明（见执行第 6 步）。
- 绝不宣称超出装载 issues 与审查结论的校验范围。
