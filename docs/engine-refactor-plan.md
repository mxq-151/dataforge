# Agent 引擎统一重构计划（AgentKit 不迁移版）

> 关联设计：`docs/engine-abstraction-design.md`
> 范围：把「UI 依赖 opencode 协议 + dsh 走 HTTP 桥」改为「统一 AgentEngine 接口 + 统一 sidecar 管理器 + 归一化网关」，支持一键切换 opencode / dsh。
> 明确不做：AgentKit（5 套 63 个工具、agent/command 预设）不迁移到 dsh。

---

## 0. 范围与已定决策

### 已定

1. **AgentKit 不迁移**。opencode 引擎继续原生加载 AgentKit；dsh 引擎只有通用工具（fs/bash/web/skill/goal/subagent）。
2. **删除协议桥**。`theia-ext/src/node/dsh/bridge.ts` 最终删除，dsh 由 `DshAdapter` 直接消费 ACP。
3. **内部契约是应用领域模型**，不是 opencode wire protocol。
4. **一键切换**只切引擎；不迁移旧会话上下文，不做跨引擎消息重放。
5. 数据面与控制面分离：数据 4096（归一化网关）、控制 4097（start/stop/switch/status）。

### AgentKit 不迁移带来的直接后果

| 功能 | opencode 模式 | dsh 模式 |
|---|---|---|
| 任务类型（req-doc / dw-dev / task-diag / analysis / ontology） | 保留 | 隐藏/禁用 |
| agent 预设（doc-orchestrator 等） | 保留 | 不使用 |
| command 模板 | 保留 | 隐藏 |
| 业务工具（`df_*`、`dw_*`、`tele_*` 等） | 保留 | 无，只有通用工具 |
| 结构化输出（本体建模） | 保留 | 不可用，本体建模强制 opencode |

UI 需要按 `EngineCapabilities` 隐藏入口，而不是在 dsh 模式下假装可用。

---

## 1. 目标目录结构

```text
theia-ext/src/common/agent/
  domain.ts              # AgentSession / Message / Part / Event / Permission
  engine.ts              # AgentEngine 接口 + EngineCapabilities
  protocol.ts            # 网关请求/响应/SSE 帧的共享类型

theia-ext/src/node/agent/
  supervisor.ts          # 通用 SidecarSupervisor
  store.ts               # TranscriptStore（会话 + 消息持久化）
  event-bus.ts           # seq 环形缓冲、断线续传
  service.ts             # AgentService：引擎注册、切换、会话映射、事件分发
  gateway.ts             # 归一化 HTTP + SSE（127.0.0.1:4096）
  adapters/
    opencode.ts          # OpencodeAdapter（服务端消费 opencode REST+SSE）
    dsh.ts               # DshAdapter（直接消费 ACP，复用 acp-client）
  engines/
    opencode-spec.ts     # 启动命令/环境/AgentKit 物化/就绪 http
    dsh-spec.ts          # 启动命令/DSH_HOME/profile/就绪 handshake
  __tests__/
    contract.spec.ts     # 两个适配器共用契约测试
    supervisor.spec.ts
    gateway.spec.ts

theia-ext/src/browser/dataforge/agent/
  client.ts              # AgentClient：fetch + SSE + Last-Event-ID
  hooks/
    useAgentBackend.tsx
    useAgentChat.ts
    useAgentSessions.ts
    useAgentEvents.ts
    useAgentPermission.ts
    useAgentModels.ts
  projection.ts          # 领域模型 → 现有 UI 的 MessageEntry/Part 视图模型
```

保留但最终删除：

- `src/node/dsh/bridge.ts`（P6 删除）
- `src/node/dsh-manager.ts`（逻辑拆到 `engines/dsh-spec.ts` 后删除）
- `src/node/opencode-manager.ts`（逻辑拆到 `engines/opencode-spec.ts` 后删除）
- `src/browser/dataforge/hooks/opencode/**`（P4 替换，P6 删除）
- `@opencode-ai/sdk` 浏览器端直接依赖（P6 移除；opencode 适配器在 Node 侧仍可用其 HTTP 形状，但不要求 SDK）

