/**
 * dsh 适配器：直接消费 ACP，不再经过 HTTP 桥。
 *
 * - 进程由 SidecarSupervisor 管理，Adapter 只负责协议与会话映射。
 * - 事件映射为应用领域模型；历史由 TranscriptStore 持久化。
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  AgentEvent,
  AgentMessage,
  AgentModelRef,
  AgentPart,
  AgentSession,
  EngineCapabilities,
  EngineKind,
  EngineStatus,
  PermissionRequest
} from '../../../common/agent/domain.js';
import type {
  AgentEngine,
  CreateSessionInput,
  EngineRuntimeConfig,
  HistoryQuery,
  PromptInput,
  PromptResult
} from '../../../common/agent/engine.js';
import { DSH_CAPABILITIES } from '../../../common/agent/engine.js';
import { AcpClient } from '../../dsh/acp-client.js';
import type { SidecarSupervisor } from '../supervisor.js';
import { SidecarSupervisor as DefaultSupervisor } from '../supervisor.js';
import type { TranscriptStore } from '../store.js';
import { buildDshPlan, createDshSpec, DSH_ENGINE_ID, resolveDshPlugins, toDshProvider } from '../engines/dsh-spec.js';
import { resolveTaskProfile } from '../../../common/agent/tasks.js';
import { DshContextBridge } from '../../dsh/context-bridge.js';
import { loadDshRunRuntime, type DshRunRuntime } from '../dsh-run-runtime.js';

class DshRunLockError extends Error {
  readonly code = 'E_RUN_LOCKED';
}

interface PreparedDocsRun {
  runtime: DshRunRuntime;
  turnId: string;
  acpSessionId: string;
  ownerId: string;
  heartbeat: NodeJS.Timeout;
}

/** 走可信信封 + 运行锁的 coded agent。 */
const CODED_AGENT_IDS = new Set(['docs-agent', 'data-agent', 'onto-agent', 'code-agent', 'task-agent']);
const TASK_PROFILE_BY_AGENT: Record<string, string> = {
  'docs-agent': 'req-doc',
  'data-agent': 'qa',
  'code-agent': 'dw-dev',
  'onto-agent': 'ontology',
  'task-agent': 'diag'
};

/**
 * 元问题模式下各 agent 的简短身份说明。
 * 只用于“你是谁/能做什么”这类对话，不注入工作流状态机，也不给业务工具。
 */
const AGENT_CHAT_IDENTITY: Record<string, string> = {
  'docs-agent': '负责开发需求/设计文档的编排：探索数据、组织 9 章需求文档，再交给设计与审查环节',
  'code-agent': '负责数仓编码：读取已确认的开发需求/设计文档，生成 SQL 脚本与 Spark/Flink 作业',
  'onto-agent': '负责本体建模：按实体类、属性、关系三个阶段生成并校验 ModelSpec 草稿',
  'task-agent': '负责数据任务诊断：根据任务名/applicationId/实例 ID 定位引擎并分析失败或性能问题',
  'data-agent': '负责问数：把自然语言问题解析为只读 SQL，查询数据源并解释结果'
};


interface RunState {
  assistant: AgentMessage;
  text?: AgentPart & { type: 'text' };
  reasoning?: AgentPart & { type: 'reasoning' };
  used?: number;
  contextSize?: number;
  aborted?: boolean;
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!content || typeof content !== 'object') {
    return '';
  }
  const block = content as Record<string, unknown>;
  if (typeof block.text === 'string') {
    return block.text;
  }
  return '';
}

function toolInput(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : { input: raw };
    } catch {
      return { input: raw };
    }
  }
  return {};
}

function toolOutput(content: unknown): string {
  if (!Array.isArray(content)) {
    return '';
  }
  const chunks: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as Record<string, unknown>;
    const block = record.content ?? item;
    const text = contentText(block);
    if (text) {
      chunks.push(text);
    }
  }
  return chunks.join('\n');
}

export class DshAdapter implements AgentEngine {
  readonly kind: EngineKind = 'dsh';
  readonly capabilities: EngineCapabilities = DSH_CAPABILITIES;

  private readonly supervisor: SidecarSupervisor;
  private readonly store: TranscriptStore;
  private client?: AcpClient;
  private config?: EngineRuntimeConfig;
  private dshHome?: string;
  private started = false;
  private lastError?: EngineStatus['error'];

  private readonly sessions = new Map<string, AgentSession>();
  private readonly byEngineSession = new Map<string, AgentSession>();
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly runs = new Map<string, RunState>();
  private readonly permissions = new Map<
    string,
    { sessionId: string; resolve: (decision: 'once' | 'always' | 'reject') => void }
  >();
  private readonly contextBridge = new DshContextBridge();
  private bridgeEventUnsubscribe?: () => void;
  private runRuntime?: DshRunRuntime;
  private readonly preparedDocs = new Map<string, PreparedDocsRun>();

