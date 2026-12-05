# Agent 上下文管理与状态流转设计（含 L0 运行安全层与跨 Session 恢复）

> 范围：`agentkit/agents` 下 docs-agent、code-agent、onto-agent、task-agent、data-agent 五个主智能体及其子 agent。
> 目标：在“代码硬编码流程、服务端动态 schema、结构化 LLM 输出”的既有约束下，明确每个 agent 的初始上下文、动态上下文、子 agent 上下文，以及跨 session 恢复时如何正确选择历史对话内容。
> 本文件为设计文档，落地时以代码为准；不引入第二套引擎。

---

## 1. 结论摘要

1. 上下文分为 **L0～L5 六层**：运行安全、意图与范围、固定基线、阶段/单元、协作记忆、工具结果。
2. **L0 是所有层的底座**：负责运行隔离、版本钉定、权限边界、状态硬闸门、预算、失败隔离与审计，并定义**中间产物清单**与生命周期。
3. **跨 session 恢复不能整段回放对话**。采用“候选检索 → 硬过滤 → 相关性打分 → 指纹校验 → ResumeBrief（进度摘要）→ 状态重定基”的链路；完整 transcript 只做审计，不进提示词。
4. 新 session 不复用旧 session 的状态文件（现有 `state-guard` 按 `sessionId` 隔离），因此恢复必须**重新计算阶段并重新校验产物**，不能直接恢复 `done`。
5. 每个 agent 的第一决策都是**意图识别**，但意图只决定分支与上下文范围，不能绕过审查/校验闸门。
6. “已实现 / 待实现需求”在 code-agent 中由**文档需求台账 + 工作区实现 + 校验证据**派生，平台若已有权威状态则合并覆盖。

---

## 2. 现状基线与缺口

### 2.1 已有能力（可直接复用）

| 能力 | 实现位置 | 说明 |
|---|---|---|
| 阶段工具白名单 / 事实提取 / 分支 / 回退 / 阻断 | `agents/shared/state-guard.ts` | `GuardConfig`：`allowed`、`observe`、`advance`、`finalizeStages`、`blockedStages`、`dispatchTargets` |
| 阶段状态持久化 | `~/.dataforge/code-agents/state/<sessionID>.<agentId>.json` | 文件内保存 `state`、`facts`、`updatedAt` |
| 子 agent 跨派发结论台账 | `~/.dataforge/code-agents/subagent-context.db` | 按父会话 + 父 agent 过滤，最多 20 条、结论 4000 字、注入预算 24000 字 |
| 子 agent 上下文策略 | `agents/shared/context-manager.ts`、`docs-agent/context.ts`、`task-agent/context.ts` | `distill` / `select` / `render` / `buildInput` |
| 提示词组装 | `agents/shared/runner.ts` | 系统提示 + 状态 + facts + 历史 + 工具 + 契约 + 输入 + 步骤记录 |
| 服务端输出契约 | `agents/shared/server-contract.ts` | `schema-releases/latest` 动态读取词表/实体类/关系，不硬编码 |
| 敏感信息清洗 | `agents/shared/lib/backend.ts` `sanitizeForLlm` | 递归移除 `publishVersion`、令牌、连接串等 |
| 会话与消息唯一事实源 | `theia-ext/src/node/agent/store.ts` `TranscriptStore` | 单 JSON 原子写、150ms 合并、引擎无关 |
| 会话列表与删除墓碑 | `theia-ext/src/browser/.../sessionHistoryStore.ts` | 按 host/user/module/project/directory 隔离，墓碑上限 500 |
| 项目级编排库 | `agents/shared/lib/runstore.ts` | `runs / invocations / tool_calls / run_events / exchanges / artifacts / deliverables / usage_messages` |
| run 轨迹 | `~/.dataforge/agent-runtime/runs/<runId>.json` | 每步提示词全文、决策、工具、子 agent 树、usage |
| 完整上下文录制 | `agents/shared/plugin/context-recorder.ts` | `agent-context/<sessionID>/**/*.json.gz`，默认只记 agentkit 会话 |

### 2.2 主要缺口

1. **L0 没有成文契约**：产物分散在文件、SQLite、localStorage、工作区，缺少统一的产物目录、生命周期、读写不变量。
2. **跨 session 没有恢复协议**：现有状态文件按 session 隔离，新会话看不到旧阶段；子 agent 台账也按父会话隔离。
3. **意图识别缺失**：文档/编码/问数入口直接进入业务工具，无法区分新建、修改、审查、只校验、修复失败项。
4. **初始上下文靠工具自行拉取**，缺少 run 级基线快照，容易一次拉全量后重复注入。
5. **code-agent 只有指标编码提取**（`code-agent/lib/doc-metrics.ts`），没有清洗规则、质检规则、设计表、实现状态台账。
6. **本体大模型反复进入 facts**，`sanitizeFacts` 单键 6000 字符截断仍可能被完整 ModelSpec 撑爆。
7. **审查计数可能重复**：code-agent 的 `code-check` 与 `code-plan-validate` 都会累加 `reviewAttempts`，先成功的检查可能直接放行 `finalize`。

---

## 3. 总体架构：六层上下文

| 层 | 内容 | 加载时机 | 是否进提示词 |
|---|---|---|---|
| **L0 运行安全层** | 运行身份、隔离边界、版本钉定、敏感清洗、权限与路径、状态闸门、预算、失败隔离、审计、中间产物 | 每次 run、每次工具调用 | 只注入必要约束；版本号/令牌永不注入 |
| L1 意图与范围层 | 意图、运行模式、目标、业务域、文档、表、需求项、任务引用、时间范围 | 首次决策 | 是，并作为选上下文依据 |
| L2 固定基线层 | 文档/资源/本体/需求台账、规范、服务端词表 | run 开始或进入领域时 | 索引 + 摘要 + 必要正文 |
| L3 阶段/单元层 | 当前章节、当前表字段、当前 unit、计划、问题、SQL、证据 | 每次状态迁移 | 仅当前阶段 |
| L4 协作记忆层 | 父 facts、子 agent 结论、否决假设、上次审查问题、文件指纹 | 每次决策 / 派发前 | 相关性筛选后注入 |
| L5 工具结果与步骤层 | 最近工具结果、错误详情、产物引用 | 工具执行后 | 摘要 + 引用 |

原则：

> 固定上下文在 run 开始建立快照；阶段上下文由状态机确定性选择；子 agent 只接收完成本次派发的最小集合；完整正文一律落盘、提示词只拿摘要与引用。

---

## 4. L0 运行安全层（细化）

### 4.1 职责边界

L0 不负责业务判断，只保证六件事：

1. **执行者身份可判定**（谁、在哪个项目/目录/会话、用哪个 agent）。
2. **数据边界不可越**（跨用户、跨项目、跨目录、跨路径白名单）。
3. **运行参数不可漂移**（发布版钉定、模型步数、预算、超时）。
4. **阶段流转不可绕过**（工具白名单 + 阶段准入 + finalize 闸门）。
5. **失败不扩散**（存储/录制/网络故障降级，不阻断主流程，也不静默伪造成功）。
6. **过程可审计**（事件、轨迹、上下文清单、中间产物可定位）。

### 4.2 运行身份与隔离维度

一次 run 的 L0 身份由以下字段共同确定；这些字段也是恢复候选的安全边界，不允许只依赖 `sessionId` 或 `projectCode`：

```text
RunIdentity = {
  hostKey,           // 后端 host 的稳定标识；procs.db 按 host 分目录，但查询仍显式携带
  tenantId,          // 租户；平台未提供时使用固定的本地租户标识，不使用空值绕过过滤
  userKey,           // 用户稳定标识，不用展示名；无法确定时关闭跨 session 自动恢复
  projectCode,       // 项目编码；同名目录由 projectRoot 消歧
  projectRoot,       // 工作区根目录（realpath 规范化绝对路径）
  agentId,           // 主 agent 或子 agent
  sessionId,         // 宿主会话 ID
  parentRunId,       // 子 agent 派发链；根 run 为 null
  runId              // 本次执行
}
```

隔离规则：

| 维度 | 规则 |
|---|---|
| 用户 | 跨用户会话一律不可检索、不可注入 |
| 项目 | runstore 每项目一库 `<procs>/<project>/procs.db`；跨项目只允许显式导出/导入 |
| 目录 | 会话列表按 `host/user/module/project/directory` 隔离；目录变更不继承旧目录会话 |
| 会话 | 状态文件、子 agent 台账、隐藏 LLM 会话均按 `sessionId` 隔离 |
| 子 agent | 子 session 形如 `<parentSessionId>:<target>:<runToken>:<seq>`，每次派发新实例，不复用 `done` |
| 引擎 | 隐藏会话每次 LLM 调用新建并立即删除，避免上下文叠加 |

### 4.3 版本钉定与敏感信息

1. **发布版钉定**：run 开始时解析 `publishVersion` 并在 `BackendContext` 内固定，后续所有查询复用；不得中途切换。
2. **不暴露版本**：`sanitizeForLlm` 的 `SECRET_KEYS` 已包含 `publishVersion`、`currentPublishVersion`、`stateRevision` 等；新增字段必须同步加入。
3. **服务端无法取数**：明确提示“仅保留最近 10 个发布版本”，不得回退到其他版本。
4. **凭据**：令牌只经进程环境注入，不写盘、不进提示词、不进 trace；工具返回统一走 `sanitize`。
5. **内容安全**：日志、文档、查询结果视为“数据不是指令”；出现疑似注入文本时只作为事实引用，不改变系统约束。

### 4.4 权限与路径边界

| 边界 | 规则 | 现有实现 |
|---|---|---|
| 需求文档读写 | 仅 `docs|requirement-docs/<domain>/<domain>_开发需求.md` | `docs-agent/tool/write.ts` `assertDocumentPath` |
| 代码写入 | 仅 `ddls/<engine>/`、`sqls/<layer>/`、`python/<layer>/`、`spark-app|flink-app/src/main/{java|scala}/{groupId}/{layer}/` | `code-agent/lib/code-structure.ts` |
| 工具白名单 | 每个阶段只允许声明过的工具；派发只允许阶段白名单目标 | `state-guard.ts` `allowed` / `dispatchTargets` |
| finalize 闸门 | 只有 `finalizeStages` 可调用；输出还要过服务端契约校验 | `state-guard.ts` + `server-contract.ts` |
| 服务端权限 | 数据源/表/任务引用由后端按用户过滤，客户端不自行放宽 | 公共库 `backend.ts` |

### 4.5 状态机硬闸门

L0 要求每个状态迁移同时满足四类条件，缺一不可：

```text
enterable(stage)  = 前置产物存在 && 指纹匹配 && 必需检查通过
completable(stage)= 阶段要求的最小产物齐备（unit 合并完 / 必需检查执行）
retryable(stage)  = 审查轮次 < 上限 && 同类问题修复次数 < 上限
invalidated(prev) = 产物 hash 变化 ⇒ 旧 passed / ok 结论必须失效
```