---

## 2. 阶段计划

### P0 — 契约与骨架（S/M）

**交付**

- `common/agent/domain.ts`：`AgentSession/AgentMessage/AgentPart/AgentEvent/PermissionRequest/QuestionRequest`。
- `common/agent/engine.ts`：`AgentEngine`、`EngineCapabilities`、`EngineStatus`。
- `node/agent/supervisor.ts`：spawn/env/readiness/restart/logs/stop，支持 `http` 与 `handshake` 两种就绪策略。
- `node/agent/store.ts`：会话 + transcript 落盘（JSON，原子写；后续可换 SQLite）。
- `node/agent/event-bus.ts`：单调 `seq`、环形缓冲、`Last-Event-ID` 补发。
- 单测：supervisor 的启动/就绪超时/异常退出/主动停止不重启/日志脱敏。

**验收**

- 现有应用行为不变（不接线）。
- `npm run build --prefix theia-ext`、`npm test --prefix theia-ext` 通过。

**风险**

- 领域模型字段如果一次定太多，后续适配会反复改。原则：只保留 UI 真正消费的字段，其余放 `metadata`。

---

### P1 — DshAdapter（M/L）

**交付**

- `adapters/dsh.ts`：
  - 复用 `node/dsh/acp-client.ts`，直接消费 `session/update`。
  - 实现 `createSession/list/get/delete/getMessages/prompt/interrupt/respondPermission`。
  - 事件映射：`agent_message_chunk→part.delta(text)`、`agent_thought_chunk→part.delta(reasoning)`、`tool_call/tool_call_update→part.updated`、`usage_update→step`。
  - `setModel`：调用 ACP `session/set_config_option`（当前桥接没接，这里补上）。
  - capability：`questions=false, subagents=false, todos=false, revert=false, compact=false, agentPresets=false, commands=false, modelSwitch=true`。
- `engines/dsh-spec.ts`：把 `dsh-manager.ts` 的启动解析、profile/patch 生成、env 注入、handshake 就绪迁移过来。
- 删除对 `bridge.ts` 的依赖；DshAdapter 不监听任何端口。

**验收**

- 契约测试（mock ACP）覆盖：建会话、流式文本、工具、审批、取消、错误。
- 真实 dsh + mock model 冒烟：文本流、工具调用、目录隔离。
- 不再需要 `dsh/bridge.ts` 即可完成一轮对话。

**风险**

- ACP 只有 committed chunk，没有 token delta；UI 的逐字效果会变成块级。可接受，但需要在 projection 里保持“增量累积”语义。
- dsh 无 revert/compact/questions：capability 必须显式 false，不能静默假装。

---

### P2 — OpencodeAdapter（M/L）

**交付**

- `adapters/opencode.ts`：
  - 通过 supervisor 启动 `opencode serve`，Node 侧用 `fetch` 消费 REST + SSE。
  - 映射 opencode 事件到领域事件；保留 AgentKit 相关的 `agent/command/todo/subagent/revert/file review` 能力。
  - capability：`questions=true, subagents=true, todos=true, revert=true, compact=true, agentPresets=true, commands=true, modelSwitch=true`。
- `engines/opencode-spec.ts`：迁移 `opencode-manager.ts` 的二进制解析、`OPENCODE_CONFIG_CONTENT`、AgentKit 物化、`/health` 就绪。
- 会话目录：继续用逻辑会话 → `x-opencode-directory`。

**验收**

- 同一套契约测试对 OpencodeAdapter 通过。
- 开发助手在 opencode 模式下行为与现在一致（AgentKit、任务类型、文件审查、todo）。

**风险**

- opencode 的 subagent/children、file patch、retry 事件是它的强项，映射要完整，否则迁移后 UI 退化。此阶段保留旧链路作为对照。

---

### P3 — AgentService + 归一化网关（M）

**交付**