  constructor(options: { store: TranscriptStore; supervisor?: SidecarSupervisor; runRuntime?: DshRunRuntime }) {
    this.store = options.store;
    this.supervisor = options.supervisor ?? new DefaultSupervisor();
    this.runRuntime = options.runRuntime;
  }

  /** token 刷新只改内存；下一次 beginDocsTurn 会写入 bridge 的新上下文。 */
  updateBackendContext(backend: { host?: string; authToken?: string }): void {
    if (!this.config) return;
    this.config = {
      ...this.config,
      backend: { ...(this.config.backend ?? {}), ...backend }
    };
  }

  private async requireRunRuntime(): Promise<DshRunRuntime> {
    if (!this.runRuntime) this.runRuntime = await loadDshRunRuntime();
    return this.runRuntime;
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.warn('[dsh-adapter] listener 异常', error);
      }
    }
  }

  async start(config: EngineRuntimeConfig): Promise<EngineStatus> {
    if (this.started && this.status().state === 'ready') {
      return this.status();
    }
    this.config = config;
    const plugins = resolveDshPlugins();
    await this.contextBridge.ensureStarted();
    const plan = buildDshPlan(config, plugins, this.contextBridge.environment);
    if (!plan) {
      this.lastError = { code: 'DSH_NOT_FOUND', message: '未找到 dsh 可执行文件' };
      throw new Error(this.lastError.message);
    }
    this.dshHome = plan.dshHome;
    const spec = createDshSpec(config, plugins, this.contextBridge.environment);
    const started = await this.supervisor.start(spec, config);
    const handle = this.supervisor.handle(DSH_ENGINE_ID);
    if (!handle?.child || started.state === 'failed') {
      this.lastError = {
        code: 'DSH_START_FAILED',
        message: started.lastError ?? 'dsh 启动失败'
      };
      this.supervisor.markFailed(DSH_ENGINE_ID, this.lastError.message);
      throw new Error(this.lastError.message);
    }

    const client = new AcpClient({ child: handle.child });
    this.client = client;
    client.start();
    client.onNotification('session/update', params => this.onUpdate(params));
    client.onRequest('session/request_permission', params => this.onPermission(params));
    this.bridgeEventUnsubscribe?.();
    this.bridgeEventUnsubscribe = this.contextBridge.onEvent(event => this.onDataForgePluginEvent(event));
    client.onExit((code, signal) => {
      this.started = false;
      this.emit({
        type: 'engine.error',
        error: {
          code: 'DSH_EXITED',
          message: `dsh 进程已退出 (code=${code ?? '?'}, signal=${signal ?? '?'})`
        }
      });
    });

    try {
      await client.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'dataforge-agent-adapter', version: '0.1.0' },
          clientCapabilities: {}
        },
        60_000
      );
      this.supervisor.markReady(DSH_ENGINE_ID);
      this.started = true;
      this.lastError = undefined;
      const status = this.status();
      this.emit({ type: 'engine.status', status });
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = { code: 'DSH_INIT_FAILED', message };
      this.supervisor.markFailed(DSH_ENGINE_ID, message);
      await this.stop();
      throw new Error(`dsh 初始化失败: ${message}`);
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    await this.supervisor.stop(DSH_ENGINE_ID);
    this.client?.dispose();
    this.client = undefined;
    this.bridgeEventUnsubscribe?.();
    this.bridgeEventUnsubscribe = undefined;
    await this.contextBridge.stop();
    for (const session of this.sessions.values()) {
      session.status = 'idle';
    }
  }

  status(): EngineStatus {
    const sidecar = this.supervisor.status(DSH_ENGINE_ID);
    const state: EngineStatus['state'] =
      sidecar.state === 'ready'
        ? 'ready'
        : sidecar.state === 'starting'
          ? 'starting'
          : sidecar.state === 'degraded'
            ? 'degraded'
            : sidecar.state === 'failed'
              ? 'failed'
              : 'stopped';
    return {
      kind: 'dsh',
      state,
      pid: sidecar.pid,
      model: this.config
        ? { provider: this.config.model.provider, id: this.config.model.id }
        : undefined,
      cwd: this.config?.cwd,
      error: this.lastError,
      capabilities: this.capabilities
    };
  }

  private async requireClient(): Promise<AcpClient> {
    if (!this.client || !this.started) {
      throw new Error('dsh 引擎未启动');
    }
    return this.client;
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const client = await this.requireClient();
    const created = await client.request('session/new', { cwd: input.directory, mcpServers: [] });
    const now = Date.now();
    const session: AgentSession = {
      id: newId('ses'),
      engine: 'dsh',
      engineSessionId: String(created?.sessionId ?? ''),
      title: input.title ?? '',
      directory: input.directory,
      parentId: input.parentId,
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      model: input.model ?? (this.config ? { provider: this.config.model.provider, id: this.config.model.id } : undefined),
      metadata: input.metadata
    };
    this.sessions.set(session.id, session);
    if (session.engineSessionId) {
      this.byEngineSession.set(session.engineSessionId, session);
    }
    this.store.upsertSession(session);
    this.emit({ type: 'session.created', session: clone(session) });
    return clone(session);
  }

  async listSessions(filter: { directory?: string } = {}): Promise<AgentSession[]> {
    return this.store.listSessions(filter);
  }

  async getSession(id: string): Promise<AgentSession | null> {
    return this.store.getSession(id);
  }

  async updateSession(id: string, patch: { title?: string }): Promise<AgentSession> {
    const session = this.store.getSession(id);
    if (!session) {
      throw new Error(`会话不存在: ${id}`);
    }
    if (patch.title !== undefined) {
      session.title = patch.title;
    }
    session.updatedAt = Date.now();
    this.store.upsertSession(session);
    this.sessions.set(id, session);
    this.emit({ type: 'session.updated', session: clone(session) });
    return session;
  }

  async deleteSession(id: string): Promise<void> {
    const session = this.store.getSession(id);
    if (!session) {
      return;
    }
    if (session.engineSessionId) {
      try {
        await this.client?.request('session/close', { sessionId: session.engineSessionId }, 10_000);
      } catch (error) {
        console.warn('[dsh-adapter] 关闭 ACP 会话失败（忽略）', error);
      }
      this.byEngineSession.delete(session.engineSessionId);
    }
    this.sessions.delete(id);
    this.store.deleteSession(id);
    try {
      const runtime = await this.requireRunRuntime();
      runtime.deleteSessionData(id);
    } catch (error) {
      console.warn('[dsh-adapter] 清理 coded agent 会话数据失败（忽略）', error);
    }
    this.emit({ type: 'session.deleted', sessionId: id });
  }

  async getMessages(id: string, query: HistoryQuery = {}): Promise<AgentMessage[]> {
    return this.store.getMessages(id, query);
  }

  async prompt(sessionId: string, input: PromptInput & { suppressTranscript?: boolean }): Promise<PromptResult> {
    const client = await this.requireClient();
    // 元问题模式：携带 agent 身份，但只注入身份说明，不进入 coded agent 工作流。
    const chatMode = input.chat === true;
    const codedAgent = !chatMode && input.agent && CODED_AGENT_IDS.has(input.agent) ? input.agent : undefined;
    // coded agents 使用可信信封与运行锁；其余 agent 仍走通用 DSH 会话。
    const docsMode = codedAgent !== undefined;
    const runtime = docsMode ? await this.requireRunRuntime() : undefined;
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }
    if (session.status === 'busy') {
      throw new Error('当前会话仍在执行中，请等待或先中断');
    }
    if (docsMode && runtime) {
      const ownerId = `dsh-adapter:${process.pid}:${randomUUID()}`;
      const now = new Date().toISOString();
      const turnId = `turn_${randomUUID()}`;
      const acquired = runtime.acquireRunLock({
        dataforgeSessionId: sessionId,
        turnId,
        engine: 'dsh',
        ownerId,
        startedAt: now,
        heartbeatAt: now,
        writeOccurred: false,
        childCount: 0
      });
      if (!acquired.acquired) {
        const error = new DshRunLockError(`另一个执行器正在运行（engine=${acquired.current?.engine ?? 'unknown'}），请等待或先中断`);
        (error as Error & { code?: string }).code = 'E_RUN_LOCKED';
        throw error;
      }
      const heartbeat = setInterval(() => {
        if (!runtime.renewRunLock(sessionId, turnId, ownerId)) {
          // 锁被抢占/清理后停止心跳；工具活动更新也会因 owner 不匹配而失败。
          clearInterval(heartbeat);
        }
      }, 15_000);
      heartbeat.unref?.();
      this.preparedDocs.set(sessionId, {
        runtime,
        turnId,
        acpSessionId: '',
        ownerId,
        heartbeat
      });
    }

    const text = input.text || (input.parts ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
    const now = Date.now();
    const suppressTranscript = input.suppressTranscript === true;
    const user: AgentMessage = {
      id: newId('msg'),
      sessionId,
      role: 'user',
      createdAt: now,
      status: 'completed',
      parts: [{ type: 'text', id: newId('prt'), sessionId, messageId: '', text }]
    };
    user.parts[0].messageId = user.id;
    const assistant: AgentMessage = {
      id: newId('msg'),
      sessionId,
      role: 'assistant',
      createdAt: now,
      status: 'streaming',
      model: input.model ?? session.model,
      parts: []
    };
    if (!suppressTranscript) {
      this.store.appendMessage(user);
      this.store.appendMessage(assistant);
      this.emit({ type: 'message.created', message: clone(user) });
      this.emit({ type: 'message.created', message: clone(assistant) });
    }

    session.status = 'busy';
    session.updatedAt = now;
    this.store.upsertSession(session);
    this.emit({ type: 'session.status', sessionId, status: 'busy' });

    const run: RunState = { assistant };
    this.runs.set(sessionId, run);
    let docsTurnId: string | undefined;

    try {
      const acpSessionId = await this.ensureAcpSession(session);
      // 请求里带了模型且与当前不一致时，真正切一次引擎模型（否则只是写进消息元数据）
      if (input.model && (input.model.provider !== session.model?.provider || input.model.id !== session.model?.id)) {
        try {
          await this.setModel(sessionId, input.model);
          // setModel 改的是 store 里的副本；本函数稍后会 upsert 自己的 session，
          // 不同步过来会把旧模型写回去，导致下一轮又切一次。
          session.model = input.model;
        } catch (error) {
          console.warn('[dsh-adapter] 切换模型失败，沿用当前模型', error);
        }
      }
      docsTurnId = codedAgent
        ? await this.beginDocsTurn(session, input, acpSessionId, this.preparedDocs.get(sessionId), codedAgent)
        : undefined;
      if (!docsTurnId) this.writeTaskContext(session, input, acpSessionId);
      await client.request('session/prompt', {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text }]
      });

      if (run.text) {
        run.text.text = run.text.text;
        this.emit({ type: 'part.updated', part: clone(run.text) });
      }
      if (run.reasoning) {
        this.emit({ type: 'part.updated', part: clone(run.reasoning) });
      }
      if (run.used !== undefined) {
        const step: AgentPart = {
          type: 'step',
          id: newId('prt'),
          sessionId,
          messageId: assistant.id,
          tokens: {
            input: run.used,
            output: 0,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: run.used
          }
        };
        assistant.parts.push(step);
        this.emit({ type: 'part.updated', part: clone(step) });
      }
      const prepared = this.preparedDocs.get(sessionId);
      const docsOutcome = docsTurnId
        ? this.contextBridge.getOutcome(sessionId, docsTurnId) ??
          (prepared ? prepared.runtime.getOutcome(sessionId, docsTurnId) : null)
        : null;
      if (docsTurnId && !run.aborted) {
        if (!docsOutcome) {
          throw new Error('E_OUTCOME_MISSING: DSH 未回报 docs 业务结果，不能视为已完成');
        }
        if (docsOutcome.status === 'needs_input') {
          const textPart: AgentPart & { type: 'text' } = run.text ?? {
            type: 'text', id: newId('prt'), sessionId, messageId: assistant.id, text: ''
          };
          run.text = textPart;
          textPart.text = docsOutcome.question ?? '需要补充信息后才能继续。';
          assistant.parts = assistant.parts.filter(part => part.type !== 'text');
          assistant.parts.push(textPart);
          this.emit({ type: 'part.updated', part: clone(textPart) });
        }
        if (docsOutcome.status === 'blocked' || docsOutcome.status === 'failed') {
          const textPart: AgentPart & { type: 'text' } = run.text ?? {
            type: 'text', id: newId('prt'), sessionId, messageId: assistant.id, text: ''
          };
          run.text = textPart;
          textPart.text = [textPart.text, docsOutcome.message ?? docsOutcome.errorCode ?? '流程已阻断']
            .filter(Boolean).join('\n');
          this.emit({ type: 'part.updated', part: clone(textPart) });
          assistant.status = 'error';
          assistant.completedAt = Date.now();
          this.emit({ type: 'message.updated', message: clone(assistant) });
          session.status = 'idle';
          session.updatedAt = Date.now();
          this.store.upsertSession(session);
          this.runs.delete(sessionId);
          return {
            messageId: assistant.id,
            status: 'error',
            error: { code: docsOutcome.errorCode ?? 'DSH_DOCS_BLOCKED', message: docsOutcome.message ?? 'docs 流程未完成' }
          };
        }
        if (docsOutcome.output) {
          const textPart: AgentPart & { type: 'text' } = run.text ?? {
            type: 'text', id: newId('prt'), sessionId, messageId: assistant.id, text: ''
          };
          run.text = textPart;
          textPart.text = typeof docsOutcome.output === 'string'
            ? docsOutcome.output
            : JSON.stringify(docsOutcome.output, null, 2);
          assistant.parts = assistant.parts.filter(part => part.type !== 'text');
          assistant.parts.push(textPart);
          this.emit({ type: 'part.updated', part: clone(textPart) });
        }
      }
      assistant.status = run.aborted ? 'aborted' : 'completed';
      assistant.completedAt = Date.now();
      this.emit({ type: 'message.updated', message: clone(assistant) });

      session.status = 'idle';
      session.updatedAt = Date.now();
      this.store.upsertSession(session);
      this.store.touchMessage(sessionId);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
      this.runs.delete(sessionId);
      return { messageId: assistant.id, status: run.aborted ? 'aborted' : 'completed' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      assistant.status = run.aborted ? 'aborted' : 'error';
      assistant.completedAt = Date.now();
      const errorPart: AgentPart = {
        type: 'error',
        id: newId('prt'),
        sessionId,
        messageId: assistant.id,
        message
      };
      assistant.parts.push(errorPart);
      this.emit({ type: 'part.updated', part: clone(errorPart) });
      this.emit({ type: 'message.updated', message: clone(assistant) });

      session.status = 'idle';
      session.updatedAt = Date.now();
      this.store.upsertSession(session);
      this.store.touchMessage(sessionId);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
      this.runs.delete(sessionId);
      return {
        messageId: assistant.id,
        status: run.aborted ? 'aborted' : 'error',
        error: { code: 'DSH_PROMPT_FAILED', message }
      } as PromptResult;
    } finally {
      const prepared = this.preparedDocs.get(sessionId);
      if (prepared) {
        clearInterval(prepared.heartbeat);
        prepared.runtime.releaseRunLock(sessionId, prepared.turnId, prepared.ownerId);
        this.preparedDocs.delete(sessionId);
      }
      if (docsTurnId) this.contextBridge.clearRunContext(sessionId, docsTurnId);
    }
  }

  /** coded-agent 使用 schemaVersion=2 的可信信封，不把凭据写入文件。 */
  private async beginDocsTurn(
    session: AgentSession,
    input: PromptInput,
    acpSessionId: string,
    prepared: PreparedDocsRun | undefined,
    agentId: string,
  ): Promise<string> {
    if (!this.dshHome) throw new Error('DSH home 未初始化');
    if (!prepared) throw new Error('E_RUN_LOCK_MISSING: docs turn 未取得运行锁');
    const turnId = prepared.turnId;
    prepared.acpSessionId = acpSessionId;
    const previousBinding = prepared.runtime.getRootBinding(session.id);
    if (previousBinding && previousBinding.dshAgentSessionId !== acpSessionId) {
      prepared.runtime.rebindRootSession(session.id, acpSessionId, acpSessionId, turnId);
    }
    const backend = input.backend ?? this.config?.backend;
    this.contextBridge.setRunContext(session.id, turnId, {
      ...(backend?.host ? { apiHost: backend.host } : {}),
      ...(backend?.authToken ? { authToken: backend.authToken } : {}),
      identity: input.identity ?? this.config?.identity
    });
    const inferredRecoveryRetry = /再修复一次|再试一次|授权重试|恢复重试/.test(input.text);
    const runInput = {
      ...(input.input && typeof input.input === 'object' ? input.input : {}),
      ...(inferredRecoveryRetry ? { recoveryRetry: true, explicitRecoveryRetry: true } : {}),
      ...(!input.input ? { requestText: input.text } : {})
    };
    const envelope = {
      schemaVersion: 2,
      taskProfile: TASK_PROFILE_BY_AGENT[agentId] ?? 'generic',
      agentId,
      dataforgeSessionId: session.id,
      turnId,
      workspace: session.directory,
      requestText: input.text,
      runInput,
      identity: {
        hostKey: input.identity?.hostKey ?? this.config?.identity?.hostKey ?? backend?.host ?? 'local',
        tenantId: input.identity?.tenantId ?? this.config?.identity?.tenantId ?? 'tenant-local',
        ...(input.identity?.userKey ?? this.config?.identity?.userKey
          ? { userKey: input.identity?.userKey ?? this.config?.identity?.userKey }
          : {}),
        projectCode: input.identity?.projectCode ?? this.config?.identity?.projectCode,
        projectRoot: input.identity?.projectRoot ?? this.config?.identity?.projectRoot ?? session.directory,
        directory: session.directory
      },
      bridgeUrl: this.contextBridge.url,
      lockOwnerId: prepared.ownerId,
      ...(input.noResume !== undefined ? { noResume: input.noResume } : {})
    };
    const dir = path.join(this.dshHome, 'dataforge-tasks');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${acpSessionId}.json`);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(envelope, null, 2)}\n`);
    fs.renameSync(temp, target);
    return turnId;
  }

  /** 任务简报写给 dataforge-tools 插件（systemPrompt.section 读取）。 */
  private writeTaskContext(session: AgentSession, input: PromptInput, acpSessionId: string): void {
    if (!this.dshHome || !acpSessionId) {
      return;
    }
    const metadataTask = session.metadata?.taskProfile;
    const taskId = input.taskProfile ?? (typeof metadataTask === 'string' ? metadataTask : undefined) ?? 'generic';
    const profile = resolveTaskProfile(taskId);
    // 元问题：带 agent 身份但不进入该 agent 的工作流。
    const chatAgent = input.chat === true ? input.agent : undefined;
    const chatIdentity = chatAgent ? AGENT_CHAT_IDENTITY[chatAgent] : undefined;
    const dir = path.join(this.dshHome, 'dataforge-tasks');
    fs.mkdirSync(dir, { recursive: true });
    const context = [
      `工作目录: ${session.directory}`,
      `会话标题: ${session.title || '未命名'}`,
      `任务: ${chatIdentity ? `通用对话（${chatAgent}）` : profile.label}`,
      ...(chatIdentity ? [`当前智能体: ${chatAgent}`] : [])
    ].join('\n');
    const systemPrompt = chatIdentity
      ? [
          `你是 DataForge 的 ${chatAgent}，${chatIdentity}。`,
          '当前用户在询问你的身份或能力，不是业务任务：只做简洁、具体的介绍，',
          '不要调用任何工具，不要启动文档/编码/建模/诊断/问数工作流。'
        ].join('\n')
      : profile.systemPrompt;
    // 原子写：插件每个模型 step 都会读这个文件，半截 JSON 会让当步工具集为空。
    const target = path.join(dir, `${acpSessionId}.json`);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(
      temp,
      `${JSON.stringify(
        {
          taskProfile: chatIdentity ? 'generic' : profile.id,
          label: chatIdentity ? `通用对话（${chatAgent}）` : profile.label,
          systemPrompt,
          outputContract: chatIdentity ? undefined : profile.outputContract,
          dataTools: chatIdentity ? [] : profile.dataTools,
          context
        },
        null,
        2
      )}\n`
    );
    fs.renameSync(temp, target);
  }

  private async ensureAcpSession(session: AgentSession): Promise<string> {
    const client = await this.requireClient();
    if (session.engineSessionId && this.byEngineSession.has(session.engineSessionId)) {
      return session.engineSessionId;
    }
    if (session.engineSessionId) {
      try {
        await client.request('session/resume', { sessionId: session.engineSessionId, cwd: session.directory }, 30_000);
        this.byEngineSession.set(session.engineSessionId, session);
        return session.engineSessionId;
      } catch (error) {
        console.warn('[dsh-adapter] resume 失败，将新建 ACP 会话', error);
      }
    }
    const created = await client.request('session/new', { cwd: session.directory, mcpServers: [] });
    session.engineSessionId = String(created?.sessionId ?? '');
    if (session.engineSessionId) {
      this.byEngineSession.set(session.engineSessionId, session);
    }
    this.store.upsertSession(session);
    return session.engineSessionId;
  }

  async interrupt(sessionId: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    const run = this.runs.get(sessionId);
    if (run) {
      run.aborted = true;
    }
    if (session?.engineSessionId && this.client) {
      // ACP 的 session/cancel 是通知（无 id、无响应）。之前用 request() 发，
      // DSH 不回响应时 HTTP /interrupt 会一直等到 10s 超时，界面看起来“停不下来”。
      try {
        this.client.notify('session/cancel', { sessionId: session.engineSessionId });
      } catch (error) {
        console.warn('[dsh-adapter] 发送取消通知失败', error);
      }
    }
    if (session) {
      session.status = 'idle';
      this.store.upsertSession(session);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
    }
  }

  async respondPermission(requestId: string, decision: 'once' | 'always' | 'reject'): Promise<void> {
    const pending = this.permissions.get(requestId);
    if (!pending) {
      return;
    }
    this.permissions.delete(requestId);
    pending.resolve(decision);
    this.emit({ type: 'permission.resolved', requestId, decision });
  }

  async setModel(sessionId: string, model: AgentModelRef): Promise<void> {
    const client = await this.requireClient();
    const session = this.store.getSession(sessionId);
    if (!session?.engineSessionId) {
      throw new Error('会话尚未建立 ACP 会话');
    }
    await client.request('session/set_config_option', {
      sessionId: session.engineSessionId,
      configId: 'model',
      // ACP 的选项值是 dsh 注册的 provider/model，需要做一次 provider 归一化
      value: `${toDshProvider(model.provider)}/${model.id}`
    });
    session.model = model;
    this.store.upsertSession(session);
    this.emit({ type: 'session.updated', session: clone(session) });
  }

  /** 该工具调用是否是沙箱提权（wide-mode 重试）。 */
  private isSandboxEscalation(sessionId: string, callId: string): boolean {
    const run = this.runs.get(sessionId);
    const part = run?.assistant.parts.find(
      candidate => candidate.type === 'tool' && candidate.callId === callId
    );
    if (!part || part.type !== 'tool') {
      return false;
    }
    const input = part.input as Record<string, unknown> | undefined;
    return !!input && ('sandbox_permissions' in input || 'justification' in input);
  }

  private onPermission(params: any): Promise<unknown> {
    const session = this.byEngineSession.get(String(params?.sessionId ?? ''));
    const sessionId = session?.id ?? '';
    const toolName = String(params?.toolCall?.toolCallId ?? 'tool');
    const mode = this.config?.permissionMode ?? 'ask';

    const decide = async (): Promise<'once' | 'always' | 'reject'> => {
      // 沙箱提权请求（工具参数带 sandbox_permissions/justification）绝不自动放行：
      // 否则模型可以写工作区之外的文件（例如父进程写入的任务预设）。
      if (mode === 'auto' && this.isSandboxEscalation(sessionId, toolName)) {
        console.warn(`[dsh-adapter] 拒绝沙箱提权请求 call=${toolName}`);
        return 'reject';
      }
      if (mode === 'auto') {
        return 'once';
      }
      if (mode === 'reject') {
        return 'reject';
      }
      const requestId = newId('perm');
      const request: PermissionRequest = {
        id: requestId,
        sessionId,
        toolName,
        permission: 'tool',
        patterns: [toolName],
        metadata: { callId: params?.toolCall?.toolCallId }
      };
      const answer = new Promise<'once' | 'always' | 'reject'>(resolve => {
        this.permissions.set(requestId, { sessionId, resolve });
      });
      this.emit({ type: 'permission.requested', request });
      const decision = await answer;
      this.emit({ type: 'permission.resolved', requestId, decision });
      return decision;
    };

    return decide().then(decision =>
      decision === 'reject'
        ? { outcome: { outcome: 'reject_once', optionId: 'reject-once' } }
        : { outcome: { outcome: 'allow_once', optionId: 'allow-once' } }
    );
  }

  /** DataForge 插件事件 → 主会话时间线。子工具保留 dispatch/child 关联，供递归展示。 */
  private onDataForgePluginEvent(event: Record<string, unknown>): void {
    const sessionId = String(event.dataforgeSessionId ?? event.parentSessionId ?? '');
    if (!sessionId) return;
    const run = this.runs.get(sessionId);
    if (!run || run.aborted) return;

    const type = String(event.type ?? '');
    const isSubagentLifecycle = type.startsWith('subagent.');
    const isChildTool = type.startsWith('tool.') && !!event.dispatchId && !!event.childSessionId && event.childSessionId !== sessionId;
    const callId = String(event.callId ?? event.dispatchId ?? newId('df'));
    const dispatchId = typeof event.dispatchId === 'string' ? event.dispatchId : undefined;
    const childSessionId = typeof event.childSessionId === 'string' ? event.childSessionId : undefined;
    const agentId = typeof event.agentId === 'string' ? event.agentId : undefined;

    if (type === 'tool.started' || type === 'subagent.started') {
      const name = isSubagentLifecycle ? 'subagent' : String(event.tool ?? 'tool');
      const input = (event.input && typeof event.input === 'object' && !Array.isArray(event.input)
        ? event.input
        : isSubagentLifecycle ? { agentId } : {}) as Record<string, unknown>;
      const metadata = {
        ...(dispatchId ? { dispatchId } : {}),
        ...(childSessionId ? { childSessionId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(isChildTool ? { role: 'child' as const } : {})
      };
      let part = run.assistant.parts.find(
        item => item.type === 'tool' && item.callId === callId &&
          (!isChildTool || !item.metadata?.dispatchId || item.metadata.dispatchId === dispatchId)
      ) as (AgentPart & { type: 'tool' }) | undefined;
      if (part) {
        // ACP 可能先于插件发出同名 tool_call；补齐业务输入与父子关系，避免重复行。
        part.name = name;
        part.input = { ...part.input, ...input };
        part.metadata = { ...part.metadata, ...metadata };
        part.title = name;
      } else {
        part = {
          type: 'tool', id: newId('prt'), sessionId, messageId: run.assistant.id,
          callId, name, input, status: 'running', title: name,
          metadata, startedAt: Date.now()
        };
        run.assistant.parts.push(part);
      }
      this.emit({ type: 'part.updated', part: clone(part) });
      return;
    }

    if (type === 'tool.succeeded' || type === 'tool.failed' ||
      type === 'subagent.completed' || type === 'subagent.failed' || type === 'subagent.cancelled') {
      const part = run.assistant.parts.find(
        item => item.type === 'tool' && item.callId === callId &&
          (!isChildTool || item.metadata?.dispatchId === dispatchId)
      ) as (AgentPart & { type: 'tool' }) | undefined;
      if (!part) return;
      const failed = type === 'tool.failed' || type === 'subagent.failed' || type === 'subagent.cancelled';
      part.status = failed ? 'error' : 'completed';
      if (typeof event.output === 'string') {
        part.output = event.output;
      } else if (event.output !== undefined && event.output !== null) {
        try {
          part.output = JSON.stringify(event.output, null, 2).slice(0, 8000);
        } catch {
          // 不可序列化的事件负载保留上一次输出，不影响状态收敛。
        }
      }
      part.error = failed
        ? String(event.error ?? event.output ?? (type === 'subagent.cancelled' ? '子智能体已停止' : '工具执行失败'))
        : undefined;
      part.endedAt = Date.now();
      if (dispatchId || childSessionId) {
        part.metadata = {
          ...part.metadata,
          ...(dispatchId ? { dispatchId } : {}),
          ...(childSessionId ? { childSessionId } : {})
        };
      }
      this.emit({ type: 'part.updated', part: clone(part) });
    }
  }

  private onUpdate(params: any): void {
    const session = this.byEngineSession.get(String(params?.sessionId ?? ''));
    if (!session) {
      return;
    }
    const run = this.runs.get(session.id);
    if (!run) {
      return;
    }
    // 用户已中断：DSH 取消是异步的，收尾阶段仍可能送来 chunk/tool_call；
    // 不再写入时间线，避免“点了停止还在继续输出”。
    if (run.aborted) {
      return;
    }
    const update = params?.update;
    if (!update || typeof update !== 'object') {
      return;
    }

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const delta = contentText(update.content);
        if (!delta) {
          return;
        }
        if (!run.text) {
          run.text = {
            type: 'text',
            id: newId('prt'),
            sessionId: session.id,
            messageId: run.assistant.id,
            text: ''
          };
          run.assistant.parts.push(run.text);
          this.emit({ type: 'part.updated', part: clone(run.text) });
        }
        run.text.text += delta;
        this.emit({
          type: 'part.delta',
          sessionId: session.id,
          messageId: run.assistant.id,
          partId: run.text.id,
          channel: 'text',
          delta
        });
        return;
      }
      case 'agent_thought_chunk': {
        const delta = contentText(update.content);
        if (!delta) {
          return;
        }
        if (!run.reasoning) {
          run.reasoning = {
            type: 'reasoning',
            id: newId('prt'),
            sessionId: session.id,
            messageId: run.assistant.id,
            text: ''
          };
          run.assistant.parts.push(run.reasoning);
          this.emit({ type: 'part.updated', part: clone(run.reasoning) });
        }
        run.reasoning.text += delta;
        this.emit({
          type: 'part.delta',
          sessionId: session.id,
          messageId: run.assistant.id,
          partId: run.reasoning.id,
          channel: 'reasoning',
          delta
        });
        return;
      }
      case 'tool_call': {
        const part: AgentPart = {
          type: 'tool',
          id: newId('prt'),
          sessionId: session.id,
          messageId: run.assistant.id,
          callId: String(update.toolCallId ?? newId('call')),
          name: String(update.title ?? 'tool'),
          input: toolInput(update.rawInput),
          status: 'running',
          title: String(update.title ?? 'tool'),
          startedAt: Date.now()
        };
        run.assistant.parts.push(part);
        this.emit({ type: 'part.updated', part: clone(part) });
        return;
      }
      case 'tool_call_update': {
        const callId = String(update.toolCallId ?? '');
        const part = run.assistant.parts.find(
          candidate => candidate.type === 'tool' && candidate.callId === callId
        ) as (AgentPart & { type: 'tool' }) | undefined;
        if (!part) {
          return;
        }
        const rawStatus = String(update.status ?? 'completed');
        const active = rawStatus === 'pending' || rawStatus === 'in_progress' || rawStatus === 'running';
        part.status = rawStatus === 'failed' || rawStatus === 'error'
          ? 'error'
          : active ? (rawStatus === 'pending' ? 'pending' : 'running') : 'completed';
        if (update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)) {
          part.input = { ...part.input, ...(update.rawInput as Record<string, unknown>) };
        }
        const output = toolOutput(update.content);
        if (output) part.output = output;
        if (part.status === 'error') {
          part.error = output || '工具调用失败';
        } else if (part.status === 'completed') {
          part.error = undefined;
          part.endedAt = Date.now();
        }
        this.emit({ type: 'part.updated', part: clone(part) });
        return;
      }
      case 'usage_update': {
        if (typeof update.used === 'number') {
          run.used = update.used;
        }
        if (typeof update.size === 'number') {
          run.contextSize = update.size;
        }
        return;
      }
      default:
        return;
    }
  }
}