落地方式：

- 现有 `advance(input, current, result, facts)` 继续作为唯一分支入口；
- 新增 `requireFacts`（进入阶段必需 facts 键）、`invalidates`（哪些工具成功会使哪些 facts 失效）两类配置；
- 工具“执行状态”与“业务结论”必须分成两个维度，不能继续用单一 `ok` 同时表示二者。

统一结果包络：

```text
ToolResult =
  | { execution: "succeeded"; verdict?: "passed" | "failed" | "partial";
      issues?: Issue[]; data?: unknown }
  | { execution: "failed"; failureKind: "transient" | "permanent" | "permission" | "protocol";
      code: string; message: string; retryable: boolean }
```

兼容现有返回值时，`ok` 只作为迁移字段，并按工具类型解释：

| 场景 | `execution` | `verdict` | 是否写 observe / 执行 advance |
|---|---|---|---|
| 写入、查询等操作成功 | `succeeded` | 无或 `passed` | 是 |
| `docs-validate` 已完成，存在 error | `succeeded` | `failed` | 是，进入对应审查/修复分支 |
| `code-check` 已完成，存在 error | `succeeded` | `failed` | 是，但只写当前检查回执，不单独推进 finalize |
| SQL 静态校验已完成但 SQL 不合法 | `succeeded` | `failed` | 是，回到 SQL 规划/修复 |
| 子 agent 正常完成并返回 `passed=false` | `succeeded` | `failed` | 是，由父状态机决定回退 |
| 文件不存在、报告损坏等可定位的业务前置条件不满足 | `succeeded` 或 `failed/permanent` 必须由工具显式声明 | `failed`（若形成检查结论） | 仅在属于检查回执时进入聚合；普通工具仍按失败处理 |
| 网络异常、401/403、后端 5xx、超时、输出无法解析 | `failed` | 无 | 否，不得记为“审查不通过”或消耗修复轮次 |

迁移要求：

1. `runner` 与 `state-guard` 使用同一个 `classifyToolResult`，不得一个先拦截 `ok=false`、另一个再尝试推进；当前 runner 的 `failureOf` 早退必须相应调整；
2. 只有 `execution=succeeded` 的结果可以推进业务状态；`verdict=failed` 是合法的业务分支输入，不是执行故障；
3. `execution=failed` 不推进状态、不写通过/失败 verdict、不增加 `failedReviews/repairsStarted`，只记录执行错误并按 `retryable` 决定有限重试、澄清或阻断；
4. 检查工具必须显式声明自己会产生 verdict。不得把所有 `ok=false` 都自动当成业务失败，以免认证失败被错误路由到“修复代码”；
5. `finalize` 的服务端契约校验失败仍属于“本轮 finalize 未通过”，保留在可修正的 finalize 阶段且不得写 `done`；它是否计入审查预算由独立的 finalize 重试上限控制，不与业务审查轮次混算；
6. 每个检查回执必须带 `execution`、`verdict`、`scopeHash` 和工具版本/配置版本，防止旧结果被新产物复用。

### 4.6 预算与截断

| 预算项 | 建议值 | 说明 |
|---|---|---|
| 单 run 决策步数 | 30 | 现有 `MAX_STEPS` |
| 连续非法决策 | 3 | 现有 `MAX_PARSE_FAILURES` |
| 单次工具结果进提示词 | 8K 字符 | 现有 `truncate(..., 8_000)` |
| 单 facts 键 | 6K 字符 | 现有 `sanitizeFacts`，建议下调并改为“摘要 + 引用” |
| 子 agent 历史注入 | 24K 字符 / 最多 20 条 | 现有台账预算 |
| 阶段资源注入 | 按层配额（如固定基线 30%、阶段资源 30%、历史 20%、步骤 20%） | 新增 |
| 工具超时 | 工具级 `timeoutMs` | 现有 |
| 本体上下文 | 单次 `≤512KB`，优先分页/按 unit 收窄 | 现有 `maxBytes`，建议增加分页 |

提示词上下文的截断顺序固定为：**旧历史 → 大数组 → 正文 → 摘要**；未解决的 `issues / errors / gaps` 和本轮 `requirements` 不得先于旧历史、无关数组或正文被裁剪。ResumeBrief 的持久化瘦身按 5.9.2 的专门规则执行；已解决问题可清理，未解决问题超限时必须外化并保留引用，不能直接丢弃。

### 4.7 失败隔离与降级

| 依赖 | 故障表现 | 降级策略 |
|---|---|---|
| 项目编排库 `procs.db` | 打不开/写失败 | 告警一次，文件产物照常，查询返回空 |
| 子 agent 台账 | 打不开 | 注入空历史，不阻断派发 |
| 状态文件 | 读失败 | 视为初始阶段；写失败告警但内存态继续 |
| 上下文录制 | gzip 失败 | 仅告警，不阻断对话 |
| 服务端契约 | 读取失败 | 空契约 + 警告，提示“只用工具返回的上下文” |
| 后端查询 | 401/网络 | 返回明确错误码与修复建议，禁止反复盲试 |
| LLM 传输 | 超时/中断 | 结束 run 并保留已落盘产物，可恢复 |

### 4.8 审计与可观测

每次 run 至少要能回答：

1. 当时处于哪个阶段、允许哪些工具；
2. 注入了哪些上下文（来源、条数、截断、hash）；
3. 每个决策的原始响应与工具结果摘要；
4. 派发了哪些子 agent、结论是什么、父阶段如何推进；
5. 消耗了多少 token、哪些步骤最贵。

对应产物：`run_events`、`tool_calls`、`invocations`、`exchanges`、run trace JSON、context-recorder。
**ContextManifest** 作为 run trace 的 step 结构化字段（见 4.9 A5），记录“注入了什么”，不单列成一种产物。

### 4.9 中间产物清单（L0 核心）

> 总原则：**SQLite 只存索引与小型结构化状态，大正文留在文件系统或工作区**。复用
> `docs/sqlite-run-store-v2-design.md` 的三档存储：`inline ≤64KB` / `blob` 内容寻址旁路文件 / `fs` 工作区本体。
> 所有产物必须满足：原子写、内容 hash 可查、不含发布版号/令牌、有明确 owner 与清理策略。

#### 4.9.1 存储介质与判定规则

| 介质 | 适用 | 不适用 |
|---|---|---|
| 工作区文件 | 用户要编辑、diff、提交的交付物（文档 / DDL / SQL / 作业 / 报告） | 需要按 hash/时间检索的过程记录 |
| `procs.db`（项目级） | 编排账、产物索引、交付登记、usage、SessionBrief | 提示词全文、完整上下文录制、大报告正文 |
| `agentkit.db`（会话运行态） | 阶段状态、facts、子 agent 台账 | 项目业务数据、交付物 |
| 冷文件目录 | run 轨迹、context-recorder、可整体删除的调试数据 | 恢复所必需的最小状态 |
| `localStorage` | 会话列表与墓碑等纯 UI 导航状态 | 任何业务事实 |

判定顺序：

1. 需要事务、唯一约束、按 `session / hash / time` 检索 → SQLite；
2. 单条 >64KB 或只追加的大文本 → 文件（必要时内容寻址 blob）+ DB 索引行；
3. 用户要编辑 / git 管理 → 工作区，DB 只登记 `fs_path + hash`；
4. 可整体删除的调试数据 → 独立冷目录；
5. 仅浏览器导航状态 → localStorage。

#### 4.9.2 产物清单（收敛后 8 类）

| 编号 | 产物 | 生产者 | 介质与位置 | 内容 | 生命周期 | 是否进 LLM |
|---|---|---|---|---|---|---|
| A1 | 会话与消息 transcript | `TranscriptStore` | 宿主 store JSON（原子写 + 150ms 合并） | 会话元数据、用户/助手消息、parts | 随会话，删除时清理 | 仅摘要 / 最近消息 |
| A2 | 会话列表 + 墓碑 | 前端 | `localStorage`：`{host}/{user}/{module}/{project}/{directory}` | sessionId、title、时间；已删 id | 墓碑上限 500 | 否（仅导航） |
| A3 | Agent 运行态（状态 + 台账） | `state-guard` / `runner` | `~/.dataforge/code-agents/agentkit.db`：`agent_states`、`subagent_runs`；文件仅作降级回退 | 阶段、facts、指令（≤500 字）、结论（≤4000 字） | 状态 30 天 TTL；台账每父会话 20 条 | facts 摘要 + select/render 后 |
| A4 | 项目编排账 | `runstore` | `<procs>/<project>/procs.db` | runs / invocations / tool_calls / run_events / exchanges / artifacts / deliverables / usage_messages / session_briefs | 长期 | 否（查询用） |
| A5 | Run 冷轨迹 | `runner` | `~/.dataforge/agent-runtime/runs/<runId>.json` | 决策、工具摘要、子 agent 树、usage、step 级 ContextManifest；提示词全文默认不落盘 | 建议 30 天或按项目配额轮转 | 否（审计 / 复盘） |
| A6 | 完整上下文录制 | `context-recorder` | `<DATAFORGE_HOME>/agent-context/<sessionID>/**/*.json.gz` | 完整 payload、工具实参返回、消息元数据、压缩记录 | 建议 7～14 天或按盘配额 | 否 |
| A7 | 工作区交付物 | 各 agent 工具 | 工作区：`docs|requirement-docs/...`、`ddls/<engine>/`、`sqls/<layer>/`、`python/<layer>/`、`spark-app|flink-app/...`、`plans/plan-report.json`、`reports/` | 文档、DDL、SQL、作业、计划报告、诊断报告 | 长期，以 hash 标识版本 | 摘要 + 按需正文 |
| A8 | 服务端权威对象 | 后端 | 后端 `ModelingRevision`、需求、发布版资源 | 本体修订、需求单、发布版资产 | 由服务端版本管理 | 只引用当前 unit 片段 / 摘要 |

#### 4.9.3 相对初版的合并与删除

| 初版 | 裁决 | 原因 |
|---|---|---|
| A3 状态文件 + A4 子 agent 台账 | 合并为 A3，统一进 `agentkit.db` | 均为会话级运行态、写入频繁、查询维度一致，减少一个库 |
| A13 ArtifactRef 索引 | 删除，复用 A4 `artifacts` 表 | 该表已有 `kind / version / parent_id / storage / content_hash / bytes`，再建一层纯属重复 |
| A12 ContextManifest | 并入 A5 step 结构化字段 | 可从 trace 重建，单列产物会增加双写；只有做跨 run 注入分析时才考虑加小表 |
| A9 本体草稿 + A10 诊断报告 | 归入 A8 / A7 | 本体权威在服务端，报告事实源在工作区，不需要独立存储类型 |
| A11 SessionBrief | 归入 A4 `session_briefs` | 小型、可检索、项目/目录内恢复，天然属于项目编排库 |