- `service.ts`：
  - active engine registry（同一时刻一个 active；可选保留旧引擎只读）。
  - 逻辑会话注册表：`logicalId ↔ {engine, engineSessionId}`，持久化。
  - transcript 写入（流式 200ms 合并，完成/错误强制 flush）。
  - `switchEngine(engine, config)`：单飞、失败回滚、事件通知。
- `gateway.ts`：`/agent/engine`、`/agent/sessions*`、`/agent/events`（SSE + `Last-Event-ID`）、权限/提问回复；token + Origin 校验。
- `dataforge-backend-module.ts`：控制面 4097 的 start/stop 改为委托 AgentService；旧 `/agent/start` 保留为兼容别名。

**过渡端口策略**

- 新网关先监听 **4098**，旧桥继续 4096，避免迁移期冲突。
- 前端新增 `agentGatewayUrl`（默认 4098）。
- P6 把网关切到 4096，删除旧桥。

**验收**

- curl E2E：创建会话 → prompt → SSE 收到 delta/tool/idle → 历史可读。
- 两个引擎都能被 AgentService 启动/停止；切换失败能回滚。

---

### P4 — 前端 Client 与 Hooks 迁移（L）

**目标**：浏览器不再直接依赖 opencode SDK；组件层尽量不动。

**交付**

- `browser/.../agent/client.ts`：类型化 `AgentClient`，封装 REST + SSE、重连、`Last-Event-ID`。
- `projection.ts`：领域模型 → 现有 `MessageEntry/Part` 视图模型（字段名保持 `sessionID/time.created/tokens.cache.read` 等），让 `components/ai/*` 零改动。
- 新 hooks：
  - `useAgentBackend`（替代 `useOpencodeBackend`）
  - `useAgentSessions`（替代 `useOpencodeSessions`）
  - `useAgentEvents`（替代 1071 行的 `useOpencodeEvents`，核心是事件名映射 + delta 累积 + busy/retry）
  - `useAgentChat`（替代 `useOpencodeChat`）
  - `useAgentPermission` / `useAgentModels`
- 保留 `OpencodeClientBackend` 作为**视图模型契约**（暂不改名），内部实现换成 `AgentClient`；P6 再重命名 `AgentChatBackend`。
- 模块级开关：`dataforge_agent_unified`（默认关）。先切 **数据探索**，验证后切 **开发助手**。
- 调度诊断、本体建模：本体建模依赖结构化输出，dsh 不可用，保持 opencode-only；诊断按 capability 决定是否可用。

**验收**

- 数据探索：新建会话、流式对话、目录隔离、历史会话、中断。
- 开发助手：opencode 模式下 AgentKit 任务/命令/文件审查/todo 与现在一致；dsh 模式下隐藏任务类型与命令入口。
- 模型下拉：切换后 `setModel` 真正生效（两个引擎都验证）。
- 浏览器 bundle 中不再 import `@opencode-ai/sdk/v2/client`。

**风险**

- `useOpencodeEvents` 的边界逻辑（内部 user 消息过滤、delta 合并、reconnect 恢复）最容易回归。策略：先写 projection + 新 hook 单测，再逐模块切换；旧 hook 保留到 P6。

---

### P5 — 设置页与一键切换（S/M）

**交付**

- 设置页新增「Agent 引擎」：opencode / dsh，各自高级配置（opencode bin、dsh app/bin/home/profile）。
- 切换流程：确认 → 调 `/agent/engine` → loading → 成功重连 SSE/刷新会话；失败回滚并 toast 展示真实错误。
- 能力驱动的 UI 降级：
  - dsh：隐藏任务类型、命令、todo、文件审查、压缩、提问入口；
  - opencode：全部保留。
- 旧会话标记：非 active engine 的会话显示「只读 · 由 opencode 创建」，提供「在当前引擎新建分支」。

**验收**

- 不改代码、只改设置即可 opencode ↔ dsh 切换。
- 切换后新会话走新引擎；旧会话可读；不会串事件/串目录。
- 切换失败后仍停留在原引擎且可继续对话。

---

### P6 — 清理与加固（S）

**交付**

