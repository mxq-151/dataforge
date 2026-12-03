# 统一 Agent 引擎接口与 Sidecar 管理器设计

> 目标：opencode / dsh 通过同一套接口接入，换引擎只改一个配置项；删除「伪装成 opencode 的 HTTP 桥」。

---

## 1. 目标与非目标

### 目标

1. 前端只依赖一套**引擎无关**的会话 / 消息 / 事件模型，不再 import `@opencode-ai/sdk` 的类型。
2. opencode 与 dsh 各自实现同一个 `AgentEngine` 接口，切换引擎 = 改 `engine` 配置并重启对应 sidecar。
3. 一个通用的 `SidecarSupervisor` 统一负责进程启动、就绪探测、健康检查、异常重启、日志与停止。
4. 会话记录（transcript）由应用自己持久化，成为唯一事实源；引擎侧会话只是实现细节。

### 非目标

- 不追求两个引擎能力完全一致。差异用 `capabilities` 显式表达，UI 按能力降级。
- 不在本期迁移 AgentKit 工具（`@opencode-ai/plugin` → dsh plugin）——单独议题。

---

## 2. 现状与问题

当前链路：

```
UI（依赖 @opencode-ai/sdk 的 Message/Part/Event 类型）
  → 127.0.0.1:4096（opencode v2 REST + SSE 形状）
  → dsh/bridge.ts（把 ACP 翻译成 opencode 形状）
  → dsh --profile acp（stdio JSON-RPC）
```

问题不在「有翻译」——任何两个协议之间都必须翻译。问题在于**翻译发生在错误的层**：

- 内部契约被定成了 opencode 的 wire protocol，dsh 适配器必须持续「扮演 opencode」。
- opencode 协议升级会反向影响 dsh 适配器与 UI。
- 两个引擎的语义差异（子代理、todo、revert、审批）被硬塞进 opencode 语义，丢失表达力。
- UI 与 opencode SDK 深度耦合，换引擎等于换掉半个前端。

**核心判断：内部契约必须是应用自己的 Agent 领域模型，而不是任何一个引擎的协议。**

「适配器」和「桥」的区别：

| | 桥（现状） | 适配器（目标） |
|---|---|---|
| 对外身份 | 伪装成 opencode 服务 | 实现应用自己的 `AgentEngine` |
| 契约归属 | opencode 协议 | 本应用领域模型 |
| UI 依赖 | opencode SDK 类型 | `AgentSession/Message/Part/Event` |
| 引擎差异 | 被压平/丢失 | 用 capabilities 显式表达 |
| 测试 | 只能端到端 | 可对两个适配器跑同一套契约测试 |

---

## 3. 总体架构

```
┌────────────────────────────────────────────────────────────┐
│ Renderer                                                    │
│  开发助手 / 数据探索 / 调度诊断 / 本体建模                    │
│  useAgentClient（类型化、引擎无关）                          │
└───────────────────────┬────────────────────────────────────┘
                        │ HTTP + SSE（归一化协议，不再模拟 opencode）
┌───────────────────────▼────────────────────────────────────┐
│ Agent Gateway（Theia 后端，127.0.0.1:4096）                  │
│                                                             │
│  AgentService                                               │
│   ├── SessionStore / TranscriptStore   ← 唯一事实源          │
│   ├── EngineRegistry（当前 active engine）                    │
│   └── EventBus（归一化事件、seq、断线续传）                    │
└───────────────┬───────────────────────────┬─────────────────┘
                │                           │
        ┌───────▼────────┐          ┌───────▼────────┐
        │ OpencodeAdapter│          │   DshAdapter   │
        │ HTTP/SSE 或 SDK│          │ ACP stdio      │
        └───────┬────────┘          └───────┬────────┘
                │                           │
        ┌───────▼───────────────────────────▼────────┐
        │ SidecarSupervisor（通用进程生命周期）        │
        │ spawn / readiness / health / restart / logs │
        └───────┬───────────────────────────┬────────┘
                │                           │
        opencode serve              dsh --profile acp
```

