---
description: 数仓开发全流程（G1~G7，支持 --resume/--force/--auto-ship/--run-id/--req）
agent: dw-orchestrator
subtask: false
---

# 任务

按设计文档执行数仓开发全流程。用户输入：`$ARGUMENTS`

如果这段输入不是在提开发任务（是提问、寒暄或一条无关指令），不要启动状态机：按 `dw-orchestrator` 的「对话分诊」直接回答用户；只是缺输入时问一句即可。

## 参数

- `--req <path>`：需求输入路径（新 run 必填）。首选主题域目录 `requirement-docs/{domain}`，也接受该域合成文档 `requirement-docs/{domain}/{domain}_开发需求.md` 或 `requirement-docs` 根（仅单域可自动解析）。
- 若只给主题域名（如 `销售渠道`），解析为 `requirement-docs/销售渠道`（该域一份合成文档）；找不到再回退旧 `docs/{业务}_开发需求.md`。该域交付映射由 `<procsRoot>/req-doc/handoff.json` 的 `domains[]` 定位，不再与文档同目录，也不再只有一个全局指针。
- `--run-id <id>`：run 标识（缺省用日期+序号，如 `20260101_001`）
- `--resume`：续跑最小未通过 Gate
- `--force`：人工放行 blocked/budget_paused（写 event 审计）
- `--auto-ship`：G7 通过后直接 passed，跳过人工评审

## 执行

严格按 `dw-orchestrator` 状态机，不跳 Gate：

1. **S0**：新 run `dw_state init { reqPath, deliveryPath }`；`reqPath` 指向单个主题域目录 `requirement-docs/{domain}`，`deliveryPath` 缺省时由 req-doc handoff 按域解析；存在时 G1/G3 自动消费；续跑 `dw_state resume`（blocked 无 `--force` 直接停）。
2. **G1** → `dw-requirement-analyst` → `dw_submit_spec req_spec`（自动补齐映射字段并做文档/映射/req_spec 三方对账）→ `dw_state finish G1`。无交付映射时仍可通过，但必须把 `W14_DELIVERY_MISSING` 如实告知用户。
3. **G2** → `dw-metric-spec` → `dw_naming metric` → `dw_submit_spec metrics` → `dw_contract metrics` → `finish G2`。
4. **G3** → `dw-modeler` 提案 → `dw-naming-guardian` reserve → `dw-modeler` `dw_submit_contract{backfill:true}`（成功后自动渲染设计文档与章节索引）→ `dw_contract validate{checkRegistry:true}` → `finish G3`（冻结）。
5. **G3.5 设计评审（无人值守）** → `start G3.5` → `dw-design-reviewer` 用 `dw_docs_review submit` 提交语义问题 → `dw_docs_review auto` 跑确定性检查并自动批准；失败回到上游修正/重渲染后再 auto；超限或契约自相矛盾才停下等人。`finish G3.5` 只在无 open blocker/major、全部参与章 approved、无 stale、无升级章时通过，gate_log 记录自动/人工放行方式。人工 waiver 只在明确要求时使用。
6. **G4** → `dw_state expected G4` → 4 个 codegen + `dw-ddl-generator` → 登记 artifact → `dw_header check_all` / `dw_ddl_check` / `dw_dep_check` → `finish G4`。
7. **G5** → `dw-code-reviewer` → 无 Blocker 才 pass。
8. **G6** → `dw-runtime-validator` → 全部 pass 才 pass；unverified 视为不通过。
9. **G7** → `dw-doc-writer` → `dw_docs render/check`（最终一致性）→ `finish G7 {autoShip}`。
10. `dw_state render` 输出 gate_log.md；blocked 时输出 blocked_report.md。

## 失败处理

- Gate fail：attempt+1，只把结构化错误摘要（每文件 ≤20 条）回传给对应生成 agent。
- 同一文件同一 Gate 3 次失败：置 blocked，停止自动修复，交人工。
- G5/G6 第 3 轮前检查错误指纹；不收敛直接 blocked。
- 预算 soft：非核心 agent 用 small_model、该 Gate 重试上限 1；耗尽：budget_paused，等人工追加或 `--force`。
- 契约冻结后任何修改必须 `dw_state reopen`（人工审批），不得绕过 guard。

## 硬性要求

- 不写代码/文档/契约；只经 `dw_state` 改状态。
- 不伪造判定；工具说 unverified 就如实上报。
- 结尾给出：runId、当前状态（passed/pending_review/blocked/budget_paused）、交付目录、缺失项与错误码、下一步。