- 删除 `dsh/bridge.ts`、`dsh-manager.ts`、`opencode-manager.ts`、旧 `hooks/opencode/**`。
- 网关从 4098 切到 4096；`agentGatewayUrl` 默认值更新。
- 移除浏览器端 `@opencode-ai/sdk` 依赖（Node 侧若 OpencodeAdapter 使用 SDK/HTTP，则保留在 dependencies 但仅后端 import）。
- 更新 README、设计文档、故障排查。
- 全量测试 + 真实双引擎冒烟。

**验收（DoD）**

- `npm run lint` 0 error；`npm run build --prefix theia-ext`；`npm test --prefix theia-ext` 全绿；`npm run test:agentkit` 全绿。
- 仓库内不存在 `dsh/bridge.ts`，浏览器端无 `@opencode-ai/sdk` import。
- 设置页一键切换成功；两个引擎各完成一轮真实对话。

---

## 3. 前端兼容策略（关键）

不直接重写 `components/ai/*`。做法：

1. 新 hooks 产出与现有 `OpencodeClientBackend` **同形状**的视图模型；
2. `projection.ts` 负责字段映射：
   - `AgentMessage.sessionId → info.sessionID`
   - `createdAt → time.created`
   - `AgentPart.tool → part.type='tool' + state.status`
   - `tokens.cacheRead → tokens.cache.read`
3. 组件、样式、时间线、审批弹窗全部复用；
4. P6 再把 `OpencodeClientBackend` 重命名为 `AgentChatBackend`，彻底去掉 opencode 词汇。

这样 P4 的风险被限制在「事件 → 视图模型」一层，而不是 40+ 个 UI 文件。

---

## 4. 能力矩阵（进入 EngineCapabilities）

| capability | opencode | dsh | UI 行为 |
|---|---|---|---|
| agentPresets | true | false | dsh 隐藏任务类型 |
| commands | true | false | dsh 隐藏命令入口 |
| questions | true | false | dsh 隐藏提问弹窗 |
| todos | true | false | dsh 隐藏 TodoDock |
| subagents | true | false | dsh 不展示子代理内联卡片 |
| fileReview | true | false | dsh 不展示变更审批 |
| revert | true | false | dsh 隐藏回退 |
| compact | true | false | dsh 隐藏手动压缩 |
| modelSwitch | true | true | 都显示模型下拉 |
| structuredOutput | true | false | 本体建模强制 opencode |

---

## 5. 测试计划

1. **契约测试**：`contract.spec.ts` 参数化两个适配器，覆盖建会话/流式/工具/审批/取消/错误/模型切换。
2. **Supervisor**：并发 start 单飞、就绪超时、异常退出退避重启、主动 stop 不重启、日志脱敏。
3. **Gateway**：SSE seq 单调、`Last-Event-ID` 补发、快照兜底、token/Origin。
4. **切换**：成功、失败回滚、旧会话只读、transcript 不丢。
5. **前端 projection**：领域事件 → 视图模型快照测试（固定输入输出）。
6. **真实冒烟**：opencode（mock/真实二进制）、dsh（mock model），各跑一轮带工具调用的对话。

---

## 6. 风险与回滚

| 风险 | 缓解 | 回滚 |
|---|---|---|
| 事件映射遗漏导致 UI 回归 | 契约测试 + 模块级开关 + 旧 hook 保留 | 关闭 `dataforge_agent_unified` |
| dsh 能力缺口造成“假装支持” | capabilities 显式 false + UI 隐藏 | 切回 opencode |
| 迁移期端口冲突 | 新网关先用 4098，旧桥 4096 | 改配置即可 |
| transcript 写盘影响流式性能 | 200ms 合并 + 完成 flush | 关闭持久化开关 |
| 旧会话跨引擎不可继续 | 只读 + 新建分支 | 切回原引擎 |

每个阶段独立 commit，P6 前旧链路始终可用。

---

## 7. 工作量与顺序