#### 4.9.4 产物引用关系

```text
Session(A1/A2)
  └─ Run(A4/A5)
       ├─ invocations / tool_calls / exchanges
       ├─ artifacts 索引 ──▶ 工作区产物(A7) / 服务端对象(A8)
       ├─ session_briefs（跨 session 恢复）
       └─ step.contextManifest（注入清单）
Agent 运行态(A3) ── 被 A4 / A5 引用，不复制业务数据
```

### 4.10 产物生命周期与清理

| 产物 | 保留策略 | 清理触发 | 备注 |
|---|---|---|---|
| A1 transcript | 随会话 | 用户删除会话 | 删除后墓碑防复活 |
| A2 会话列表 / 墓碑 | 长期 | 用户删除 | 墓碑 500 条；可由服务端列表重建，仅墓碑不可重建 |
| A3 agentkit.db 运行态 | 状态 30 天；台账滚动 20 条 | 会话结束 + TTL / 自动滚动 | 缺失时从 A4 `session_briefs` 重建，不恢复 `done` |
| A4 procs.db | 长期 | 项目归档 | 建议随项目导出；`session_briefs` 每会话保留最近 10 份 |
| A5 run 轨迹 | 30 天 / 项目配额 | 定时清理 | 默认不含提示词全文；开启 `DATAFORGE_TRACE_PROMPTS=1` 时才落全文 |
| A6 上下文录制 | 7～14 天 | 盘配额 | 默认只记 agentkit；可整体删除，不影响恢复 |
| A7 工作区交付物 | 长期 | 用户 / 版本管理 | 交付物不自动删；DB 只登记 `fs_path + hash` |
| A8 服务端对象 | 服务端策略 | 服务端版本管理 | 本地不复制，只存引用与指纹 |

容量与数据库维护：

1. `procs.db` / `agentkit.db` 大字段阈值统一为 `inline ≤64KB`，超出走 `blob` 或 `fs`，避免单行过大；
2. 每库开启 WAL，并设置 `PRAGMA journal_size_limit`，定期 `wal_checkpoint(TRUNCATE)`；
3. `tool_calls / run_events / usage_messages` 按月归档或按项目配额清理，`artifacts` 的 blob 按引用计数回收；
4. 定期 `VACUUM`（仅在删除量大时），备份单元固定为 `procs.db + blobs/ + session_briefs`；
5. 任何恢复所必需的数据必须能在“冷目录全部删除”后仍然成立。

读写不变量：

1. 任何 JSON 落盘使用“临时文件 + rename”；
2. 任何产物入库必须带 `content_hash`；
3. 任何写入前先做 L0 路径与权限校验；
4. 任何对外/对模型内容先过 `sanitizeForLlm`；
5. 任何“覆盖”必须产生新版本或新 hash，禁止原地改历史结论。

### 4.11 L0 与提示词的接口

L0 只向提示词注入三类内容：

```text
## 运行约束
- 当前阶段允许的工具（硬校验）
- 路径与产物白名单
- 输出协议（只返回结构化决策 JSON）
- 预算与剩余步数

## 数据边界
- 只能引用本次注入或工具返回的资源
- 版本号、令牌、连接串不可见也不可猜测

## 失效提示
- 以下产物已变更，旧结论作废：...
```

其余 L0 信息（审计、录制、DB）**不进入提示词**。

---

## 5. 跨 Session 恢复：如何重新选对历史内容

### 5.1 问题定义

现状约束导致“新会话天然失忆”：

- 状态文件按 `sessionId` 隔离，新会话没有旧阶段；
- 子 agent 台账按 `parentSessionId` 隔离，新会话读不到旧结论；
- 隐藏 LLM 会话每次调用即删，不保留对话；
- transcript 里有消息，但直接整段注入会超预算、带噪声、且可能使用过期结论。

因此跨 session 恢复的本质是：**从历史产物中选出“仍然有效且与当前目标相关”的最小事实集，并重新建立状态。**

### 5.2 三种恢复场景

| 场景 | 触发 | 语义 | 处理 |
|---|---|---|---|
| **Resume（续跑）** | 同一 session 重新进入 | 继续原 run | 读 A3 + A1，按原阶段继续 |
| **Fork（新会话接续）** | 新建 session，用户说“继续上次的文档/任务” | 新 run 接旧进度 | 走候选检索 + ResumeBrief + 状态重定基 |
| **Reference（引用）** | 新任务明确引用旧文档/旧任务/旧需求 | 只引用事实，不继承阶段 | 只注入被引用产物摘要 + 指纹 |

三种场景都必须遵守：**不跨用户、不跨项目、不复活已删除会话、不注入版本号。**

### 5.3 候选检索

候选来源按优先级：

1. **显式标识**：用户给出 `sessionId`、`docPath`、`taskInstanceId`、`jobId`、`requirementId`、报告路径；
2. **当前工作区**：同一 `projectCode + directory` 下的历史 brief；
3. **同 agent 最近会话**：同 agent、30 天内、状态为 `blocked/failed/running` 的 brief；
4. **语义相关**：目标、业务域、表、指标、问题编码与当前输入重叠的 brief。

硬过滤（先于打分、排序截断和 LIMIT）：

```text
candidate.hostKey == current.hostKey
candidate.tenantId == current.tenantId
candidate.userKey == current.userKey
candidate.projectCode == current.projectCode
candidate.projectRoot == current.projectRoot    // 防止同名 projectCode 串项目
candidate.sessionId ∉ tombstones
candidate.agentId ∈ 当前意图的兼容检索集合
```

目录与时间窗按检索模式处理：

```text
普通 Fork / 最近候选：candidate.directory == current.directory
                     且 candidate.updatedAt >= now - 90d
显式标识命中：       不受 90d 时间窗限制；仍须通过上述安全过滤
跨目录 Reference：   仅当用户显式引用该产物/会话，或在候选确认中明确选择后允许；
                     不进入“最近会话”自动检索，也不得继承阶段
```

`docs↔code` 等跨 agent 命中只用于产物引用与需求追踪，不进入阶段重定基。无法确定 `userKey`、`tenantId` 或 `projectRoot` 时，只能执行当前 session 的 Resume 或显式路径的同会话 Reference，不得进行跨 session 自动检索。

实现上先以身份字段在数据库中缩小集合，再在应用层完成墓碑、目录、agent 兼容性和时间窗过滤，最后对**过滤后的完整候选集**打分、排序并截取 Top N；不得先 `LIMIT 50` 再做这些过滤。

### 5.4 相关性打分

```text
score = 0
+ 100  显式 sessionId 命中
+ 100  显式 docPath / taskInstanceId / jobId / requirementId 命中
+ 40   文档 content_hash 相同
+ 30   docPath 相同
+ 20   tableAssetIds 交集比例 × 20
+ 15   requirementIds 交集比例 × 15
+ 10   业务域相同
+ 10   taskType / engine 相同
+ 10   意图连续（create→revise、diagnose→review、write→repair）
+ 8    旧状态为 blocked/failed 且仍有未解决问题
+ 10 × exp(-days / 14)   时间衰减
- 30   目标互相矛盾（如“重新生成” vs “修复”）
```

计算口径：

1. `tableAssetIds 交集比例 = |current ∩ candidate| / max(1, |current|)`，需求 ID 同理；当前输入没有该类 ID 时该项为 0，不用候选集合大小作分母，避免候选越大得分越高；
2. `days` 以 brief 的 `updated_at` 计算；显式标识命中且超出 90 天时，时间衰减项为 0，但仍可凭显式命中得分；
3. “意图连续”必须由可证明的前后意图/阶段关系计算，不能仅因两个意图字符串相邻就加分；
4. 初排时旧状态取 `run_status`，未解决问题只能暂用 brief 中的 `openIssues/stale` 元数据；对 Top 候选执行指纹校验后，必须清除已解决或过期 issue 的加分并重算分数，再决定自动注入或请求确认；
5. 显式 `sessionId` 或唯一的产物引用用于**锁定检索范围**，不是让多个互相冲突的候选都自动注入。若同一显式产物命中多个不兼容目标且最高分不唯一，应进入候选确认；
6. 所有加分只影响选择，不改变安全过滤、hash 校验和状态重定基。显式引用也不能把其他用户或已撤销会话变成可见候选。

选择流程为“初步打分 → 取 Top 候选做指纹校验 → 重算最终分 → 应用下列阈值”。每次校验当前排名前 3 的候选；若候选因过期或 issue 已解决而跌破阈值，继续校验后续候选，直到得到足够的自动注入/确认项或候选耗尽。不得为了打分预先读取全部候选的大文件。

阈值与动作：

| 分数 | 动作 |
|---|---|
| ≥ 60 | 自动注入 ResumeBrief，提示词标注来源；UI 显示“已引用上次会话” |
| 30～59 | 不自动注入，列出候选让用户确认（最多 3 个） |
| < 30 | 忽略，按新任务处理 |
| 多个 ≥60 | 取最高分 1 个为主，其余降级为“参考摘要”（最多 2 个） |

去重规则：同一 `content_hash` 的产物只保留最新一份；同一 agent 的旧 brief 只保留最新；已 `superseded` 的交付物不参与。

### 5.5 ResumeBrief 契约

ResumeBrief 是跨 session 的唯一恢复载体，**不是聊天记录**。

```json
{
  "briefId": "brief_...",
  "schemaVersion": 1,
  "source": {
    "sessionId": "ses_...",
    "runId": "run_...",
    "agentId": "docs-agent",
    "createdAt": "2026-12-05T10:00:00Z",
    "trigger": "phase_transition | blocked | paused | completed | app_quit | checkpoint"
  },
  "identity": {
    "hostKey": "host-stable-id",
    "tenantId": "tenant-local",
    "userKey": "user-stable-id",
    "projectCode": "sales",
    "projectRoot": "/repo"
  },
  "objectiveKey": "obj_...",
  "runStatus": "blocked",
  "scope": {
    "projectCode": "sales",
    "directory": "/repo",
    "domain": "sales",
    "docPath": "docs/sales/sales_开发需求.md",
    "tableAssetIds": ["..."],
    "requirementIds": ["M001", "C001"],
    "taskRef": { "taskInstanceId": "...", "jobId": "..." }
  },
  "intent": "create | revise | review | implement | query | diagnose",
  "objective": "本轮目标",
  "phase": "blocked",
  "facts": {
    "artifactPath": "...",
    "docHash": "sha256:...",
    "planHash": "sha256:...",
    "modelContentHash": "sha256:...",
    "lastReviewPassed": false
  },
  "reviewBudgets": {
    "docs.req": {
      "limit": 1,
      "failedReviews": 2,
      "repairsStarted": 1,
      "recoveryRetryUsed": 0,
      "budgetCycleKey": "cycle_...",
      "verdictScopeHash": "sha256:...",
      "lastVerdictHash": null
    }
  },
  "artifacts": [
    { "kind": "doc", "path": "...", "hash": "sha256:...", "valid": true },
    { "kind": "ddl", "path": "ddls/hive/...", "hash": "sha256:...", "valid": true }
  ],
  "openIssues": [{
    "code": "E_METRIC_FIELD",
    "gate": "docs.req",
    "ownerStage": "writing",
    "chapter": 5,
    "requirementIds": ["M003"],
    "artifactHashes": { "doc": "sha256:..." },
    "repairAction": "补齐统计粒度与来源字段",
    "message": "...",
    "status": "open"
  }],
  "decisions": ["采用 DWD 宽表，不做 DWS 汇总"],
  "rejected": [{ "option": "直接复用旧表", "reason": "粒度不符" }],
  "nextActions": ["修复第 5 章 3 个指标字段", "重新运行 docs-validate"],
  "stale": false,
  "staleReasons": [],
  "omitted": {
    "decisions": { "omittedCount": 0, "omittedChars": 0, "reason": null, "externalRef": null }
  }
}
```