控制面（`127.0.0.1:4097`）保留：启动、停止、切换引擎、查询状态、日志。数据面（4096）只跑归一化会话协议。

---

## 4. 统一领域模型

```ts
export type EngineKind = 'opencode' | 'dsh';

export interface AgentModelRef {
  provider: string;
  id: string;
  variant?: string;
}

export interface AgentSession {
  /** 应用分配的逻辑 ID（跨引擎稳定） */
  id: string;
  /** 创建该会话的引擎 */
  engine: EngineKind;
  /** 引擎侧会话 ID，仅适配器内部使用 */
  engineSessionId?: string;
  title: string;
  directory: string;
  parentId?: string;
  createdAt: number;
  updatedAt: number;
  status: 'idle' | 'busy' | 'retrying';
  model?: AgentModelRef;
  /** 引擎不可用/已切换时为 true，只读展示历史 */
  readonly?: boolean;
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total?: number;
}

export type AgentPart =
  | { type: 'text'; id: string; sessionId: string; messageId: string; text: string }
  | { type: 'reasoning'; id: string; sessionId: string; messageId: string; text: string }
  | {
      type: 'tool';
      id: string;
      sessionId: string;
      messageId: string;
      callId: string;
      name: string;
      input: Record<string, unknown>;
      status: 'pending' | 'running' | 'completed' | 'error';
      title?: string;
      output?: string;
      error?: string;
      startedAt?: number;
      endedAt?: number;
    }
  | { type: 'file'; id: string; sessionId: string; messageId: string; path: string; mime?: string }
  | { type: 'step'; id: string; sessionId: string; messageId: string; tokens?: TokenUsage; cost?: number }
  | { type: 'error'; id: string; sessionId: string; messageId: string; message: string };

export interface AgentMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  createdAt: number;
  completedAt?: number;
  status: 'streaming' | 'completed' | 'error' | 'aborted';
  model?: AgentModelRef;
  tokens?: TokenUsage;
  parts: AgentPart[];
}

export interface AgentError {
  code: string;
  message: string;
  detail?: string;
  retryable?: boolean;
}

export interface PermissionRequest {
  id: string;
  sessionId: string;
  toolName: string;
  permission: string;
  patterns: string[];
  metadata?: Record<string, unknown>;
}

export interface QuestionRequest {
  id: string;
  sessionId: string;
  questions: Array<{
    question: string;
    header: string;
    options: Array<{ label: string; description: string }>;
    multiple?: boolean;
    custom?: boolean;
  }>;
}

/** 服务端 → 客户端。所有事件带单调递增 seq，用于 Last-Event-ID 续传。 */
export type AgentEvent =
  | { seq: number; type: 'engine.status'; status: EngineStatus }
  | { seq: number; type: 'engine.error'; error: AgentError }
  | { seq: number; type: 'session.created'; session: AgentSession }
  | { seq: number; type: 'session.updated'; session: AgentSession }
  | { seq: number; type: 'session.deleted'; sessionId: string }
  | { seq: number; type: 'session.status'; sessionId: string; status: AgentSession['status'] }
  | { seq: number; type: 'message.created'; message: AgentMessage }
  | { seq: number; type: 'message.updated'; message: AgentMessage }
  | { seq: number; type: 'part.delta'; sessionId: string; messageId: string; partId: string; channel: 'text' | 'reasoning'; delta: string }
  | { seq: number; type: 'part.updated'; part: AgentPart }
  | { seq: number; type: 'part.removed'; sessionId: string; messageId: string; partId: string }
  | { seq: number; type: 'permission.requested'; request: PermissionRequest }
  | { seq: number; type: 'permission.resolved'; requestId: string; decision: 'once' | 'always' | 'reject' }
  | { seq: number; type: 'question.requested'; request: QuestionRequest }
  | { seq: number; type: 'question.resolved'; requestId: string }
  | { seq: number; type: 'heartbeat'; at: number };
```

设计要点：