| 阶段 | 规模 | 依赖 |
|---|---|---|
| P0 契约/骨架 | S/M | — |
| P1 DshAdapter | M/L | P0 |
| P1.5 原生业务工具插件（qa/ontology + 门禁） | M | P1 |
| P2 OpencodeAdapter | M/L | P0 |
| P3 AgentService + 网关 | M | P1/P2 |
| P4 前端 hooks | L | P3 |
| P5 设置与切换 | S/M | P4 |
| P6 清理 | S | P5 |

建议顺序：P0 → P1 → P2 → P3 → P4（先数据探索）→ P5 → P6。P1/P2 可以并行，但 P3 必须等两个适配器都过契约测试。

---

## 8. dsh 模式下的任务引导：Task Profile

### 8.1 核心思路

opencode 的任务类型 = 切 agent + 切工具 + 切系统提示；dsh 只有一个 root agent，所以只保留后两者：

```
任务类型（UI 选择）
  → TaskProfile（角色 / 工作流 / 输出契约 / 上下文需求）
  → 注入 dsh 的 systemPrompt.section + PromptContext
  → 模型按简报执行
```

任务类型不再改变“谁是 agent”，而是改变“这次任务的说明书”。

### 8.2 TaskProfile 定义

```ts
export type TaskProfileId = 'req-doc' | 'dw-dev' | 'diag' | 'analysis' | 'qa' | 'ontology' | 'generic';

export interface TaskProfile {
  id: TaskProfileId;
  label: string;
  /** 角色、目标、步骤、约束 */
  systemPrompt: string;
  /** 必须产出的章节/字段/文件，用于 turn-stopping 校验 */
  outputContract?: string;
  /** 需要注入的只读上下文：ontology / db-schema / requirement-doc / metric-defs */
  contextProviders?: string[];
  /** 该任务依赖的引擎能力；缺失则降级或禁用 */
  requires?: Array<'tools' | 'structuredOutput' | 'sqlExecution' | 'ontologyWriteback' | 'telemetryApi'>;
  /** 模块默认任务 */
  defaultForModules?: string[];
}
```

内置映射：

| 任务 | dsh 支持度 | 说明 |
|---|---|---|
| `req-doc` | 降级 | 生成 9 章需求文档到工作区；不 snapshot 本体、不写回 |
| `dw-dev` | 降级 | 读需求文档，产出 DDL/SQL/代码；不 contract/check/writeback |
| `diag` | 降级/不支持 | 只能基于用户粘贴的现象/日志分析；不能调 telemetry API |
| `analysis` | 降级 | 生成 SQL + 解释；不能执行/校验（可注入只读表结构） |
| `qa` | 不支持 | 依赖口径解析 + SQL 执行 |
| `ontology` | 不支持 | 依赖结构化输出 + 本体写回 |
| `generic` | 支持 | 通用对话/编码 |

UI 的任务下拉保留，但每项带状态徽标：`支持 / 降级 / 需 opencode`。降级任务选中后显示一行说明，例如「当前引擎只生成文档，不写回本体」。

### 8.3 注入机制

新增 dsh 插件 `dataforge-task-context`（不是 AgentKit 工具迁移，只是提示与上下文）：

```js
export const name = 'dataforge-task-context'
export const inject = ['systemPrompt']
export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'dataforge:task',
    order: 2900,
    text: () => readTaskBrief(),          // 每会话稳定的角色/流程/输出契约
  })
  ctx.systemPrompt.context({
    name: 'dataforge:facts',
    order: 300,
    interpolate: false,
    text: () => readDynamicContext(),     // 表结构、指标口径等易变事实
  })
}
```

`DshAdapter.prompt()` 在发送前把简报写到 `$DSH_HOME/dataforge-tasks/<acpSessionId>.json`（原子写），插件在组装 system prompt 时读取。

- 角色/流程放 `systemPrompt.section`：同一会话稳定，命中 prompt cache。
- 易变事实放 `PromptContext`：每轮刷新，不击穿缓存。
- 任务切换（同一会话换任务）默认**新建会话**；必须原地切换时，插件通过 `agent/pre-step` 返回 `startsRequestSeries: true`，强制重写 system prompt。

### 8.4 路由

`AgentService.resolveTask(moduleId, taskType, text)`：

