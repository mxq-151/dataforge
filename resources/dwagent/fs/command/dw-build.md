---
description: 数仓开发全流程（G1~G7，支持 --resume/--force/--auto-ship/--run-id/--req）
agent: dw-orchestrator
subtask: false
---

# 任务

按设计文档执行数仓开发全流程。用户输入：`$ARGUMENTS`

如果这段输入不是在提开发任务（是提问、寒暄或一条无关指令），不要启动状态机：按 `dw-orchestrator` 的「对话分诊」直接回答用户；只是缺输入时问一句即可。

## 参数

- `--req <path>`：需求文档路径（新 run 必填）
- 若只给业务名（如 `订单域`），自动解析为 `docs/订单域_开发需求.md`，并尝试同名 `docs/订单域_交付映射.json`
- `--run-id <id>`：run 标识（缺省用日期+序号，如 `20260101_001`）
- `--resume`：续跑最小未通过 Gate
- `--force`：人工放行 blocked/budget_paused（写 event 审计）
- `--auto-ship`：G7 通过后直接 passed，跳过人工评审

## 执行

严格按 `dw-orchestrator` 状态机，不跳 Gate：

1. **S0**：新 run `dw_state init { reqPath, deliveryPath }`；`deliveryPath` 缺省由 `reqPath` 推导，存在时 G1/G3 自动消费；续跑 `dw_state resume`（blocked 无 `--force` 直接停）。
2. **G1** → `dw-requirement-analyst` → `dw_submit_spec req_spec`（自动补齐映射字段并做文档/映射/req_spec 三方对账）→ `dw_state finish G1`。无交付映射时仍可通过，但必须把 `W14_DELIVERY_MISSING` 如实告知用户。
3. **G2** → `dw-metric-spec` → `dw_naming metric` → `dw_submit_spec metrics` → `dw_contract metrics` → `finish G2`。
4. **G3** → `dw-modeler` 提案 → `dw-naming-guardian` reserve → `dw-modeler` `dw_submit_contract{backfill:true}` → `dw_contract validate{checkRegistry:true}` → `finish G3`（冻结）。
5. **G4** → `dw_state expected G4` → 4 个 codegen + `dw-ddl-generator` → 登记 artifact → `dw_header check_all` / `dw_ddl_check` / `dw_dep_check` → `finish G4`。
6. **G5** → `dw-code-reviewer` → 无 Blocker 才 pass。
7. **G6** → `dw-runtime-validator` → 全部 pass 才 pass；unverified 视为不通过。
8. **G7** → `dw-doc-writer` → `dw_docs render/check` → `finish G7 {autoShip}`。
9. `dw_state render` 输出 gate_log.md；blocked 时输出 blocked_report.md。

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
