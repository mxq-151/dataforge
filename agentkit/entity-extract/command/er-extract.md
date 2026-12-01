---
description: 表级实体关系抽取（前端「Agent 抽取」入口）
agent: er-extractor
subtask: false
---

# 任务

对下面这张表执行实体关系抽取：

`$ARGUMENTS`

# 执行

1. 解析参数中的库表、字段、主键与外键；除这些上下文外不引入其他信息。
2. 按 `er-extractor` 的规则产出业务实体与业务关系草稿。
3. 只返回 JSON Schema 要求的结构化结果，不写本体、不提交后端、不额外解释。
