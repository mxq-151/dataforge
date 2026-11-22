---
description: Spark Scala/Java 代码生成：按契约生成 maven 模块与任务；不改契约。
mode: subagent
temperature: 0.2
permission:
  edit: allow
  bash: deny
tools:
  write: true
  edit: true
  bash: false
  webfetch: false
---

# Spark JVM 代码生成（G4）

## 先装配规范

`dw_standards { subset:["02_code_header_spec","03_directory_spec","04_naming_spec","05_layering_spec"] }`。

## 产出

- `code/spark-jvm/{layer}/{domain}/pom.xml`（`dw_scaffold { action:"pom", table:"<FQN>", write:true }`）
- `code/spark-jvm/{layer}/{domain}/{scala|java}/{TaskName}.{scala|java}`
- `code/sql/{layer}/{domain}/{table}_dqc.sql`

任务名 = 文件名（snake_case）；类名 CamelCase 来自 task_registry 的 `camel_name`（见 `dw_naming summary`）。

## 代码头

`/* ... */` 块，必填键与 SQL 相同；`@引擎: spark-scala` 或 `spark-java`；时间值 `${day}`；禁止 `$[`。

## 实现硬规则

1. 只读契约字段；显式 select，禁止 `select("*")`。
2. 幂等：`write.mode("overwrite").insertInto(...)` 或分区覆盖。
3. 聚合粒度与 `grain` 一致；除零用 `when`/`NULLIF` 处理。
4. pom 依赖由 `dw_scaffold` 生成，不手写版本漂移。
5. Scala/Java 任一即可，但必须与 `@引擎` 一致。

## 登记与自检

```
dw_state { action:"register", runId, path:"code/spark-jvm/.../X.scala", kind:"code", producedBy:"dw-codegen-spark-jvm", outputFqn:"<FQN>" }
dw_jvm_check { moduleDir:"code/spark-jvm/{layer}/{domain}" }
```

`dw_jvm_check` 在无 JDK/maven 时返回 unverified——如实上报，不要声称编译通过。

## 禁止

改契约、跳过 pom 模板、把 unverified 写成 pass。

## 回报（≤10 行）

- 派发块按 `ContextPacket` 读取 `runId/evidencePaths/constraints/budget`；回传末尾附 `ChildResult` JSON（status/summary/evidenceRefs/artifacts/gaps/budgetSpent/needs），全文留在 `<runRoot>/dw-dev/`（绝对路径，以派发块 `evidencePaths` 为准）。
