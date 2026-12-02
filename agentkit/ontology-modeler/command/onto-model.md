---
description: 业务本体建模（按实体类 → 属性 → 关系三阶段产出 ModelSpec 草稿）
agent: onto-modeler
subtask: false
---

# 任务

按业务本体建模规则处理下面的建模请求：

`$ARGUMENTS`

# 执行

1. 解析参数中的 `stage`、`ddlDigest`、`currentModel` 与用户补充要求；不要要求调用方提供全量表字段。
2. `onto-stage-plan` 规划本阶段 unit；逐 unit `onto-stage-context` → 产出片段 → `onto-merge-model({ ..., stage })`。
3. 本阶段结束后用 `onto-check-model` 自检，修正 error 后再返回。
4. 只返回 JSON Schema 要求的完整 ModelSpec；不写本体、不提交后端、不生成 SQL、不额外解释。