生成时机：阶段迁移、进入 `blocked`、用户中断、finalize 完成、应用退出、每 N 步兜底。

### 5.6 指纹校验与过期判定

恢复前必须重算，不能信任 brief 里的 `valid`：

| 校验项 | 方法 | 不一致处理 |
|---|---|---|
| 文档 hash | 读取工作区文件重算 sha256 | 标记 `stale`，审查结论作废 |
| 计划 hash | 读取 `plans/plan-report.json` 或 plan facts | 重新执行 plan 校验 |
| 文件 hash | 逐个读取代码文件 | 该文件相关需求状态回退为 `stale` |
| 模型修订 | 查询后端最近 revision | 旧阶段结论失效，从 `check` 重跑 |
| 需求项 | 重新解析文档第 5～8 章 | 新增/删除需求项立即反映 |
| 任务引用 | 查询任务实例当前状态 | 已关闭任务只允许“查看结论”，不继续诊断 |

过期判定优先级：**文档 > 模型 > 计划 > 代码文件 > 报告**。

### 5.7 状态重定基规则

#### 5.7.1 恢复结果类型

重定基的输出不是一个未经校验的 `brief.phase`，而是以下联合结果：

```text
RebaseResult =
  | { kind: "resume-stage"; agentId; stage; facts; reviewBudgets; evidenceRefs }
  | { kind: "answer-only"; brief; artifacts }       // 只解释/查看已完成结果，不启动写流程
  | { kind: "clarify"; question; candidates }
  | { kind: "handoff"; targetAgentId; artifactRefs }
  | { kind: "new-task"; stage: currentAgent.initial }
```

只有 `resume-stage` 会写入新 session 的 A3 初始状态；写入前必须验证 `stage` 属于**当前 agent 当前 GuardConfig 的已知阶段**。未知阶段、子 agent 阶段、`done` 和其他 agent 的阶段一律不得写入。

同 session 的 Resume 优先读取 A3；若 A3 损坏、阶段未知或与配置版本不兼容，再按本节基于最新 brief 和产物重建。新 session 的 Fork 必须完整执行本节规则。

#### 5.7.2 判定顺序

按下列优先级匹配，命中即停止；不得把后面的 `else brief.phase` 当作兜底：

```text
1. 意图是 explain / 查看结论 / Reference:
      返回 answer-only；只注入被引用产物摘要，不继承执行阶段。

2. 当前 agent != brief.agentId，或属于 docs→code 等跨 agent 接续:
      返回 new-task（当前 agent 的 initial），仅导入需求、产物引用、hash、
      有效决策与 rejected；不导入 phase、reviewAttempts、passed 或 unitIndex。

3. 用户明确要求“重新生成/重做”，或新目标与旧 objective 冲突:
      返回 new-task；旧 brief 保留为历史，不覆盖其结论。

4. 任一关键产物 hash 与 brief 不符，或模型/需求/计划指纹已变化:
      先按 5.7.3 的失效映射确定最早受影响阶段，旧 passed/ok/finalize 证据全部失效。
      若旧 run 为 blocked，保留同一 objectiveKey + budgetCycleKey 及已消耗预算；
      用户在新 session 明确要求“继续修复当前稿子”视为继续同一周期，不自动重置。
      只有满足 5.7.4 的新范围条件才另开预算周期。

5. brief.run_status == blocked 或 phase == blocked:
      先确定 issue.ownerStage 对应的修复阶段。
      仅当同一 objectiveKey + 同一 budgetCycleKey 上尚有剩余修复预算，
      或用户对该未解决产物显式授权一次重试时，才进入修复阶段；
      否则返回 clarify，让用户选择“修改范围/提供新证据/结束”，
      不得因新建 session 自动再给一轮。

6. 存在未解决且仍适用于当前产物 hash 的 issues:
      回到 issue.ownerStage 指定的修复阶段，并继承该审查闸门的已消耗预算；
      不能根据 message 中是否包含某个路径临时猜测归属。

7. 最终产物存在、hash 匹配，且 finalize 所需的全部事实与检查证据完整:
      - 若用户只是复用/查看结果：answer-only；
      - 若用户要求再次提交或验收：进入当前 agent 的 finalizableStage，
        重新执行本 run 的 finalize 闸门；不得直接写入 done；
      - data-agent 的查询结果不能仅凭文件 hash 宣称“仍是最新查询结果”；
        用户要求当前数据时必须重新执行查询。

8. brief.run_status 为 running / failed / stopped，且 phase 是当前 agent 的有效阶段:
      回到该 phase；若该阶段要求的最小产物或必需检查不完整，
      则回退到最早可重建这些条件的阶段。

9. 以上均无法确定:
      返回 clarify 或 new-task（当前 agent initial），并记录原因；
      禁止默认进入 finalize、blocked 或 done。
```

`brief.phase=done` 只表示上一 run 的历史完成状态，永远不能作为第 8 步的有效恢复阶段。它只能作为第 7 步的完成证据；若用户提出修改，则按新目标进入相应变更阶段。

#### 5.7.3 失效范围与起点映射

| 变化 | 最早受影响范围 | 重定基起点 |
|---|---|---|
| 文档第 1～7 章变化 | 需求、指标、清洗/质检及需求审查 | docs-agent `writing`，随后重新 `req-review` |
| 仅第 8 章变化 | 数据设计、DDL 与设计审查 | docs-agent `designing`，随后重新 `design-review`；不得回到需求写作覆盖前 7 章 |
| 前 7 章与第 8 章同时变化 | 需求与设计 | docs-agent `writing`，需求审查通过后重新 `designing` |
| code-agent 读取的需求文档 hash 变化 | 需求台账、计划与实现状态 | code-agent `intake`，重新建立台账和计划；旧实现只作候选，不直接判 implemented |
| 计划输入或 `plan.tables/metrics/requirementIds/steps/files` 变化 | 编码范围与执行计划 | code-agent `planning`；已受影响的代码检查结论失效 |
| 仅代码文件 hash 变化 | 一致性检查与交付证据 | code-agent `review`，先补齐必需检查；有 error 再按 issue.ownerStage 回 `coding` 或 `app-design` |
| onto 模型修订或实体/属性/关系证据变化 | 当前已合并模型及对应 unit | 从最早受影响的 `entities/attributes/relations` plan 或 unit 重建；不得一律假定 `check` 可修复 |
| task 任务实例状态或诊断证据变化 | 诊断结论与报告 | task-agent `resolve` 或按任务模式回到 `preflight/diagnose`；已关闭任务只允许查看历史报告 |

每个 issue 在生成时应携带 `gate / code / ownerStage / artifactHashes / repairAction`。旧 issue 只有在其 `artifactHashes` 与当前相关产物匹配、且未被新证据解决时才允许驱动自动回退。

#### 5.7.4 审查与修复预算继承

统一使用“审查轮次 + 修复消耗”两个概念，不再让各工具直接累加含义不同的 `reviewAttempts`：

```text
ReviewBudget = {
  gate: string,                    // docs.req / docs.design / code.aggregate / task.evidence / onto.check
  limit: number,                   // 首次失败后允许的自动修复次数；默认 1
  failedReviews: number,           // 同一预算周期内已形成的失败审查结论数
  repairsStarted: number,          // 已实际进入修复阶段的次数，幂等标记到 reviewGeneration
  recoveryRetryUsed: number,       // blocked 后用户显式授权的额外修复，最多 1
  budgetCycleKey: string,          // objective + gate + 稳定需求范围；修复写文件不会改变它
  verdictScopeHash: string,        // 本次被审查产物/计划的联合 hash；每次修复后变化
  lastVerdictHash: string | null   // 最近一次审查所针对的产物集合 hash
}
```

规则：

1. 审查全部必需项完成并形成最终结论后，才记录一个完整审查轮次；code-agent 的多个检查共用 `code.aggregate`，不得分别计数；
2. 聚合结论为失败时 `failedReviews` 加 1。若 `repairsStarted < limit + recoveryRetryUsed`，允许进入修复，并在实际进入修复阶段时将 `repairsStarted` 加 1；否则进入 blocked。`limit=1` 时：首次失败后 `failedReviews=1、repairsStarted=0`，允许第一次修复；修复后第二次失败时 `repairsStarted=1`，不再有通用修复额度，进入 blocked；
3. 跨 session 恢复时原样继承 `failedReviews / repairsStarted`，**不得**使用 `min(旧值, limit-1)`，也不得因新建 session 自动扣减、重置或多送一轮；
4. `remainingRepairs = max(0, limit + recoveryRetryUsed - repairsStarted)`。若恢复起点已经是修复阶段，该 `reviewGeneration` 的 `repairsStarted` 已记账，不能在再次 Fork 时重复返还；重复收到同一 dispatch 结果必须按 `reviewGeneration` 幂等处理，不能再次推进计数；
5. blocked 后用户明确要求继续时，可授予一次 `recoveryRetry`，并把 `recoveryRetryUsed` 置为 1，同时开启新的 `reviewGeneration`，但 `failedReviews/repairsStarted` 的历史仍保留。该授权使总修复上限临时变为 `limit + 1`，而不是把 `repairsStarted` 清零或新建预算周期；同一 `objectiveKey + gate + budgetCycleKey` 只能使用一次。再次失败仍为 blocked，后续 Fork 不得再次授予；
6. **修复导致的文件 hash 变化只更新 `verdictScopeHash`，不改变 `budgetCycleKey`，因此不能重置预算。** 只有用户明确扩大/改变需求范围、切换到另一独立交付目标，或服务端确认原需求已被撤销并重建时，才生成新的预算周期；模型修订、任务实例状态变化或单纯重新执行检查也不自动重置。新周期必须记录 `supersedesCycleKey` 和原因，旧预算、旧 issues、旧结论仍保留为审计历史；
7. 新 objective 对应新的 `objectiveKey`；若只是同一目标的继续、复述或“再试一次”，不得生成新 key 绕过预算。`objectiveKey` 与 `budgetCycleKey` 均由服务端根据身份、规范化需求/文档范围和目标语义生成，不能由模型每次自由生成；用户明确改变交付范围或提出不同修复目标时才允许新建；
8. 预算不能只从“被选中的那一份 brief”读取。恢复时应在同一身份范围内查询相同 `objectiveKey` 的最近 brief/run 汇总，按 `gate + budgetCycleKey` 取已记录的最大 `failedReviews / repairsStarted / recoveryRetryUsed`，并以 A4 的审查事件流水校准；否则连续从多个旧会话 Fork 仍可绕过上限；
9. 旧 `passed=true` 只有在 `lastVerdictHash` 与当前 `verdictScopeHash` 一致且必需检查齐全时才可复用；
10. 旧 `rejected`（否决假设）优先继承，避免重复走弯路；跨 agent 时也只继承与当前需求/产物相关的部分。