- `part.delta` 只表达增量；`part.updated` 是全量快照。客户端两种都能消费，重连时以快照为准。
- `AgentSession.id` 是应用逻辑 ID，**不等于**任何引擎的 session id。跨引擎历史因此可以稳定引用。
- `readonly` 让切换引擎后的旧会话仍然可读（transcript 在应用侧）。

---

## 5. 统一引擎接口

```ts
export interface EngineCapabilities {
  questions: boolean;
  subagents: boolean;
  todos: boolean;
  revert: boolean;
  compact: boolean;
  modelSwitch: boolean;
  /** 历史消息是否由引擎提供；false 时完全依赖 TranscriptStore */
  engineHistory: boolean;
}

export interface EngineStatus {
  kind: EngineKind;
  state: 'stopped' | 'starting' | 'ready' | 'degraded' | 'failed';
  pid?: number;
  model?: AgentModelRef;
  cwd?: string;
  error?: AgentError;
  capabilities: EngineCapabilities;
}

export interface CreateSessionInput {
  title?: string;
  directory: string;
  model?: AgentModelRef;
  parentId?: string;
  metadata?: Record<string, unknown>;
}

export interface PromptInput {
  text: string;
  parts?: Array<{ type: 'text'; text: string } | { type: 'file'; path: string; mime?: string }>;
  model?: AgentModelRef;
  /** 引擎无关的“任务类型”提示，不直接拼进用户正文 */
  mode?: string;
}

export interface PromptResult {
  messageId: string;
  status: 'completed' | 'error' | 'aborted';
  error?: AgentError;
}

export interface HistoryQuery {
  limit?: number;
  before?: string;
}

/**
 * 一个适配器实例对应一个引擎、一个 sidecar 进程。
 * 生命周期由 AgentService 管理；适配器不自行重启进程。
 */
export interface AgentEngine {
  readonly kind: EngineKind;
  readonly capabilities: EngineCapabilities;

  start(config: EngineRuntimeConfig): Promise<EngineStatus>;
  stop(): Promise<void>;
  status(): EngineStatus;

  createSession(input: CreateSessionInput): Promise<AgentSession>;
  listSessions(filter?: { directory?: string }): Promise<AgentSession[]>;
  getSession(id: string): Promise<AgentSession | null>;
  updateSession(id: string, patch: { title?: string }): Promise<AgentSession>;
  deleteSession(id: string): Promise<void>;
  getMessages(id: string, query?: HistoryQuery): Promise<AgentMessage[]>;

  prompt(sessionId: string, input: PromptInput): Promise<PromptResult>;
  command?(sessionId: string, input: Omit<PromptInput, 'text'> & { command: string; arguments: string }): Promise<PromptResult>;
  interrupt(sessionId: string): Promise<void>;
  respondPermission(requestId: string, decision: 'once' | 'always' | 'reject'): Promise<void>;
  respondQuestion?(requestId: string, answers: string[][]): Promise<void>;
  compact?(sessionId: string): Promise<void>;
  revert?(sessionId: string, messageId: string, partId?: string): Promise<void>;
  setModel?(sessionId: string, model: AgentModelRef): Promise<void>;

  /** 归一化事件流；适配器负责把引擎原生事件映射成 AgentEvent */
  subscribe(listener: (event: Omit<AgentEvent, 'seq'>) => void): () => void;
}
```

约定：

- `prompt` 是**长请求**：返回时这一轮已结束（completed/error/aborted）；流式内容通过 `subscribe` 推送。客户端断开不应取消引擎执行。
- 会话 ID 与目录解耦：适配器内部负责 opencode 的 `x-opencode-directory` 或 ACP `session/new` 的 `cwd`。
- `engineHistory=false` 的引擎（dsh）历史完全由 TranscriptStore 提供；`true` 的引擎可以在 store 缺失时回源。

---

## 6. 统一 Sidecar 进程管理器

