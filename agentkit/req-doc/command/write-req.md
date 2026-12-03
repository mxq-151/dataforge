---
description: 触发完整需求文档写作流程（onto-retrieve 建装 → doc-writer 写作 → doc-reviewer 审查 → 修复循环最多两轮 → req-finalize；需求文档由用户手动推送到后端）
agent: doc-orchestrator
subtask: false
---

# 任务

基于 dataforge 本体已发布清单（建 run 时固定一次发布版，后续所有读请求沿用同一版本；`/assets` 与业务域/实体/关系/术语同口径读取），先把需求事实写成 `requirement-spec.json`（M/C/Q/F/D/A/S 稳定 ID），再由 spec 渲染一份 9 章开发需求文档，输出到 `requirement-docs/{dirName}/{dirName}_开发需求.md`，并在 procs 目录产出 `handoff.json` v3（specHash/docHash/contentHash、coverage、readiness、proposals[]）与 `delivery-map.json`。发布版号只在 run 内部使用，不向模型/用户暴露。

**边界**：agent 对本体只读，且**不推送需求文档到后端**——定稿后由用户手动推送（平台需求页或 `POST /ontology/v2/requirements`）；推送后的生成进度与产物在平台需求页查看。提案生成、签核与生效全部由用户在平台完成。

## 用户输入

业务名称与需求描述：

```text
$ARGUMENTS
```

解析规则：

- 形如 `--keyword <kw>` / `--cluster <c>` / `--database <db>` / `--biz <businessName>` 的参数按同名传入 `onto-retrieve`；`--keyword` 只在用户显式给出时传。**不要传版本号**（`--model-version` / `--publish-version` 一律忽略）：建 run 时自动固定发布版，之后不再切换。
- 用户点名的业务对象/指标名（如「复购率」「支付订单」）收进 `keywords`（业务实体/关系名也算）（最多 8 个）传给 `onto-retrieve`；没点名就不要自己翻译英文表名——`onto-retrieve` 会用需求原文做本体统一检索（术语归一 + 文本召回 + 一跳关系），比手猜词根更准。
- 需求原文原样作为 `requirement` 传给 `onto-retrieve`（逐字，不压缩改写）。检索返回 `status=NOT_FOUND` 且 blockers 拦截时，把 `retrieval.next` 给用户看，请其补充业务词或确认「尚未建模」；不要改用旧 keyword 硬凑范围。
- 其余自由文本是业务诉求描述：**原样作为用户需求原文传给 doc-writer**，不当作业务名硬传。
- 用户问「有哪些数据 / 有哪些数据指标 / 有哪些清洗规则 / 能分析什么」这类**盘点**问题（D1）：跑 `onto-overview`（单类型问句带 `entityType` 聚焦）把概况**在对话里完整转述**给用户——不走 `onto-retrieve`、不建 run、不进写作流程；页面入口只作末尾补充提示（用户可能没有页面权限，对话是唯一通道）。用户明确要找特定业务的资源（「帮我找用于客户行为分析的表」，D2）才走 `onto-retrieve` 摘要，等确认再继续。

## 执行

按 `doc-orchestrator` 的写审循环执行，不要跳步：

1. `onto-retrieve` 按需求检索资源并建 run（自动固定发布版 + 钉资产 id；检索不可用时回退全量清单）。
2. 派发 `doc-writer`（`mode: draft`，带用户需求原文与可选授权；子代理内部完成 onto-context 取上下文 → req-align + req-spec-write 写规格 → req-render 由 spec 渲染骨架 → 分批补全）。
3. 初稿完成后派发 `doc-reviewer`（`round: 1`）；`fail` 时把 issues 按章聚合，以 `mode: repair` 重新派发 `doc-writer`，再审查（`round: 2`）。
4. **最多审查 2 轮**：第 2 轮后仍有 error 级问题就停止，如实汇报遗留问题与文档路径，不 finalize。
5. 审查通过后 `req-finalize({ runId })`。
6. 推送交接（agent 不推送；**默认不执行也不主动提**）：仅当审查通过并 finalize 成功、且用户问及后续步骤时，才说明在平台需求页手动创建需求（或 `POST /ontology/v2/requirements`，body `{ title, document }`）并触发 `POST /requirements/{id}/generate`；后续生成进度与产物由用户在平台需求页查看，agent 不代为轮询。未定稿或用户未问起时，一律不输出推送相关内容。

## 汇报

- 结论 + 审查轮次 + 文档路径（docPath）与 SQLite 产物 id（deliveryArtifactId、handoffArtifactId）。
- 清单指纹（contentHash）与装载范围/截断、遗留 warning。**不输出发布版号**。
- **不输出推送交接/推送提示**：汇报中不出现「推送」「创建需求」「给回需求 id」等内容；用户主动问起时再说明（见执行第 6 步）。
- 绝不宣称超出装载 issues 与审查结论的校验范围。
