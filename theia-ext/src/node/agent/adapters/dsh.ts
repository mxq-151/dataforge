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

  /** 预检失败时尚未写消息/启动 turn，允许 opencode 安全接管。 */
  async preflightDocsPrompt(sessionId: string, input: PromptInput): Promise<{ safeForOpencode: true }> {
    if (input.agent !== 'docs-agent' || this.config?.agentKit?.codedRuntime !== 'dsh') {
      return { safeForOpencode: true };
    }
    let runtime: DshRunRuntime | undefined;
    try {
      const session = this.store.getSession(sessionId);
      if (!session) throw new Error(`会话不存在: ${sessionId}`);
      runtime = await this.requireRunRuntime();
      if (!this.client || !this.started) throw new Error('dsh 引擎未启动');
      return { safeForOpencode: true };
    } catch (error) {
      // DSH 不可用时，只有确认本会话从未发生 DSH 写入/child 才允许 opencode
      // 预检回退；无法读取标记时按“可能已写”fail closed。
      if (runtime) {
        const mark = runtime.getSessionMark(sessionId) ?? runtime.getRunLock(sessionId);
        if (mark?.writeOccurred || (mark?.childCount ?? 0) > 0) {
          const blocked = new Error('E_DSH_WRITE_OCCURRED: 当前会话已有 DSH 写入/子 Agent，DSH 不可用时禁止自动切换 opencode 重放');
          (blocked as Error & { code?: string }).code = 'E_DSH_WRITE_OCCURRED';
          throw blocked;
        }
      }
      const wrapped = error instanceof Error ? error : new Error(String(error));
      // runtime 加载失败也发生在任何消息/模型动作之前，可在零写入前提下回退；
      // 真正进入 prompt 后的错误不经过这个预检函数。
      (wrapped as Error & { phase?: string }).phase = 'preflight';
      throw wrapped;
    }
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

  /** opencode 委托前调用：只做无副作用的运行时/写后检查。 */
  async prepareDocsDelegate(sessionId: string, input: PromptInput): Promise<void> {
    await this.preflightDocsPrompt(sessionId, input);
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
    this.emit({ type: 'session.deleted', sessionId: id });
  }

  async getMessages(id: string, query: HistoryQuery = {}): Promise<AgentMessage[]> {
    return this.store.getMessages(id, query);
  }

  async prompt(sessionId: string, input: PromptInput & { suppressTranscript?: boolean }): Promise<PromptResult> {
    const client = await this.requireClient();
    const docsMode = input.agent === 'docs-agent' && this.config?.agentKit?.codedRuntime === 'dsh';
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
      docsTurnId = docsMode
        ? await this.beginDocsTurn(session, input, acpSessionId, this.preparedDocs.get(sessionId))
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

  /** docs coded-agent 使用 schemaVersion=2 的可信信封，不把凭据写入文件。 */
  private async beginDocsTurn(
    session: AgentSession,
    input: PromptInput,
    acpSessionId: string,
    prepared?: PreparedDocsRun,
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
      taskProfile: 'req-doc',
      agentId: 'docs-agent',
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
    const dir = path.join(this.dshHome, 'dataforge-tasks');
    fs.mkdirSync(dir, { recursive: true });
    const context = [
      `工作目录: ${session.directory}`,
      `会话标题: ${session.title || '未命名'}`,
      `任务: ${profile.label}`
    ].join('\n');
    // 原子写：插件每个模型 step 都会读这个文件，半截 JSON 会让当步工具集为空。
    const target = path.join(dir, `${acpSessionId}.json`);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(
      temp,
      `${JSON.stringify(
        {
          taskProfile: profile.id,
          label: profile.label,
          systemPrompt: profile.systemPrompt,
          outputContract: profile.outputContract,
          dataTools: profile.dataTools,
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
      await this.client.request('session/cancel', { sessionId: session.engineSessionId }, 10_000);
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

  /** dataforge-docs 插件事件 → 现有 AgentEvent/tool part 投影。 */
  private onDataForgePluginEvent(event: Record<string, unknown>): void {
    const sessionId = String(event.dataforgeSessionId ?? '');
    if (!sessionId) return;
    const session = this.store.getSession(sessionId);
    const run = this.runs.get(sessionId);
    if (!run) return;
    const type = String(event.type ?? '');
    const callId = String(event.callId ?? event.dispatchId ?? newId('df'));
    if (type === 'tool.started' || type === 'subagent.started') {
      const part: AgentPart & { type: 'tool' } = {
        type: 'tool', id: newId('prt'), sessionId, messageId: run.assistant.id,
        callId, name: type === 'subagent.started' ? 'subagent' : String(event.tool ?? 'tool'),
        input: { agentId: event.agentId }, status: 'running',
        title: type === 'subagent.started' ? `子智能体 ${String(event.agentId ?? '')}` : String(event.tool ?? ''),
        startedAt: Date.now()
      };
      run.assistant.parts.push(part);
      this.emit({ type: 'part.updated', part: clone(part) });
      return;
    }
    if (type === 'tool.succeeded' || type === 'tool.failed' || type === 'subagent.completed') {
      const part = run.assistant.parts.find(item => item.type === 'tool' && item.callId === callId) as
        (AgentPart & { type: 'tool' }) | undefined;
      if (!part) return;
      const failed = type === 'tool.failed';
      part.status = failed ? 'error' : 'completed';
      part.output = String(event.output ?? '');
      part.error = failed ? String(event.error ?? event.output ?? '工具执行失败') : undefined;
      part.endedAt = Date.now();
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
        part.status = update.status === 'failed' ? 'error' : 'completed';
        part.output = toolOutput(update.content) || (part.status === 'error' ? '工具调用失败' : '');
        part.error = part.status === 'error' ? part.output : undefined;
        part.endedAt = Date.now();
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