1. 用户显式选了任务 → 用该 TaskProfile；
2. 没选 → 模块默认（开发助手 `dw-dev`，数据探索 `analysis`）；
3. 命中寒暄/元问题（复用现有 `taskInputRouting.isMetaChat`）→ `generic`；
4. 其余按模块默认。

opencode 模式下，同一套 TaskProfile 继续映射到 `command + agent`，所以 UI 不需要两套逻辑；差异只在适配器内部。

### 8.5 命令模板

opencode 的 command（`write-req`、`dw-build`、`diag-task`、`ana-analyze`、`qa-ask`）在 dsh 模式下变成**简报展开**：

```
write-req + "Olist 交易域"
  → TaskProfile(req-doc) + arguments = "Olist 交易域"
  → 首条 prompt 的简报中说明：先盘点可用表，按 9 章输出到 requirement-docs/...
```

命令的“模板 + 参数”语义保留，只是不再调用 AgentKit。发送前校验（产物文件存在、业务名校验）仍可复用。

### 8.6 没有工具时如何仍然有用

适配器可以注入**只读上下文**，这不是 AgentKit 迁移：

- `analysis`：从 DataForge 后端拉库表清单/字段，注入 PromptContext，模型能写出贴合真实表的 SQL；
- `req-doc`：注入数据源、已有表、已有指标，模型能生成有依据的文档；
- `dw-dev`：读工作区里的需求文档，注入其内容，模型按文档生成 DDL/代码；
- `diag`：注入用户粘贴的日志/现象，模型做归因分析。

写入类副作用（本体草稿、调度提交、SQL 执行）在 dsh 模式下明确不支持，UI 用降级提示，不假装成功。

### 8.7 输出契约校验

`dataforge-task-guard` 插件在 `agent/turn-stopping` 检查 `outputContract`（例如需求文档必须包含 9 章），缺章节就 `agent.steer` 补写。这是任务级约束，不依赖 AgentKit 工具。

### 8.8 结论

- 任务类型保留，但语义从「切 agent」改成「切任务简报」。
- 能纯文本完成的任务（req-doc 文档、dw-dev 代码、analysis SQL）在 dsh 下可用，只是不写回业务系统。
- 强依赖工具/结构化输出的任务（qa、ontology、diag 实时接口）标为不支持，引导切回 opencode。

---

## 9. 问数与本体建模：原生 Cordis 工具方案（不走 MCP）

### 9.1 决策

- **不使用 MCP**。
- 用 dsh 原生 Cordis 插件 + `defineTool` 实现业务工具，复用 `agentkit/qa/lib`、`agentkit/req-doc/lib` 里已有的后端客户端与业务函数。
- 不额外起 MCP server 进程，不引入协议层。

理由：

| 维度 | 原生 Cordis 工具 | MCP server（已否决） |
|---|---|---|
| 进程数 | 与 dsh 同进程，无额外进程 | 每个 server 一个进程 |
| 协议开销 | 直接函数调用 | JSON-RPC + 发现 + 序列化 |
| 事件钩子 | 可直接用 `tools/pre-execute`、`agent/turn-stopping` | 无法拦截 dsh 内部事件 |
| 复用现有代码 | 直接 import `agentkit/*/lib` | 需要再包一层协议 |
| 跨引擎复用 | 仅 dsh | 可给 opencode 复用 |

代价：这些工具只服务 dsh，opencode 继续用 AgentKit；凭据与 agent 同进程，安全靠工具实现约束。

### 9.2 单 Profile + 任务级工具门禁（推荐）

**不按工作空间切 Profile**，原因是 `--profile` 是进程级参数，切一次要多启一个 dsh 进程；在只有 6-8 个业务工具的情况下不划算。

```
$DSH_HOME/profiles/dataforge
  bundles: @deepseek-ai/dsh-base + @deepseek-ai/dsh-acp-app
  plugins:
    dataforge-task-context    # systemPrompt.section + PromptContext
    dataforge-tools           # qa / ontology 工具
    dataforge-task-guard      # 工具白名单 + 输出契约
```

