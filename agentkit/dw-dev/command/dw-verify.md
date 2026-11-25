---
description: 只做数仓交付校验（G3 dw-check），不生成或重建任何产物
agent: dw-orchestrator
subtask: false
---

# 任务

对已有 run 执行 G3 门禁复核，只做校验，不生成任何产物：不调用 `dw-dataset` / `dw-contract` / `dw-ddl` / `dw-spec`，不写 `contracts/`、`ddl/`、`code/`、`design-docs/`。

## 用户输入

用户输入：`$ARGUMENTS`

- 给了 `runId`：直接用它。
- 给了 `--req requirement-docs/{domain}`：从 `dw-dev/state.json` 的 `activeRunId` 定位该域的最近 run（读状态文件即可，不新建 run）；找不到时请用户先执行 `dw-build`。

## 执行

1. `dw-check({ runId, checkGraph: true })`。
2. 把 `pass`、`checks`、`blockers`、`warnings` 原样汇报，并给出 `reviewPath` / `reportPath`。
3. `pass=true` 说明契约已冻结；`pass=false` 只列阻塞原因与修复方向，不要自动修复。

## 汇报

- 结论（通过/阻断）与数据版本。
- 阻断项逐条列出；提示项分类列出。
- 明确说明本次未重建任何产物。