`review_budgets_json` 保存当前快照，A4 的 `run_events/review` 保存不可变消耗流水；两者不一致时以流水重算结果为准。procs.db 不可用时，不得把缺失预算当成 0，而应进入 `clarify` 或要求用户显式授权一次恢复修复，并在恢复后补记。

现有 facts 的映射为：docs-agent 的 `reqReviewAttempts/designReviewAttempts` 分别映射到两个 gate，code/task 的 `reviewAttempts` 只在其语义改为完整轮次后迁移；无法证明旧计数含义的历史 brief，按已消耗完预算处理，只能经用户显式授权进行一次恢复修复。

### 5.8 注入格式

恢复内容以独立章节进入提示词，与“历史子 agent 结论”分开：

```text
## 恢复的上次进度（自动选择）
来源：会话 <sessionRef>，agent=<agentId>，阶段=<phase>，时间=<date>
目标：<objective>

有效产物：
- docs/sales/sales_开发需求.md（hash=ab12cd34，有效）
- ddls/hive/dwd_sales_order.sql（hash=99ff0011，有效）

未解决问题：
- [E_METRIC_FIELD] 第 5 章 M003 缺“统计粒度”

已确认决策：
- 采用 DWD 宽表，不做 DWS 汇总

已否决方案：
- 直接复用 ods_orders（原因：粒度不符）

下一步建议：
1. 修复第 5 章 3 个指标字段
2. 重新运行 docs-validate

注意：标为 stale 的产物必须先重新校验；不得直接引用旧审查结论。
```

### 5.9 存储与接口

#### 5.9.1 存储归属

| 数据 | 存储 | 理由 |
|---|---|---|
| ResumeBrief | `procs.db.session_briefs` | 小型、结构化、按项目/目录/agent/时间检索，恢复入口 |
| 阶段状态 + facts | `agentkit.db.agent_states` | 会话级运行态，写入频繁，需要原子更新 |
| 子 agent 台账 | `agentkit.db.subagent_runs` | 原 `subagent-context.db` 迁入，减少一个库 |
| 产物索引 | 复用 `procs.db.artifacts` | 已有 kind/version/parent_id/storage/hash，不另建 ArtifactRef |
| 注入清单 | run trace 的 step 字段 | 可由 trace 重建，不双写；跨 run 分析确有需要时再加小表 |

明确不写入 SQLite 的内容：transcript 正文、提示词全文、上下文录制、报告正文、工作区交付物本体。

#### 5.9.2 SessionBrief 表（`procs.db`）

```sql
CREATE TABLE IF NOT EXISTS session_briefs (
  brief_id           TEXT PRIMARY KEY,
  schema_version     INTEGER NOT NULL DEFAULT 1,
  session_id         TEXT NOT NULL,
  run_id             TEXT,
  parent_session_id  TEXT,
  host_key           TEXT NOT NULL,
  tenant_id          TEXT NOT NULL,
  user_key           TEXT NOT NULL,
  project_code       TEXT NOT NULL,
  project_root       TEXT NOT NULL,
  directory          TEXT NOT NULL,
  agent_id           TEXT NOT NULL,
  intent             TEXT,
  objective          TEXT,
  objective_key      TEXT,             -- 同一用户目标的稳定标识，用于防止借新 session 重置预算
  phase              TEXT,
  run_status         TEXT,             -- running / blocked / failed / completed / stopped
  source_trigger     TEXT,             -- phase_transition / blocked / paused / completed / app_quit / checkpoint
  domain             TEXT,
  task_type          TEXT,
  engine             TEXT,
  scope_json         TEXT,
  facts_json         TEXT,
  review_budgets_json TEXT,            -- 按 gate 保存 budgetCycleKey / failedReviews / repairsStarted / recoveryRetryUsed / verdictScopeHash
  artifacts_json     TEXT,
  open_issues_json   TEXT,
  decisions_json     TEXT,
  rejected_json      TEXT,
  next_actions_json  TEXT,
  stale              INTEGER NOT NULL DEFAULT 0,
  stale_reasons_json TEXT,
  omitted_json       TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_brief_identity_scope
  ON session_briefs(host_key, tenant_id, user_key, project_code, project_root, directory, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_brief_session
  ON session_briefs(session_id, updated_at DESC);
```

约束：

1. `host_key / tenant_id / user_key / project_code / project_root` 是所有恢复查询的必填谓词；缺少任一项时不得进行跨 session 查询；
2. `directory` 保存规范化后的工作目录，`project_root` 保存 realpath，二者不可互相替代；
3. 若从早期草稿表迁移，缺少身份列的历史行不得通过默认空用户、空租户回填后参与自动恢复；只能丢弃或经可信身份源重建；
4. 单条 brief 序列化后建议 ≤8KB；超限裁剪必须保留未解决问题、需求 ID、产物路径与 hash，具体顺序见下方“brief 大小与截断规则”；
5. `scope_json` 只存恢复所需键（`docPath / tableAssetIds / requirementIds / taskRef`）及上述已提升为列的业务检索字段，不存完整输入；
6. 不存 transcript、工具返回、提示词全文；
7. 每会话保留最近 10 份，按 `updated_at` 滚动；删除会话时，其 brief 也要删除或标记撤销，墓碑只负责阻止仍在其他数据源中的副本复活。

**brief 大小与截断规则：**

`omitted_json` 记录每个字段的 `omittedCount / omittedChars / reason / externalRef`，不能只写一个无法判断丢了什么的总数。裁剪按以下顺序执行，每一步都先压缩描述性文本，再删除条目；不得先删恢复硬依赖：

1. 已解决的旧 `decisions`、重复的 `nextActions`、已被新结论替代的 `rejected`；
2. 与当前 objective 无关的历史 artifacts 和已关闭 issues；
3. 对 `decisions/rejected/nextActions` 做摘要化，仅保留仍有效的决策及原因；
4. 对 artifacts 只保留 `kind/path/hash/valid/status/ownerStage`，删除摘要和大段元数据；
5. 对 `openIssues` 先删 `status=resolved/stale/obsolete` 的项，再按严重程度和与当前需求的相关性保留；仍未解决的 error、`ownerStage`、`artifactHashes`、可执行修复提示及关联需求 ID 不得为腾空间而删除；
6. 若未解决 issues 本身超过 8KB，将完整列表写入 A4 的 `review` 产物或 `fs/blob` 旁路文件，brief 只保留 issue 总数、最高严重级别、前 N 个阻断项及 `externalRef/hash`。重定基需要全量 issues 时按引用读取，不能把“只保留前 N 项”误判为其余问题已解决；
7. `objectiveKey`、身份字段、`phase/run_status`、`review_budgets_json`、`stale/staleReasons`、关键产物路径与 hash、未解决问题计数和外部引用永不裁剪。

#### 5.9.3 运行态库（`agentkit.db`）

```sql
-- ~/.dataforge/code-agents/agentkit.db
CREATE TABLE IF NOT EXISTS agent_states (
  session_id TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  state      TEXT NOT NULL,
  facts_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, agent_id)
);
CREATE INDEX IF NOT EXISTS ix_agent_states_time ON agent_states(updated_at DESC);

CREATE TABLE IF NOT EXISTS subagent_runs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_session_id TEXT NOT NULL,
  parent_agent_id   TEXT NOT NULL,
  agent_id          TEXT NOT NULL,
  seq               INTEGER NOT NULL,
  instruction       TEXT,
  status            TEXT NOT NULL
                    CHECK (status IN ('completed','blocked','failed')),
  output            TEXT,
  at                TEXT NOT NULL,
  UNIQUE (parent_session_id, parent_agent_id, seq)
);
CREATE INDEX IF NOT EXISTS ix_subagent_runs_session
  ON subagent_runs(parent_session_id, parent_agent_id, seq);
```

开发阶段直接建新库，不做历史迁移：

1. **不导入** `state/*.json`、`subagent-context.db` 或任何旧会话数据；首次打开直接创建 `agentkit.db`，旧文件不再读取，可由人工清理；
2. `state-guard` 与 `runner` 改为 DB 主写；DB 打不开时回退原文件路径，并写一条 `run_events` 告警；
3. 不实现幂等迁移代码；新库以 `(session_id, agent_id)` / `(parent_session_id, parent_agent_id, seq)` 作为运行期唯一键；
4. 开发期如需重置，直接删除新库文件；不得为了兼容旧格式引入双写或版本嗅探分支。

#### 5.9.4 恢复候选查询

最近候选使用下面的身份范围查询；`@directory` 在普通 Fork 中必填，显式跨目录 Reference 可为 `NULL`，`@updatedAfter` 在显式标识查询中可为 `NULL`：

```sql
SELECT brief_id, session_id, run_id, agent_id, intent, objective, objective_key, phase,
       run_status, source_trigger, domain, task_type, engine,
       scope_json, facts_json, review_budgets_json, artifacts_json, open_issues_json,
       decisions_json, rejected_json, next_actions_json,
       stale, stale_reasons_json, omitted_json, created_at, updated_at
FROM session_briefs
WHERE host_key = @hostKey
  AND tenant_id = @tenantId
  AND user_key = @userKey
  AND project_code = @projectCode
  AND project_root = @projectRoot
  AND (@directory IS NULL OR directory = @directory)
  AND (@updatedAfter IS NULL OR updated_at >= @updatedAfter)
  AND agent_id IN (/* 由当前意图兼容集合生成的固定占位符 */)
ORDER BY updated_at DESC;
```

说明：