```ts
export interface SidecarLaunch {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string;
}

export type ReadinessStrategy =
  | { kind: 'http'; url: string; expectStatus?: number; timeoutMs: number; intervalMs?: number }
  | { kind: 'handshake'; timeoutMs: number }   // 由适配器执行 initialize 后调用 markReady()
  | { kind: 'immediate' };

export interface SidecarSpec {
  id: EngineKind | string;
  /** 解析命令；返回 null 表示未安装/路径无效 */
  resolveLaunch(config: EngineRuntimeConfig): SidecarLaunch | null;
  readiness: ReadinessStrategy;
  shutdown?: { signal?: NodeJS.Signals; graceMs?: number };
  restart?: { maxAttempts: number; backoffMs: number; backoffFactor?: number };
  /** 日志脱敏（API key / token） */
  redact?: (line: string) => string;
}

export interface SidecarStatus {
  id: string;
  state: 'stopped' | 'starting' | 'ready' | 'degraded' | 'failed';
  pid?: number;
  startedAt?: number;
  restarts: number;
  lastError?: string;
}

export interface SidecarSupervisor {
  start(spec: SidecarSpec, config: EngineRuntimeConfig): Promise<SidecarStatus>;
  /** handshake 策略下由适配器在 initialize 成功后调用 */
  markReady(id: string): void;
  markFailed(id: string, error: string): void;
  stop(id: string): Promise<void>;
  status(id: string): SidecarStatus;
  logs(id: string, limit?: number): string[];
  onExit(id: string, listener: (code: number | null, signal: string | null) => void): () => void;
}
```

职责边界：

| 组件 | 负责 | 不负责 |
|---|---|---|
| `SidecarSupervisor` | spawn、env、就绪、健康、退出、重启、日志、信号 | 业务协议、消息、会话 |
| `AgentEngine` 适配器 | 协议连接、会话/消息映射、事件归一化 | 进程重启、端口选择 |
| `AgentService` | 引擎选择、会话注册表、transcript、事件总线、切换编排 | 引擎协议细节 |

状态机：

```
stopped ──start──▶ starting ──ready──▶ ready
                      │                  │
                      └──error──▶ failed │
                                         │
ready ──unexpected exit──▶ degraded ──restart──▶ starting
ready/failed ──stop──▶ stopping ──▶ stopped
```

关键规则：

- **单飞**：同一 `spec.id` 同时只允许一次 `start`；并发调用共享同一个 Promise。
- **就绪前不放行业务**：`handshake` 策略下，适配器的 `prompt` 必须等待 `ready`（`readyGate`），而不是把请求直接写进未初始化的 stdio。
- **重启不等于切换**：异常退出按 `restart` 退避重启；用户主动 stop / switch 不触发重启。
- **日志环形缓冲**：500 行，默认脱敏 `sk-*`、`Bearer *`、`x-dataforge-token`。
- **端口冲突**：网关先绑定端口再 spawn；被占用则直接失败并返回明确错误，不做静默换端口（否则前端连错实例）。
- **优雅停止**：SIGTERM → grace（默认 3s）→ SIGKILL；dsh 额外先发 `session/cancel` 并关闭 stdin。

---

## 7. 两个适配器

### 7.1 映射表

| 领域操作 | OpencodeAdapter | DshAdapter |
|---|---|---|
| 启动 | `opencode serve` + `GET /health` | `dsh --profile acp` + ACP `initialize`（handshake） |
| 新建会话 | `POST /session` | `session/new { cwd, mcpServers }` |
| 发送 | `POST /session/{id}/message` | `session/prompt { sessionId, prompt }` |
| 文本增量 | `message.part.delta` | `session/update.agent_message_chunk` |
| 思考增量 | `message.part.delta(field=reasoning)` | `session/update.agent_thought_chunk` |
| 工具开始 | `message.part.updated(type=tool, running)` | `session/update.tool_call` |
| 工具结束 | `message.part.updated(tool, completed/error)` | `session/update.tool_call_update` |
| 审批 | `permission.asked` → `POST /permission/{id}/reply` | `session/request_permission` → JSON-RPC result |
| 中断 | `POST /session/{id}/abort` | `session/cancel` |
| 切模型 | 请求体 `model` / config | `session/set_config_option` |
| 历史 | `GET /session/{id}/message` | TranscriptStore（引擎无列表接口） |
| 上下文占用 | `step-finish.tokens` / `message.updated.tokens` | `session/update.usage_update` |