- **一个 Profile** 承载全部工具；不启多进程、不增加首启时间。
- **TaskProfile** 决定这轮任务；`dataforge-task-guard` 在 `tools/pre-execute` 按当前任务做工具白名单：
  - `qa`：只允许 `df_qa_*`；
  - `ontology`：只允许 `df_ontology_*`；
  - `dw`：只允许通用 fs/bash/skill + 可选 `df_dw_*`；
  - `generic`：只允许通用工具。
- 工作空间只影响默认 TaskProfile，不影响 Profile。
- 未来工具面膨胀到几十个、或需要独立重启时，再拆 Profile。

### 9.3 插件与工具清单

```text
dsh-kit/dataforge-tools/            # 源码（esbuild 打包）
  index.mjs                         # name/inject/apply，装配工具 + 门禁
  tools/qa-scope.mjs                # df_qa_scope
  tools/qa-metrics.mjs              # df_qa_metrics
  tools/qa-sql.mjs                  # df_qa_sql（只读）
  tools/ontology-snapshot.mjs       # df_ontology_snapshot
  tools/ontology-validate.mjs       # df_ontology_validate
  tools/ontology-submit.mjs         # df_submit_ontology_spec
  tools/ontology-push.mjs           # df_push_drafts
  guard/task-policy.mjs             # 工具白名单 + 输出契约
  lib/http.mjs                      # 复用 agentkit/*/lib 的 HTTP 客户端
  lib/task-context.mjs              # 读写 $DSH_HOME/dataforge-tasks
```

实现约定：

- 用 `defineTool` 注册，参数 DSL 逐属性 `required: true`；`output.schema` 用标准 JSON Schema（`required: [...]`）。
- 业务逻辑不要重写：`df_qa_sql` 复用 `agentkit/qa/lib/sql` 的只读校验与执行客户端，`df_push_drafts` 复用 `agentkit/req-doc/lib` 的草稿写回与回滚逻辑。
- 工具壳只负责：参数校验、调用 lib、把结果转成模型可读文本/JSON、写审计日志。

### 9.4 结构化输出替代方案

ACP 没有 `prompt.format = json_schema`，用工具提交：

1. `df_submit_ontology_spec` 的入参就是完整 JSON Schema（Metric/Cleaning/Quality/OpenQuestion）。
2. 工具内部做 schema 校验；失败返回 `is_error` 和具体字段路径。
3. `dataforge-task-guard` 在 `agent/turn-stopping` 检查“本轮是否成功提交过 spec”；未提交就 `agent.steer` 补做。
4. `df_push_drafts` 只写草稿，不 approve/publish；失败写 `rollback-required.json`。

这一套在 `dsh-test/reqdoc` 已经验证过，可靠性不比 `info.structured` 差。

### 9.5 SQL 与写回安全（必须在工具内强制）

- `df_qa_sql`：只允许 `SELECT`/`WITH`；拒绝多语句、DDL/DML；数据源白名单；行数与超时上限；结果截断。
- `df_push_drafts`：只写 draft；禁止 approve/publish；记录 assetId + contentHash；失败逐条回滚，回滚不了写 `rollback-required.json`。
- 审计：`$DSH_HOME/logs/df-tools.jsonl`，记录工具名、入参摘要、结果、耗时；不记录 token。
- 凭据：沿用 `DATAFORGE_AUTH_TOKEN` / `DATAFORGE_API_HOST` 环境变量；工具内不做二次透传。

### 9.6 打包与加载

- 源码放 `dsh-kit/`，用 esbuild 打成单文件 `.mjs`，`@deepseek-ai/dsh-tools` 设为 external。
- 构建产物放 `resources/dsh-plugins/dataforge-tools/`。
- 启动时 `ensureProfile` 把产物复制到 `$DSH_HOME/profiles/dataforge/plugins/dataforge-tools/`：dsh 只有从 profile 目录内才能解析裸包名 `@deepseek-ai/dsh-tools`（reqdoc 验证过的坑）。
- `--patch` 用 `insert` 挂载插件；插件目录带 `package.json`（`type: module`）。
- 单测：工具函数直接测；插件装配用 mock `ctx`；端到端用 `dsh-test/validation` 的 mock model。