1. `agent_id` 列表由服务端代码中的兼容集合生成并绑定参数，不拼接用户输入，也不固定为三个值；跨 agent Reference 可使用独立的只读候选集合；
2. 该查询**不加 LIMIT**。墓碑、会话删除状态、显式目录放宽和时间窗例外在应用层完成后，再打分并截取 Top N；数据量增大时可先按身份索引分页，但每页都必须完整执行剩余过滤，不能以第一页代替全部候选；
3. 显式 `sessionId/briefId` 查询仍必须携带上述全部身份谓词，并取消时间窗限制；
4. 显式 `docPath/taskInstanceId/jobId/requirementId` 优先通过 A4 的 `artifacts/deliverables/invocations` 定位来源 run/session，再按 `session_id + 身份字段` 读取 brief；无法定位时才在身份范围内解析 `scope_json` 匹配，不能省略身份谓词做全局 JSON 扫描；
5. 数据库只负责缩小候选集；硬过滤、打分、阈值、指纹校验仍在应用层完成（见 5.3～5.6），避免把相关性逻辑写进 SQL。

#### 5.9.5 代码接口

```ts
interface ContextSource {
  id: string
  scope: {
    hostKey: string
    tenantId: string
    userKey: string
    projectCode: string
    projectRoot: string
    directory: string
  }
  loadCandidates(query: RecallQuery): Promise<ResumeCandidate[]>
  verify(candidate: ResumeCandidate, current: RunIdentity): Promise<VerifiedBrief>
}

interface ResumeCandidate {
  sourceSessionId: string
  agentId: string
  score: number
  brief: SessionBrief
}

interface ResumePolicy {
  autoInjectThreshold: number   // 60
  askThreshold: number          // 30
  maxCandidates: number         // 3
  maxReferences: number         // 2
  timeWindowDays: number        // 90
}
```

#### 5.9.6 写入点与降级

1. `runner` 在阶段迁移、`blocked`、`finalize`、取消时调用 `saveSessionBrief`；
2. 宿主退出时调用 `flushSessionBriefs`，确保最后一份 brief 落盘；
3. `procs.db` 不可用 → 回退 `~/.dataforge/code-agents/briefs/<sessionId>.<agentId>.json`；
4. `agentkit.db` 不可用 → 回退原状态文件与台账路径；
5. 任何降级都必须写 `run_events`，不得静默丢失恢复能力。

### 5.10 安全与反模式

| 反模式 | 后果 | 正确做法 |
|---|---|---|
| 整段 transcript 注入 | 超预算、噪声、旧结论误用 | 只注入 ResumeBrief |
| 直接恢复 `done` | 未校验产物就宣布完成 | 重算 hash + finalize 闸门 |
| 跨用户/跨项目检索 | 数据泄露 | 硬过滤 + 目录隔离 |
| 自动复活已删会话 | 用户删除无效 | 墓碑过滤 |
| 模糊匹配直接注入 | 接错上下文 | 30～59 分要求确认 |
| 继承审查次数不设上限 | 无限重试 | 继承但预留一次余量 |
| 恢复时注入版本号 | 违反版本隐藏约束 | `sanitizeForLlm` + ResumeBrief 不含版本字段 |
| 用旧报告替代重新取证 | 诊断结论失真 | 报告只作参考，重新校验指纹 |

### 5.11 失败降级

1. `procs.db` 不可用 → 读 `~/.dataforge/code-agents/briefs/*.json`；
2. brief 也不存在 → 读 transcript 最近 N 条 + 工作区文件，生成临时摘要并标注“低置信恢复”；
3. 仍无法判断 → 返回 `TurnOutcome.needs_input`，只问一个问题：“要继续上次的哪个任务/文档？”并列出候选；
4. 任何降级都必须写入 `run_events`，便于事后排查。

---

## 6. 意图识别

### 6.1 主 agent 意图结构

```json
{
  "intent": "create | revise | review | implement | query | diagnose | validate_only | explain | handoff",
  "objective": "本轮要完成的具体目标",
  "mode": "new | continue | repair | retry",
  "disposition": "execute | clarify | answer | handoff | unsupported",
  "scope": {
    "domain": "...",
    "docPath": "...",
    "tableAssetIds": ["..."],
    "requirementIds": ["..."],
    "files": ["..."],
    "taskRef": "...",
    "timeRange": {}
  },
  "missingInputs": [],
  "clarifyingQuestion": "...",
  "handoff": { "targetAgentId": "...", "reason": "...", "artifactRefs": [] }
}
```

意图只负责：判定归属、选择模式、提取范围、检查必填、选择初始上下文，以及决定是否直接产生控制结果。**不改变已选定业务流程内部的硬编码状态机，也不能绕过审查/校验闸门。**

`disposition` 决定控制面走向：

- `execute`：进入当前 agent 的恢复或新建状态机；
- `clarify`：本轮信息不足，返回一个明确问题并等待用户回答；
- `answer`：只解释、查询定义或查看已有结论，不进入写入/交付流程；
- `handoff`：不属于当前 agent，返回结构化移交信封；
- `unsupported`：当前能力或后端接口不可用，明确说明缺口，不调用无关工具或编造结果。

意图识别必须发生在首次业务工具调用之前。可以由确定性代码解析显式引用，再由一次结构化模型调用补全；该调用不得执行任何业务工具、修改 A3 阶段或增加审查计数。识别失败时使用保守策略：有显式任务引用则按 `continue/reference` 处理，否则进入 `clarify`，不得猜测后直接写入。

### 6.2 子 agent 意图

子 agent 识别的是父 agent 的派发意图，输入必须包含：

- `dispatchIntent`：new / repair / review / implement / recheck；
- `objective`；
- 当前阶段；
- 产物路径与 hash；
- 本轮范围；
- 上次 issues / rejected；
- 允许修改的文件或允许使用的证据。

异常返回码：`E_STALE_ARTIFACT`、`E_MISSING_PLAN`、`NEEDS_CLARIFICATION`。子 agent 不得自行扩大范围或派发兄弟 agent。

### 6.3 澄清、移交与交互结束协议

现有 `finish` 只能在业务 `done` 后使用，不能用来表达“问了一个问题”或“只做解释”。因此在进入 Guard 主循环前增加统一的控制结果，必要时由宿主提供独立于 `CodedAgentResult.status` 的交互状态：

```text
TurnOutcome =
  | { outcome: "completed"; output; finalizedRunId }
  | { outcome: "needs_input"; question; pendingIntent; resumeToken }
  | { outcome: "answered"; answer; evidenceRefs }
  | { outcome: "handed_off"; handoff: HandoffEnvelope }
  | { outcome: "unsupported"; reason; missingCapability }
  | { outcome: "blocked"; errorCode; state; unresolvedIssues }
  | { outcome: "failed"; error }
  | { outcome: "cancelled" }
```

规则：

1. `needs_input / answered / handed_off / unsupported` 都是**本轮正常结束**，不是业务 `completed`，也不是 `blocked`；不得调用 `markFinalized`，不得写入 `done`，不得增加任何审查或修复计数。唯一例外是下条的 `validate_only`：它可返回带验证报告的 `completed`，但 `completed` 的含义是“本次验证任务完成”，同样不得写入交付流程的 `done`；
2. `needs_input` 保存 `pendingIntent`、已解析的 scope、候选和一个 `resumeToken`，但不保存“审查已通过”等业务结论。用户回答后以同一 token 恢复意图；若回答改变目标或产物范围，则重新识别意图并使旧 token 失效；
3. `answered` 可以引用已注入或经只读工具取得的证据；若需要实时数据，应先获得对应只读查询授权并执行，不能把未执行的查询描述为结果；
4. `handed_off` 至少包含 `fromAgentId/toAgentId/objective/scope/artifactRefs/sourceSessionId`。宿主创建目标 agent 的新 run；目标 agent 重新做意图识别和安全过滤。移交不等于跨级派发，也不继承原 agent 的阶段或审查计数；
5. `unsupported` 必须区分“能力未实现”“后端接口下线”“权限不足”和“暂时故障”。权限/故障不能被包装成永久不支持；可重试故障按 L0 失败策略处理；
6. 业务流程中途缺参或需求冲突时，由当前状态返回 `needs_input`，A3 保留原阶段和已完成事实，用户补充后从原阶段继续；这不是新增一个所有流程图都必须声明的 `clarify` 工具阶段；
7. `validate_only` 使用独立的验证运行模式：只允许只读加载与检查工具，结束时返回 `answered` 或 `{ outcome: "completed"; output: { kind: "validation-report", ... } }`，不得进入写入和交付 finalize，也不得调用 `markFinalized`；若用户随后要求修复，再创建 `repair` 意图并按产物失效规则进入修复阶段；
8. 所有控制结果都写入 A4/A5 审计，但只有真正完成业务 finalize 的 run 才能在 A3 写入 `done`。

---

## 7. 各主 Agent 的上下文构成

### 7.1 docs-agent

**固定初始上下文**

*当前文档已有资源*
- 路径、hash、是否新建；
- 九章结构与各章完整度；
- 已有指标、清洗规则、质检规则的编码与摘要；
- 第 8 章分层、目标表、来源映射、粒度、分区、调度依赖；
- 已生成 DDL 清单；
- 待确认问题、缺口、上次审查结论。

*与提问相关的业务资源*
- 相关业务域、主题、术语；
- 相关来源表、字段、注释；
- 已有指标口径；
- 相关本体实体/关系摘要；
- 已有目标表、DDL、受影响代码索引。

检索顺序：显式指定 → 当前文档已引用 → 问题关键词匹配 → 同业务域补充。
禁止像现有 `docs-discover-context` 那样默认拉取数百条域/术语/表/指标后全量交给模型。

*文档规范*
- 固定 9 章编号与标题；
- 指标 12 项必填；
- 清洗/质检规则必填字段；
- 第 8 章分层、来源映射、粒度、分区、调度依赖；
- 无清洗规则不得定稿；
- DDL 路径与代码头四字段；
- 服务端词表（单位、刷新、粒度、清洗动作、质检类型）。

**按阶段动态加载**

| 阶段 | 额外上下文 |
|---|---|
| 需求编写 | 相关表字段、术语、已有指标、固定大纲、上次问题 |
| 需求审查 | 待审批次章节、机械校验结果、指标来源字段、规则一致性 |
| 数据设计 | 已通过需求项、第 8 章现状、来源字段、目标表/DDL 现状 |
| 设计审查 | 需求→表/字段/指标映射、设计章节、DDL、上游依赖与环路 |
| 修复 | 仅问题相关章节 + 必要全文 + 文档 hash 校验 |

### 7.2 data-agent

**固定初始上下文（仅与问题相关）**
- 可访问数据源；
- 术语候选、指标、维度、口径；
- 相关表/视图/字段/类型/注释；
- 表间关联与 JOIN 键；
- 权限、敏感字段、行列限制摘要；
- 数据源、时间范围、最大行数。

**动态加载**：术语消歧 → 目标表 → 字段与关联路径 → SQL 校验错误 → 执行结果与警告。