### 7.2 职责

- **OpencodeAdapter**：启动 `opencode serve`，服务端直接消费其 REST + SSE（不再经过前端 SDK）；把 opencode 事件映射成 `AgentEvent`。
- **DshAdapter**：复用现有 `acp-client.ts`，直接消费 ACP `session/update`；把 ACP 事件映射成 `AgentEvent`。删除 `dsh/bridge.ts` 的 HTTP 层。
- 两个适配器都**不持久化**会话；持久化由 `AgentService` 的 `TranscriptStore` 统一完成。

---

## 8. 网关协议

数据面 `127.0.0.1:4096`，与控制面同一套 token + Origin 校验。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/agent/engine` | 当前引擎与状态 |
| POST | `/agent/engine` | `{ engine, config }` 一键切换 |
| GET | `/agent/sessions?directory=` | 会话列表 |
| POST | `/agent/sessions` | 新建 |
| GET/PATCH/DELETE | `/agent/sessions/:id` | 详情 / 重命名 / 删除 |
| GET | `/agent/sessions/:id/messages?before=&limit=` | 历史（来自 TranscriptStore） |
| POST | `/agent/sessions/:id/prompt` | 发送 |
| POST | `/agent/sessions/:id/interrupt` | 中断 |
| POST | `/agent/permissions/:requestId` | `{ decision }` |
| POST | `/agent/questions/:requestId` | `{ answers }` |
| GET | `/agent/events` | SSE，`id: <seq>`，支持 `Last-Event-ID` |

SSE 帧：

```
id: 42
event: part.delta
data: {"seq":42,"type":"part.delta","sessionId":"ses_x","messageId":"msg_y","partId":"prt_z","channel":"text","delta":"你好"}
```

客户端重连带上 `Last-Event-ID`，服务端从 `EventBus` 的环形缓冲补发；补发不了则返回 `session.snapshot` 让客户端整体刷新。

---

## 9. 一键切换

```
UI                AgentService              Supervisor/Adapters
 │ POST /agent/engine {engine:'dsh'}
 ├──────────────────▶│
 │                   │ 1. 停止接收新 prompt
 │                   │ 2. flush TranscriptStore
 │                   │ 3. oldAdapter.stop()
 │                   │────────────────────────▶ stop sidecar
 │                   │ 4. 持久化 engine 选择
 │                   │ 5. newAdapter.start(config)
 │                   │────────────────────────▶ spawn + readiness
 │                   │ 6a. 成功 → emit engine.status(ready)
 │                   │ 6b. 失败 → 回滚 oldAdapter.start()
 │◀──────────────────┤ { ok, status }
 │ 重连 SSE / 刷新会话 │
```

会话语义（推荐方案）：

- 会话 `id` 跨引擎稳定；`session.engine` 记录创建者。
- TranscriptStore 是历史唯一事实源；切换后旧会话仍可读。
- 对旧引擎会话继续发送时：
  - 若该引擎仍可用（未切换或可并行启动），路由回原引擎；
  - 否则标记 `readonly`，UI 提供「在当前引擎中新建分支」而不是静默改写历史。
- 不做自动消息重放/迁移——引擎的上下文语义不同，重放成本高且容易产生错误历史。

---

## 10. 配置模型

```ts
export interface EngineRuntimeConfig {
  engine: EngineKind;

  model: {
    provider: string;
    id: string;
    apiKey?: string;
    baseUrl?: string;
    reasoningEffort?: 'off' | 'low' | 'high' | 'max';
  };

  cwd?: string;
  permissionMode: 'auto' | 'ask' | 'reject';
  maxTurns?: number;

