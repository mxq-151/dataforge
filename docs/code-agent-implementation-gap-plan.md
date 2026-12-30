# code-agent 实施差异校验与处理方案

对照文档：
- 规范：[code-agent-coding-spec.md](specs/code-agent-coding-spec.md)
- 修改方案：[code-agent-template-prompt-change-plan.md](code-agent-template-prompt-change-plan.md)

校验结论：清单 10 项的主链路大部分已实现，但存在 **2 个 P0 阻断问题**（theia-ext 类型检查失败、质检 SQL 被调度闸门拒绝），以及 `deployEnv` 未接线、`@引擎` 调度侧未消费、若干门禁范围与文档表述不一致。按本方案逐项收口后，再复跑类型检查与测试。

---

## 1. 逐项对照结论

| 清单项 | 方案要求 | 实际实现 | 差异 / 风险 | 处理建议 |
|---|---|---|---|---|
| 1 JVM 模板落位 | 按目标表落 `com/dataforge/{layer}/{domain}/job/{TablePascal}Job`，含 package/main，类名=文件名 | 已实现（`templates.ts:88-112,351-439`；单测覆盖） | `resolveFile` 用解析层，package 用 `input.layer`，两者不一致时路径/包名会漂移；带库前缀目标表的 ETL 文件名未去库前缀 | P1：统一以 `targetLayer` + 去库表名生成路径/包名，并补带库前缀用例 |
| 2 代码头与提示词 | 顶部块代码头 5 字段、无 `@数仓`；提示词接入；提交门禁校验 | 已实现（`templates.ts:132-144,351-389`、`df-code-mode/index.ts`、`scheduling-header.ts`、`verification.ts`） | 门禁只校验 `style=block`，无块头/旧行头直接放行；未校验“声明未使用 `${变量}`”；`@依赖` 空白、SQL `@数据源` 必填未在门禁拦截；prompt 缺最小示例；空引擎会渲染 `@引擎: 无` | P1：补未使用变量/空值/空白检查；scaffold 用 `pack.engine` 兜底，缺失报错；P2：补示例与字段值清理 |
| 3 静态 lint | 跳过块注释，保留行号，报未闭合块/括号 | 已实现（`sandbox.ts:104-181`） | DDL 检测用原始行正则，单行 `/* CREATE TABLE ... */` 或块注释内非 `*` 行可能误报；`SET ...; CREATE TABLE ...` 漏报 | P2：DDL 检测纳入块注释状态；补误报/漏报/未闭合括号测试 |
| 4 去除 DDL 交付 | 删除 DDL 提示词/落位；DDL 工具仅 docs | 提示词/模板已去 DDL（`df-code-mode/index.ts:26,41,46,70,75`）；`staticLint` 禁 DDL 语句 | `df-protocol-compiler/index.ts:201-203` 中 `compile_renderDdl`/`compile_listBusinessDomains` 仍对 code 开放；`workspace-paths/workspace/store/task-package` 仍保留 `ddl` 通道 | P1：`compile_renderDdl` 降级为 docs-only；`compile_listBusinessDomains` 若仅为命名规则可保留只读或同样收口；更新 `code-workflow.test.ts:497-514`；P2：明确 `ddl/` 仅供 docs 侧使用 |
| 5 `sql/` 目录口径 | `CODE_AREAS` 加 `sql` 兼容 `sqls`，命名中段支持 | `projectLayout.ts:19,48-51,65-75,125-138`、`name-rules.ts:14,78-96` 已支持 | **P0**：`sql/{engine}/quality/{table}.sql` 无目录分层段，`detectLayer` 返回 `noLayer`，质检 SQL 无法作为独立任务提交 | **P0**：`detectLayer`/`classifyCodePath` 为 `sql/{engine}/quality/*` 增加专用放行（从目标表名 `<layer>_...` 推导层，或仅放行不参与 JVM 包层校验）；确定中段命名并补闸门测试 |
| 6 `@程序参数`/`@引擎` 链路 | 扩展会话上下文；写入器透传；programArgs 映射；调度侧校验 `@引擎` | `contracts`/`sdk` 校验已扩展；`programArgs.ts` 已实现并在 `task-node.ts` 注入；但见差异 | **P0**：`session-context-writer.ts:89` 使用 `input.identity`，而 `SessionContextBinding.input`（:32）未包含 `identity`，`tsc --noEmit` 报 TS2339；且写入器未传 `options.identity`，`config.identity` 兜底丢失；`deployEnv` 完全未接线；调度闸门未消费 `@引擎`；prompt/spec 仍写“平台尚未自动映射”（实际已映射 dt/hr） | **P0**：修复 `identity` 类型与透传，持久化仅 `projectCode`；P1：接入 `deployEnv`（无值时 warning 明示）；`gate.ts` 解析 `@引擎` 与路径/工程校验；统一 prompt/spec 表述；未知变量消费 `unresolvedProgramVariables` 输出提示 |
| 7 质检模板 dt 过滤 | 各规则补 `dt='${dt}'`、OR 加括号、PK 用 `duplicate_cnt` | 已实现（`templates.ts:257-341`，测试覆盖 NOT_NULL/PK） | VALUE_RANGE/一致性/对账/行数/默认回退分支缺测试 | P2：补全模板断言与 DQ fixture 回归 |
| 8 Python 代码头 | 去掉 py 或输出 `#` 行头，补测试 | 已按方案 B 实现（`fileHeader.ts:41-56`；测试覆盖） | `fileHeader.ts:6` 注释仍引用不存在的 `schedulerMapping.ts` | P2：更新过期注释 |
| 9 门禁覆盖 | 代码头、禁 DDL、包层一致、入口类/文件名、SELECT*/ORDER BY、广播 hint、列对齐 | 已实现代码头/禁 DDL/包层一致（`verification.ts`、`scheduling-header.ts`、`gate.ts`、`sandbox.ts`） | 缺：无块头文件强制、旧行头迁移提示、入口类/文件名/`main` 唯一、`SELECT *`/`ORDER BY`/广播 hint、列 schema 对齐；缺 `commitVersion` 集成失败用例 | P1：补入口类/文件名/main、确定性 lint 与 commit gate 集成测试；P2：列 schema 对齐后续接入 |
| 10 `@依赖` 完整任务名 | 模板空写 `无`；推导匹配 `@entity` 拼完整名；缺上下文 warning | 已实现基础能力（`dependencies.ts`、`df-code-mode/index.ts`、测试） | `deployEnv` 未接线导致真实会话无法产出；未过滤自依赖；裸表名跨库可能误配；命中但无法拼名静默丢弃；命名未按 `sanitizeNameSegment` 清洗；`scanDirs` 未含 `sqls`；始终带项目前缀 | P1：过滤自依赖、命中但无法拼名归入 unresolved、按调度命名清洗、补 deployEnv；P2：同名表消歧、`sqls` 扫描、前缀口径统一、调度侧叶子名兜底加提示 |