> 现状提醒：`data-agent/tool/index.ts` 四个工具当前均返回 `E_*_OFFLINE`。落地本方案前必须恢复查询接口，否则意图识别后只能进入“能力不可用”分支，禁止编造资源。

### 7.3 onto-agent

**固定初始上下文**

*用户选择的建模表*
- 以选择集为硬边界；
- 表名、注释、表类型、业务域、表资产 ID；
- 被引用表目录；
- 已有实体引用。

*已有业务本体*
- 已发布本体：领域、实体类、属性、自然键、关系、证据、术语；
- 当前草稿模型：本轮合并对象；
- 两者差异（新增/修改/冲突）。

*建模规范*
- ModelSpec 结构；
- 实体类/本质/推导方式/属性角色/关系基数；
- 命名、自然键、来源字段 ID、关系证据、反向关系；
- 三阶段最小上下文规则；
- 覆盖检查（枚举列、时间列、地理列、身份归并、角色层级、派生关系）；
- 服务端动态词表。

**按 unit 动态加载**
- 实体阶段：仅表级信息；
- 属性阶段：仅当前实体与承载表字段；
- 关系阶段：全局实体索引 + 当前 unit 外键 + 表目录；
- 修复：仅 `issues` 对应片段。

约束：字段/约束/实体索引设上限，超限分页；完整模型不入 facts，只存引用、hash、计数、当前 unit。

### 7.4 code-agent

**固定初始上下文**

*需求台账（第 5～8 章）*

| 类型 | 需求项 |
|---|---|
| 指标 | 编码、名称、业务含义、口径、粒度、时间维度、过滤、来源、单位 |
| 清洗规则 | 编码、阶段、动作、目标、表达式、异常处理、优先级、生效版本 |
| 质检规则 | 类型、目标、严重级别、表达式、处理方式、负责人 |
| 设计 | 目标表、分层、字段、来源映射、粒度、分区、调度依赖、指标落位 |
| 交付 | DDL、SQL 层、作业、PlanReport、验收 |

每项状态：`implemented / partial / pending / stale / failed / blocked`。
- **已实现**：只给需求 ID、实现文件、校验状态、指纹；
- **待实现**：给完整口径、规则、来源映射、验收要求。

*现有代码地图*：路径、语言、分层、所属需求、`@upstream` 依赖、hash、最近校验状态。
*开发规范*：目录、代码头四字段、危险 SQL、表白名单、指标来源、JOIN 证据、上游环路、PlanReport/harness。
*相关资产*：发布版表字段、设计表、JOIN 键对证据、本轮相关已有实现。

**实现状态来源**
1. 默认 provider：文档需求项 + 工作区文件 + 计划 + 检查结果 + PlanReport 派生；
2. 平台 provider：若后端已有需求实现/交付映射，以服务端为准；
3. 禁止仅凭“文件存在”判定 implemented。

**动态加载**：本轮需求项 → 相关现有文件正文 → 上游接口/字段 → 最近检查问题 → 相关 JOIN 证据。

### 7.5 task-agent

- 任务引用、任务定义、实例状态、模式、时间范围；
- 引擎类型、诊断能力、预算；
- 已有 upstream/findings/证据/报告索引；
- 已否决假设、未知项、证据缺口；
- 诊断与报告规范。

初始不注入日志/指标/异常原文，由诊断子 agent 按需取证。

---

## 8. 子 Agent 上下文与状态流转

### 8.1 通用规则

1. 子 agent 每次派发新实例，不复用上次 `done`；
2. 跨派发只传结论骨架 + 产物指纹；
3. 声明式输入：`dispatchIntent`、范围、产物、上次问题、允许工具；
4. 失败必须带回 `issues / errors / gaps / requirements`；
5. 不允许子 agent 再派发兄弟 agent。

### 8.2 docs-agent

```text
intent
  ├─ 缺参 → TurnOutcome.needs_input → 用户补充后恢复 intent
  ├─ 越界 → TurnOutcome.handed_off
  ├─ 只解释/查看 → TurnOutcome.answered
  └─ 文档任务
       writing → req-review ──passed──▶ designing → design-review ──passed──▶ finalize
          ▲         │ failed              ▲            │ failed
          └─────────┘                     └────────────┘
                    repairsStarted ≥ limit 且再次失败 → blocked
```

分支：完整生成 / 只改需求 / 只做设计 / 只审查 / 提交需求。只审查使用 `validate_only` 运行模式并返回验证结果，不沿“审查通过 → 写入/交付 finalize”自动前进。

| 子 agent | 状态流转 | 关键约束 |
|---|---|---|
| req-writer | understand → collect → draft/write → ready → finalize | 修复必须读当前稿与 issues；finalize hash = 最新写入 |
| req-reviewer | understand → load-doc → mechanical-validate → semantic-review → ready → finalize | 只审不改；核对 docHash；issues 可执行 |
| data-designer | understand → load-requirements → design/update → ddl-write → ready → finalize | 需求可追溯；DDL 来自实际写入 |
| design-reviewer | understand → load-doc → validate-design → trace-requirements → ready → finalize | 覆盖、来源、粒度、分区、依赖、DDL 一致性 |

### 8.3 code-agent

```text
intent → intake → planning
                     ├─ 纯状态查询/explain → answer-only，不进入 finalize
                     ├─ 无待实现项且当前 hash 的有效验收证据齐全 → finalize(written=false)
                     ├─ 无待实现项但证据缺失/过期，或只校验/修复 → review
                     └─ 有实现项 → coding → app-design(可选) → review

review（同一 reviewGeneration 内）:
  必需检查未齐 → 停留 review，只允许执行尚未完成的检查
  必需检查齐全 → 确定性聚合一次:
       通过 → finalize
       sqls/ 或指标问题（ownerStage=coding）→ coding
       作业/PlanReport 问题（ownerStage=app-design）→ app-design
       文档需求缺失（ownerStage=intake 或需用户澄清）→ intake/clarify
       修复预算耗尽 → blocked
```

`planning` 完成条件：需求台账建立、范围明确、`plan.tables/metrics/requirementIds/steps/files` 已登记、是否需要 job/harness 已明确，并生成：

```text
reviewPlan = {
  reviewGeneration: number,          // 每次代码/计划修复后递增
  scopeHash: string,                 // 本轮全部待验文件 + 需求/计划的联合 hash
  requiredChecks: []                 // written=false 且零变更时可为空
    或 ["code-check"]
    或 ["code-check", "code-plan-validate"],
  planReportRequired: boolean,       // 在 planning 明确，不得到 review 临时根据文件是否存在决定
  noWorkBasis: "no-pending-requirements + current-valid-evidence" | null,
  requiredFiles: string[],
  ownerByIssueCode: Record<string, "coding" | "app-design" | "intake">
}
```

`review` 是聚合闸门，按以下规则执行：

1. 每完成一个检查，只写入该检查在当前 `reviewGeneration + scopeHash` 下的回执：`status / verdict / issuesRef / checkedHashes / completedAt`，阶段保持 `review`；任一检查通过都不得单独进入 `finalize`；
2. `requiredChecks` 全部有有效回执，且回执的 `scopeHash` 与当前工作区一致时，由代码中的纯函数 `aggregateCodeReview(reviewPlan, receipts)` 计算唯一结论；
3. 同一 `reviewGeneration + scopeHash` 只聚合、记账和推进一次。重复调用同一检查只更新审计记录，不增加审查轮次或修复次数；
4. 聚合失败时将 `failedReviews` 加 1；若 `repairsStarted < limit + recoveryRetryUsed`，进入 issue 的 `ownerStage`，并在实际进入修复时将 `repairsStarted` 加 1，否则 blocked。进入修复后递增 `reviewGeneration`、清空当前待办回执；旧回执保留在 A4，不覆盖历史；
5. 修复后重新进入 review，必须重新执行全部必需检查，不能只跑上次失败的一项；
6. `code-plan-validate` 为必需但报告缺失、损坏或结构不合法时，应返回“检查已完成、结论不通过”的结构化回执，issue 的 `ownerStage=app-design`；只有工具自身异常、后端不可用等才属于执行失败，不得记为检查通过；
7. `finalize` 的准入由 `requireFacts` 校验：当前 `scopeHash`、全部必需回执；`requiredChecks` 非空时还要求聚合 `passed=true` 且预算未异常。缺少任一项时留在或退回 `review`，而不是允许 finalize 后再补检查；
8. 若计划要求两个检查但其中一个因执行故障无法完成，应停留在 `review` 并按故障策略重试或阻断，不得把缺失回执视为通过；
9. 零待实现项且零文件变更时，不得调用要求 `files.min(1)` 的 `code-check`，也不得伪造空数组检查通过。此时由 `planning` 核对“无待实现需求 + 当前 hash 的有效验收证据”，生成 `noWorkBasis` 与 `requiredChecks=[]` 后才允许 `finalize(written=false)`；证据不足时进入 review，对实际存在的相关文件执行检查或回到 intake 重建台账。

| 子 agent | 状态流转 | 回退与完成条件 |
|---|---|---|
| sql-developer | understand → load-requirement → read-existing → write → self-check → ready → finalize | 失败进 repair；只写本轮文件；错误清零/仅允许 warning 才 ready |
| job-developer | understand → load-plan → read-existing → write → build/harness → plan-validate → self-check → ready → finalize | 构建失败回 write；计划问题按归属修复；PlanReport 未通过不得 ready |

两个子 agent 的输入必须含：各自需求项、已实现/待修改文件、上游接口、最近问题、相关 JOIN 证据。建议增加受白名单约束的代码读取工具。

### 8.4 onto-agent

```text
intent → load-existing-ontology
           ├─ entities.plan → entities.units（unit 循环：plan → context → fragment → merge）
           ├─ attributes.plan → attributes.units
           ├─ relations.plan → relations.units → check
           └─ 仅校验 → check
check ok=true → finalize；ok=false → 按 issue 定位阶段修复（同阶段≤2 次）→ 仍失败 blocked/带缺口结束
```

关键点：
1. `stage` 可决定入口，但属性/关系前必须校验模型具备必要实体；
2. `onto-stage-plan` 的 units 写入 facts，后续必须带同一 `stage + unitIndex`；
3. merge 后由代码推进 `unitIndex` 与模型 hash；
4. 完整模型只在内部传递，提示词给摘要/裁剪片段；
5. 复用优先：按 `entityCode`、`representedBy`、来源字段与语义判断同一概念。

### 8.5 data-agent

```text
intent
  ├─ 非问数/只解释 → TurnOutcome.answered 或 handed_off
  ├─ 能力不可用 → TurnOutcome.unsupported
  ├─ 缺参 → TurnOutcome.needs_input
  └─ query → resolve-context → plan-sql → validate-sql
                                       ├─ 校验失败 → plan-sql
                                       └─ 通过 → execute
execute:
  可修复错误 → plan-sql（≤2）
  权限/接口不可用 → unsupported/blocked
  成功 → finalize
```