### 9.7 工作空间与任务解析

- 工作空间不再决定 Profile，只决定默认 TaskProfile。
- 优先级：会话显式任务 > 工作区映射（`~/.dataforge/workspaces.json` 的 `task` 字段）> 模块默认（开发助手 `dw`、数据探索 `analysis`）。
- 同一会话换任务：默认新建会话；TaskProfile 变更需要重写 system prompt，新建比原地切换更稳定。

### 9.8 结论

- 无 MCP、无额外进程、无 Profile 池。
- 问数/本体建模在 dsh 下真正可用；需求编写/数仓开发降级可用；问数 SQL 与本体写回有强制边界。
- 代价：这些工具只服务 dsh；token 在 agent 进程内，安全依赖工具实现与审计，而不是进程隔离。
- 建议纳入 **P1.5**：在 DshAdapter 跑通后、前端迁移前完成，这样 P4 切到 dsh 时任务不是空壳。

---

## 10. 落地进度（2026-12-04）

| 阶段 | 状态 | 产物 |
|---|---|---|
| P0 契约/骨架 | 完成 | `src/common/agent/{domain,engine,tasks}.ts`、`src/node/agent/{supervisor,store,event-bus}.ts`、`test/agent-core.test.ts` |
| P1 DshAdapter | 完成 | `src/node/agent/adapters/dsh.ts`、`src/node/agent/engines/dsh-spec.ts`、`test/agent-dsh-adapter.test.ts`；真实 dsh 冒烟通过 |
| P1.5 原生工具插件 | 完成（QA 闭环验证） | `dsh-kit/dataforge-tools/`、`scripts/build-dsh-plugins.mjs`；真实 dsh 调 `df_qa_scope` 访问 mock 后端通过 |
| P2 OpencodeAdapter | 完成（契约测试） | `src/node/agent/adapters/opencode.ts`、`src/node/agent/engines/opencode-spec.ts`、`test/agent-opencode-adapter.test.ts` |
| P3 AgentService + 网关 | 完成 | `src/node/agent/{service,gateway,backend}.ts`、`test/agent-service.test.ts`；网关 4098 已挂到后端 |
| P4 前端 hooks | 开发助手 + 数据探索已切 | `browser/dataforge/agent/{client,projection,taskRouting,useAgentChatClient,useAgentExploreClient}.ts`；开发助手用 `useAgentChatClient`（固定目录 + 任务简报映射），数据探索用 `useAgentExploreClient`（会话=独立目录）；诊断/本体建模仍走旧 4096 链路 |
| P5 设置与切换 | 未开始 | — |
| P6 清理 | 未开始 | — |

说明：

- 开发助手与数据探索已走新链路（4098）；诊断、本体建模仍走 `dsh-manager + bridge`（4096）。P3 的 4098 网关随后端启动，只有调用 `/agent/engine` 才拉起引擎。
- 登录后不再强制拉起旧 sidecar（`startOpencodeAfterLogin` 已移除）：旧链路只剩按需启动，登录少一次 2-5 秒等待和一个多余 dsh 进程。
- P2 用 mock opencode 做契约测试，尚未对真实 opencode 二进制跑冒烟。
- P1.5 的 QA 三个工具已真实跑通；本体建模四个工具已注册并通过插件加载，但尚未对真实后端做端到端写回验证。
- 插件构建已加入 `prebuild`：`npm run build:dsh-plugins`。

补充（开发助手切换后）：

- 模型切换：`DshAdapter.prompt()` 发现请求模型与当前会话不同时调用 ACP `session/set_config_option`，provider 经 `toDshProvider()` 归一化（`deepseek` → `deepseek-official`）。UI 的模型下拉因此真实生效，不再只是写消息元数据。
- 能力声明：`OpencodeClientBackend.capabilities`（compress / rollback / fileReview / todo / question）。dsh 全部为 false；AIPanel 据此禁用压缩按钮、回退只回填输入，避免「点了没反应」。