  engines: {
    opencode?: {
      binPath?: string;
      extraEnv?: Record<string, string>;
    };
    dsh?: {
      appPath?: string;      // DeepSeek Harness.app/Contents
      binPath?: string;      // 可执行 wrapper 或 packaged cli.js
      home?: string;         // 可写 DSH_HOME
      profile?: string;      // 默认 dataforge
    };
  };
}
```

设置页只暴露 `engine` 下拉 + 各自的高级路径配置；模型、目录、审批策略保持引擎无关。

---

## 11. 迁移步骤（不破坏现有 UI）

| 阶段 | 内容 | 可回滚点 |
|---|---|---|
| P1 | 引入领域模型 + `AgentEngine` + `SidecarSupervisor`；实现 `DshAdapter`（复用 acp-client） | 旧 bridge 仍在，UI 不改 |
| P2 | 实现 `OpencodeAdapter`；同一套契约测试跑两个引擎 | 可随时切回 |
| P3 | 新增 `useAgentClient`，先只替换数据探索模块验证 | 模块级开关 |
| P4 | 开发助手 / 诊断 / 本体建模迁移；删除 `@opencode-ai/sdk` 直依赖 | 旧 hooks 保留一版 |
| P5 | 删除 `dsh/bridge.ts`；设置页上线引擎切换 | git revert |

P1 期间，网关可以临时把归一化事件投影成 opencode 形状喂给旧 UI——但这只是**迁移脚手架**，P5 必须删除，不能成为终态。

---

## 12. 测试策略

1. **契约测试**：同一组用例分别跑 `OpencodeAdapter` 与 `DshAdapter`（用 mock sidecar），覆盖建会话、流式文本、工具、审批、中断、错误。
2. **进程管理测试**：就绪超时、异常退出重启、主动停止不重启、日志脱敏、并发 start 单飞。
3. **切换测试**：切换成功、切换失败回滚、旧会话只读、Transcript 不丢。
4. **事件测试**：seq 单调、断线 `Last-Event-ID` 续传、快照兜底。

---

## 13. 取舍与风险

- **前期重构量**：P3/P4 触及所有聊天 hooks；用模块级开关分步切换，避免一次性大爆炸。
- **能力差异**：dsh 没有 opencode 的 subagent/todo/revert 等价物；用 `capabilities` 隐藏入口，而不是假装支持。
- **Transcript 双写**：流式期间增量写盘会增加 IO；按 200ms 合并、完成时强制 flush。
- **引擎常驻**：若希望切换后旧会话仍可继续，需要同时保活两个 sidecar；内存与端口成本更高。默认只保活 active engine。
- **安全**：网关与控制面都只监听 127.0.0.1，token + Origin 校验；日志默认脱敏。

---

## 附录 A：dsh 能力缺口矩阵（2026-12-04 核对 0.2.2-rc.5 ACP profile）

### A.1 协议层硬缺口（dsh ACP 本身没有，短期无法等价）

| 能力 | opencode | dsh ACP | 对本项目的影响 | 可行的降级/补齐 |
|---|---|---|---|---|
| 结构化输出 | `prompt.format = json_schema`，返回 `info.structured` | 无 | 本体建模 `ontologyModelingAgent` 直接依赖，无法等价 | 适配器侧 JSON 提示 + schema 校验 + 重试；可靠性下降 |
| 会话回退 / 删除消息 | `session.revert`、`deleteMessage` | 无 | 文件审查「拒绝变更」无法回退文件 | 编辑前快照 + 自定义恢复插件 |
| 文件 diff / 变更审批 | `edit/write/apply_patch` part 带 patch/metadata | 只有 tool_call 原始入参 | `FileReviewPanel` 无法展示等价 diff | 从工具入参计算 diff；审批用快照恢复 |
| 子代理子会话 | `task` 工具 + `parentID` + `session.children` | 只有 subagent 生命周期，ACP 不暴露子会话 | 时间线子代理内联卡片不可用 | 把 subagent 事件映射为工具 part；无法展开子会话 |
| 用户提问 | `question.asked` | 无 question 通道 | `QuestionDock` 不可用 | 用 permission 请求代理，语义降级 |
| always / 模式化审批 | `once/always/reject` + 路径/命令 pattern | 只有 allow-once / reject-once | 无法「始终允许」、无法按路径/命令做策略 | 适配器侧维护策略表，自动应答 |
| 重试状态 | `session.status retry(attempt,next)` | 无 | 重试倒计时横幅不可用 | 适配器侧错误分类 + 自建重试事件 |
| 命令模板 | `.opencode/command/*.md` + `command.executed` | 无 command 概念 | 命令折叠、命令执行日志不可用 | 适配器侧模板展开后再 prompt |
| 每请求 agent 预设 | agent markdown + 工具/权限裁剪 | ACP 单 root agent | `doc-orchestrator` 等 agent 路由失效 | 用 system prompt/skill 模拟，无法裁剪工具 |
| 手动压缩 | `session.summarize` | ACP 无 compact 方法（内部有自动压缩） | 「压缩会话」按钮无实际效果 | 依赖自动压缩；或重开新会话 |
| token 明细 / 成本 | input/output/reasoning/cache/cost | `usage_update` 只有 used/size | 上下文条只能近似 | 适配器估算；不展示成本 |

### A.2 工程缺口（dsh 有能力，但当前未接/未配置）

| 能力 | dsh 现状 | 影响 | 补齐方式 |
|---|---|---|---|
| AgentKit 5 套 63 个工具 | Cordis 插件 + `defineTool`，机制完备 | 开发助手/数据探索只剩通用工具，业务工作流跑不起来 | 逐个迁移为 dsh 插件（最大工作量） |
| Todo 面板 | base 有 goal / todo_write 工具 | UI `TodoDock` 收不到 todo | 适配器解析 todo_write 入参，合成 `todo.updated` |
| 运行时切模型 | ACP `session/set_config_option` 可用 | LLMSelector 切换无效 | 适配器实现 setModel |
| 多 provider | base 的 `llm-pi-ai` 默认休眠，需 `llm-pi-ai:` profiles | Qwen/OpenAI/Gemini/Ollama 等模型不可用 | 从设置页生成 pi-ai profiles |
| MCP | ACP `session/new` 接受 mcpServers | 当前桥接固定传 `[]` | 适配器透传设置 |
| 图片/文件附件 | ACP 条件支持图片 | 当前只发文本 | 适配器转换 content block |
| 会话续传 | ACP list/resume/close 可用 | 已由 TranscriptStore + resume 覆盖 | — |

### A.3 当前桥接已经静默降级的点（必须显式化，不能继续假装支持）

- `session.children` / `session.todo` 固定返回 `[]`。
- `session.revert` 只删消息，不回退文件。
- `session.summarize` 只发 compacted 事件，不做压缩。
- `question.reply/reject` 被当成 permission 回复。
- `permission always` 实际只生效一次。
- 请求体 `model` 只写进消息元数据，不切换引擎模型。
- `agent` / `command` 只作为元数据，不再影响执行。

结论：能力矩阵应进入 `EngineCapabilities`，UI 按能力隐藏/降级入口；P0 必须先补 AgentKit 工具、结构化输出、多 provider、模型切换，否则「一键切换」只是换了个通用聊天引擎。


---

## 附录 B：决策更新（2026-12-04）

- **不走 MCP**。问数/本体建模改用 dsh 原生 Cordis 插件（`defineTool`），复用 `agentkit/*/lib` 的后端客户端。
- 不按工作空间切 Profile：单 `dataforge` profile + TaskProfile + `tools/pre-execute` 工具白名单，避免多 dsh 进程。
- 结构化输出用 `df_submit_ontology_spec` 工具 + `agent/turn-stopping` 守卫替代 `json_schema`。
- 因此附录 A 中「问数 / 本体建模不支持」的结论更新为：**原生工具方案下可用**；代价是工具只服务 dsh，且安全边界依赖工具实现与审计，而不是进程隔离。