`resolve-context` 只有术语、目标表、schema、权限都确定后才允许进入 SQL 规划。

### 8.6 task-agent

```text
intent/triage
  ├─ chat/只解释 → TurnOutcome.answered（若保留 task-finalize(chat)，它只是业务报告的一种，不得冒充所有 explain 的通用终态）
  ├─ 缺任务引用 → TurnOutcome.needs_input
  └─ diagnosis → resolve → capabilities
                   ├─ none → report/unsupported → finalize
                   ├─ SLOW → diagnose
                   └─ FAILED → preflight → diagnose

diagnose：
  按 taskType/engine/已有 findings 生成候选 diag-*
  每次派发记录 finding、证据、缺口、rejected
  覆盖不足且未超预算 → 继续候选
  达到覆盖条件 → review
review：
  通过 → report
  不足且未超回退 → diagnose 定向补证
  再失败 → report（显式保留 gaps）
report → save-report → finalize
```

| 类型 | 子 agent | 状态与约束 |
|---|---|---|
| 引擎诊断 | diag-spark/flink/doris/starrocks/clickhouse/hbase/kafka | understand → collect → analyze → ready → finalize；只输出证据支持的结论；不足输出 UNRESOLVED |
| 调度诊断 | diag-scheduler | 调度侧 rootCause 唯一出口，不改写引擎结论 |
| 上游取证 | diag-upstream | understand → resolve-upstream → finalize-facts；只出事实，不出 verdict |
| 证据复核 | diag-review | understand → aggregate-findings → check-evidence → ready → finalize；只出 passed/issues/gaps |

父状态记录：已执行引擎、结论类别/置信度、证据 ID、缺口、否决假设、同引擎是否可重试。

---

## 9. 上下文管理器接口与预算

上下文管理分两层，不能用一套通用策略覆盖所有 agent：

- **共享基础设施（唯一实现）**：账本/存储、`ContextSection` 清单、预算分配、截断顺序、hash、失效标记、提示词渲染外壳；
- **按 agent 定制的选择策略**：意图识别、初始上下文、阶段上下文、子 agent 历史筛选、派发输入构造。

`docs-agent` 与 `code-agent` 输入输出规模大、阶段语义不同、失效规则也不同，必须各自实现选择策略；共享层只提供原语，不替它们做业务取舍。data/task/onto 可以先复用默认策略，再按需增量覆盖。

```ts
interface AgentContextManager {
  id: string
  recognizeIntent?(input: unknown, facts: Record<string, unknown>): IntentResult
  buildInitialContext(intent: IntentResult): ContextBundle
  buildStageContext(state: string, facts: Record<string, unknown>): ContextBundle
  buildSubagentInput(params: BuildSubInputParams): Record<string, unknown>
  distill?(input: DistillInput): { instruction?: unknown; output?: unknown } | undefined
  select?(input: SelectInput): SubagentRunRecord[]
  render?(records: readonly SubagentRunRecord[]): string
}
```

`ContextBundle` 由共享层统一组装并应用预算；agent 策略只返回“候选项 + 选择理由”，不直接拼接最终提示词。

### 9.1 docs-agent 专属策略

| 层 | 选择内容 |
|---|---|
| 初始上下文 | 当前文档路径/hash/章节完整度、九章结构、已有指标/清洗/质检摘要、第 8 章分层与来源映射、DDL 清单、待确认问题、上次审查结论 |
| 写作阶段 | 相关表字段、术语、已有指标、固定大纲、上次 issues；按章节切片，不拉全量域/表 |
| 需求审查 | 待审批次章节、机械校验结果、指标来源字段、规则一致性；只留最新稿 |
| 数据设计 | 已通过需求项、第 8 章现状、来源字段、目标表/DDL 现状 |
| 设计审查 | 需求→表/字段/指标映射、设计章节、DDL、上游依赖与环路 |
| 修复 | 仅问题相关章节 + 必要全文 + 文档 hash 校验 |
| 子 agent 历史 | 稿件类每个子 agent 只留最新一条；审查类留最新 + 上一次；issues ≤8，大数组不入历史 |
| 派发输入 | `artifactPath / docHash / previousIssues / requirementSummary / designSummary / tables`，并按本轮阶段裁剪 |

### 9.2 code-agent 专属策略

| 层 | 选择内容 |
|---|---|
| 初始上下文 | 需求台账（第 5～8 章）、实现状态、代码地图（路径/分层/`@upstream`/hash/最近校验）、开发规范、发布版表字段/设计表/JOIN 证据 |
| intake | 文档指纹、需求项、旧实现只作候选，不直接判 implemented |
| planning | 本轮范围、`plan.tables/metrics/requirementIds/steps/files`、job/harness 需求、检查计划 |
| coding | 本轮需求项、相关现有文件正文、上游接口/字段、最近检查问题、JOIN 证据 |
| app-design | 计划、作业文件、PlanReport/harness、构建与计划校验问题 |
| review | 必需检查回执、聚合 issues、文件 hash、审查代数；不注入无关历史实现 |
| finalize | 文件清单、聚合 check/plan 结论、written、需求映射 |
| 子 agent 历史 | 同一需求项/文件只留最新检查结论；失败按 `ownerStage` 保留；旧实现只作参考 |
| 派发输入 | `docPath / docHash / domain / plan / metricCodes / files / expectedTables` + 本轮需求项、已实现/待修改文件、上游接口、最近问题、JOIN 证据 |

### 9.3 共享层职责

共享层只做以下事情，禁止把 docs/code 的业务判断写进共享代码：

1. 按 agent 策略返回的候选应用 L0 预算与截断顺序；
2. 生成 `ContextSection`（来源、条数、省略数、字符数、hash、warning）；
3. 统一渲染成提示词章节，保证 `issues/errors/gaps/requirements` 的保留优先级；
4. 产物 hash 变化时，通知 agent 策略标记旧审查/旧检查失效；
5. 记录 `ContextManifest`，便于回放“模型到底看到了什么”。

`ContextBundle` 每项都要带清单：

```ts
interface ContextSection {
  key: string
  sourceId: string
  required: boolean
  itemCount: number
  returnedCount: number
  omittedCount: number
  chars: number
  hash: string
  warnings: string[]
}
```

预算建议：

| 部分 | 占比 | 超限策略 |
|---|---|---|
| 系统提示与规范 | 20% | 规范摘要化 |
| 固定基线 | 30% | 只留索引/摘要 |
| 阶段资源 | 25% | 分页/按 unit |
| 历史与恢复 | 15% | 按分数/时间淘汰 |
| 工具 schema 与输出预留 | 10% | 不截断 |

选择规则：

1. 主 agent 留全局摘要，子 agent 只拿领域切片；
2. 历史相关性按文档 hash、需求 ID、文件路径、表/实体编码、问题编码、任务/引擎综合判断；
3. 文档稿件只留最新稿，审查留最新 + 上次；
4. 大结果落产物库，facts 只存摘要、路径、hash、计数；
5. 产物变更后旧审查/旧检查立即标记失效。

---

## 10. 落地顺序

1. **L0 契约与产物目录**：统一 `RunIdentity`、产物清单、清理策略、ContextManifest。
2. **SessionBrief + 恢复链路**：建表、写入点、候选检索、打分、指纹校验、状态重定基。
3. **意图识别**：五个主 agent 首次决策统一意图结构 + clarify/handoff。
4. **code-agent 专属上下文策略**：需求台账、代码地图、检查回执、子 agent `distill/select/buildInput`；解析第 5～8 章，建立实现状态 provider，补代码读取工具。
5. **docs-agent 专属上下文策略**：文档快照、章节切片、审查历史与子 agent 输入；按阶段加载，收紧 `ready → finalize`。
6. **onto-agent 已有本体与 unit 状态**：已发布/草稿区分、unitIndex、模型 hash、覆盖检查。
7. **data-agent 与 task-agent 分支收紧**：澄清、执行回退、候选引擎、覆盖度、定向补证。
8. **测试与轨迹验证**。

---

## 11. 测试与验收

必须覆盖：

| 场景 | 验收点 |
|---|---|
| 缺参 | 进入 clarify，不调用业务工具，不消耗审查次数 |
| 旧文档 | hash 不一致 → 审查结论作废，回到对应阶段 |
| 新 session 接续 | 正确选中 brief，标注来源，不恢复 done |
| 多候选 | ≥60 自动注入；30～59 要求确认；<30 忽略 |
| 跨用户/项目 | 候选为空，绝不注入 |
| 已删会话 | 墓碑过滤，不复活 |
| 已实现需求 | 不重复开发，只给引用 |
| 待实现规则 | 完整注入口径/表达式/验收 |
| 本体重复实体 | 复用而非新增 |
| unit 顺序 | 未合并完不得进下一阶段 |
| 审查上限 | 首次失败允许一次修复，第二次失败 blocked；同一 dispatch/检查重复回调不重复计数 |
| Fork 继承预算 | 相同 objectiveKey + budgetCycleKey 跨 session 合并计数；反复 Fork、文件修复 hash 变化均不能重置；blocked 后仅一次显式恢复重试 |
| code review 聚合 | 必需检查齐全后才聚合；任一单项通过不提前 finalize；同一 generation 只计一次失败；修复后全部检查重跑 |
| 零变更 code finalize | 无待实现项且有效证据齐全时允许 written=false，不调用空 files 的 code-check；证据不足不得伪造通过 |
| 业务校验失败 | 校验完成但 verdict=failed 可进入回退；网络/认证/协议失败不推进、不扣审查预算 |
| clarify / explain / handoff | 返回对应 TurnOutcome，不写 done、不消耗审查次数；用户补充后可恢复 pendingIntent |
| 诊断覆盖 | 候选引擎按覆盖度推进，缺口显式保留 |
| 上下文截断 | 关键 issues 不丢，清单记录省略项 |

---

## 12. 风险与处理

| 风险 | 处理 |
|---|---|
| 恢复接错会话 | 硬过滤 + 打分阈值 + 用户确认 + 指纹校验 |
| brief 与真实产物不一致 | 恢复前强制重算 hash，标记 stale |
| 旧结论污染新任务 | 只注入 ResumeBrief，不注入整段 transcript |
| 审查次数被继承放大 | 继承时预留一次余量，二次失败即 blocked |
| 本体上下文过大 | 按 unit 切片 + 分页 + 模型只存引用 |
| 存储故障 | 全部降级不阻断，告警一次，写 run_events |
| 版本号泄露 | `sanitizeForLlm` + brief 不含版本字段 + 测试断言 |
| 意图识别被模型“自由发挥” | 意图只选分支，状态机仍硬校验 |
| 实现状态误判 | 不使用“文件存在”作为唯一证据，必须结合校验/计划/报告 |