---

## 2. 差异处理方案（按优先级）

### P0（必须修复，阻断构建/交付）

1. **修复 theia-ext 类型错误与上下文写入**
   - 文件：[session-context-writer.ts](file:///Users/mxq/Desktop/dataforge-new/theia-ext/src/node/agent/adapters/session-context-writer.ts)
   - 改动：
     - `SessionContextBinding.input` 的 `Pick` 补 `'identity'`（或在 `buildDshSessionContext` 增加独立 `identity` 参数）；
     - `writeDshSessionContext` 统一取 `const identity = options.identity ?? options.input.identity`，`buildDshSessionContext` 的 `code` 分支从统一后的 identity 取 `projectCode`；
     - 不持久化 `identity` 原对象，仅落盘 `projectCode`。
   - 验证：`npx tsc --noEmit -p theia-ext/tsconfig.json` 中 `session-context-writer.ts` 0 error（忽略既有 CSS side-effect import 缺声明）；补 `agent-dsh-adapter.test.ts` 用例：code 模式传入 `identity.projectCode` → 上下文含 `projectCode`、无 `identity/userKey`；`config.identity.projectCode` 兜底同样生效。

2. **修复质检 SQL 调度闸门（`sql/{engine}/quality/*.sql`）**
   - 文件：[projectLayout.ts](file:///Users/mxq/Desktop/dataforge-new/theia-ext/src/browser/dataforge/services/projectLayout.ts)、[name-rules.ts](file:///Users/mxq/Desktop/dataforge-new/theia-ext/src/browser/dataforge/schedule/name-rules.ts)
   - 改动：
     - `detectLayer`/`classifyCodePath` 识别 `sql/{engine}/quality/{table}.sql`：从文件名前缀 `<layer>_` 推导层（如 `dwd_order`→`dwd`），无法推导时给出明确 reason；或增加 quality 专用分支放行，但要求目标表名带分层前缀；
     - 同步确定 `scheduleScopeOf` 中段口径（建议 `sql/hive/quality` → `hive_quality`，并保持与 `deriveDependencies` 一致）。
   - 验证：补 `code-agent-schedule-alignment.test.ts`：`classifyScheduleFile('sql/hive/quality/dwd_order.sql')` → `taskType === 'SQL'`；`sql/hive/quality/badname.sql` 仍被拒且 reason 清晰。

### P1（功能缺口与一致性）

1. **接线 `deployEnv` 与上下文**
   - 在 `PromptInput`/会话创建参数中增加 `deployEnv?: 'prod'|'test'|'gray'`（可由现有项目部署环境配置提供），`session-context-writer` 在 code 模式写入；
   - 无值时 `deriveDependencies` 返回的 warning 区分“缺 projectCode / 缺 deployEnv”，不要静默当作“无依赖”。

2. **调度侧消费 `@引擎`**
   - `gate.ts` 在 `input.code` 存在时 `parseFileHeader(code)`，校验：
     - `sql/{engine}` 路径与 `@引擎` 一致（允许集群支持的引擎枚举）；
     - `spark-app` 期望 `spark`、`flink-app` 期望 `flink`；
   - 补拦截/放行测试。

3. **门禁与脚手架增强**
   - `scheduling-header.ts` 增加：声明但未使用的 `${变量}`、空字段/空白值检查；对 code 工件（至少 ETL/quality SQL）是否强制块头存在做决策（若强制，补旧行头迁移提示与测试）；
   - `code_scaffold`：`@引擎` 取 `targetMapping.engine || targetEntity.payload.engine || pack.engine`，完全缺失时报错；`targetMapping.engine` 与实体 `payload.engine` 不一致报 `E_ENGINE_MISMATCH`；
   - `args.datasource` 改为 `args.datasource?.trim() || sessionContext?.datasource?.name`，避免空串阻断上下文回退。

4. **JVM/目标表落位一致性**
   - `templates.ts` 中 `resolveFile`、package、`@entity` 统一使用 `input.layer ?? parseTable(...).layer` 与去库表名；补充带库前缀、`input.layer` 覆盖场景测试。

5. **`deriveDependencies` 健壮性**
   - 过滤目标表自身（自依赖）；
   - 命中 `@entity` 但 `taskNameFor` 返回空时归入 `unresolved`；
   - 命名段套用与 `name-rules.ts` 一致的清洗；
   - `scanDirs` 增加 `sqls`；补 Java/Scala `@entity`、自依赖、同名表用例。

6. **DDL 工具收口（按决策执行）**
   - 推荐：`df-protocol-compiler/index.ts:201-203` 中 `compile_renderDdl` 仅 docs 注册；`compile_listBusinessDomains` 若命名规则仍需可保留，或同步改为 docs-only 并由设计模型/平台下发命名规则；
   - 更新 `code-workflow.test.ts:497-514` 与工具可见性断言；`workspace-paths/workspace/store` 中 `ddl/` 保留给 docs 侧即可，不向 code-agent 暴露。

7. **门禁确定性检查补齐（分批）**
   - 入口类/文件名一致、package 与目录一致、`main` 唯一（轻量文本/正则）；
   - `staticLint`：`SELECT *`/`t.*`、`ORDER BY` 无 `LIMIT`、广播 hint 语法（按方言；
   - 增加 `evaluateCodeCommitGate`/`store.commitVersion` 集成用例：块头缺失、`@数仓`、顺序错、变量未声明、引擎不匹配均返回 `VDS_COMMIT_GATE_FAILED`。

### P2（可延后，稳定性与文档）

1. **`staticLint` DDL 检测精确化**：在块注释状态机内判断 DDL，避免单行块注释/块内 `CREATE` 误报；覆盖语句同行 `SET ...; CREATE TABLE`；补未闭合括号测试。
2. **`stripFileHeader` 精确化**：当前 `/@\S+:/` 可能剥离正文前的 `-- @quality:`/`-- @metric-binding:`/`-- @cleaning:`；建议仅匹配代码头字段、`@segment/@publish/@entity/@note` 与参数区注释，或在 `@segment main` 后停止剥离；补 Python/Java/ETL 测试。
3. **`@程序参数` 完整消费**：消费 `unresolvedProgramVariables` 输出提示；补 Spark/Flink `mainArgs` 与 SQL `localParams` 注入测试；同步更新 prompt/spec 中“平台尚未自动映射”的过期表述。
4. **`scheduling-header.ts` 细节**：`VDS_GATE_HEADER_EMPTY` 当前基本不可达，明确空块头行为；未知字段 warning；`@引擎` 大小写/空值规范；SQL `@数据源` 必填策略定稿。
5. **`code_scaffold` 上下文 fail-closed**：`sessionContextForAgent` 外层 `catch {}` 会吞掉非法上下文错误，建议仅忽略“缺绑定”错误、其余抛出；与“fail closed”约定对齐。
6. **文档同步更新**：
   - [code-agent-coding-spec.md](specs/code-agent-coding-spec.md)：§6 清单状态（1/2/3/6/7/8 已完成，5/4 等按本方案收口）、§2.4 质检模板已带 `${dt}`、§3.1 包层一致性已校验、§3.3 JVM 模板已改造、§4.2 `@引擎` 已在 dsh 提交门禁校验；
   - 统一 `@依赖` 完整任务名示例（补环境段）与跨项目前缀口径；
   - `fileHeader.ts:6` 清理不存在的 `schedulerMapping.ts` 引用；
   - 方案 2.4 中 `targetMapping` 备注/用途覆盖若模型无对应字段，注明当前按默认规则生成即可。

---

## 3. 建议执行顺序与验收

1. **先修 P0**（类型错误 + quality 路径闸门）→ `theia-ext` `tsc --noEmit`（仅忽略既有 CSS 声明错误）、`npm test`；`dsh-agent` `tsc --noEmit`、`vitest run`。
2. **再补 P1 上下文与门禁**（deployEnv、@引擎、scaffold 引擎兜底、依赖健壮性、DDL 工具收口、门禁集成测试）。
3. **最后做 P2 清理与文档同步**。

验收标准：
- 新增/修改测试全部通过（dsh-agent 既有 2 个 docs 规范缺失失败不属于本次需处理范围，可在文档修复后归零）；
- `theia-ext` 无新增 TS 错误；
- `sql/{engine}/quality/*.sql`、`sql/{engine}/{layer}/*.sql` 均可提交调度；
- 代码头缺失/含 `@数仓`/顺序错/变量未声明/引擎不匹配可在提交门禁被稳定拦截；
- 规范文档、修改方案与实际实现无已知矛盾。
