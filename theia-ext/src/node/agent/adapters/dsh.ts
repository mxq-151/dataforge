/**
 * dsh 适配器：直接消费 ACP，不再经过 HTTP 桥。
 *
 * - 进程由 SidecarSupervisor 管理，Adapter 只负责协议与会话映射。
 * - 事件映射为应用领域模型；历史由 TranscriptStore 持久化。
 */
import { randomUUID } from 'node:crypto';
import type {
  AgentEvent,
  AgentMessage,
  AgentModelRef,
  AgentPart,
  AgentSession,
  EngineCapabilities,
  EngineKind,
  EngineStatus,
  PermissionRequest,
  RevertResult
} from '../../../common/agent/domain.js';
import type {
  AgentEngine,
  CreateSessionInput,
  EngineRuntimeConfig,
  HistoryQuery,
  PromptInput,
  PromptResult,
  RevertOptions
} from '../../../common/agent/engine.js';
import { DSH_CAPABILITIES } from '../../../common/agent/engine.js';
import { RevertCoordinator } from '../rollback/revert-coordinator.js';
import { cleanupSessionRollback } from '../rollback/rollback-store.js';
import { RevertError, REVERT_ERROR_CODES } from '../rollback/revert-error.js';
import { TurnCheckpointTracker } from '../rollback/turn-checkpoints.js';
import { WorkspaceHashCache } from '../rollback/workspace-checkpoint.js';
import { AcpClient } from '../../dsh/acp-client.js';
import type { SidecarSupervisor } from '../supervisor.js';
import { SidecarSupervisor as DefaultSupervisor } from '../supervisor.js';
import type { TranscriptStore } from '../store.js';
import { buildDshPlan, createDshSpec, DSH_ENGINE_ID, resolveDshPlugins, toDshProvider } from '../engines/dsh-spec.js';
import { resolveDshAgentMode, type DshAgentMode } from '@dataforge/contracts/agent/dsh-session-context';
import { DshContextBridge } from '../../dsh/context-bridge.js';
import { removeDshSessionContext, writeDshSessionContext } from './session-context-writer.js';

interface RunState {
  assistant: AgentMessage;
  text?: AgentPart & { type: 'text' };
  /** 当前打开的思考分段：工具调用/正文开始即关闭，下一段思考另起新 part（时间线按序穿插）。 */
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
  private readonly hashCache = new WorkspaceHashCache();
  private bridgeEventUnsubscribe?: () => void;
  private startPromise?: Promise<EngineStatus>;

  constructor(options: { store: TranscriptStore; supervisor?: SidecarSupervisor }) {
    this.store = options.store;
    this.supervisor = options.supervisor ?? new DefaultSupervisor();
  }

  /** token 刷新只改内存；下一轮 prompt 会写入 bridge 的新上下文。 */
  updateBackendContext(backend: { host?: string; authToken?: string }): void {
    if (!this.config) return;
    this.config = {
      ...this.config,
      backend: { ...(this.config.backend ?? {}), ...backend }
    };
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
    if (this.started && this.status().state === 'ready') return this.status();
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal(config).finally(() => { this.startPromise = undefined; });
    return this.startPromise;
  }

  private async startInternal(config: EngineRuntimeConfig): Promise<EngineStatus> {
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
      if (this.client !== client) return;
      this.started = false;
      this.client = undefined;
      // 非正常退出同样使旧进程的 ACP id 失效；不能只在显式 stop() 清理。
      this.byEngineSession.clear();
      this.permissions.clear();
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
    // 主动停止前先解绑 client：否则子进程退出会触发 onExit 误发 engine.error(DSH_EXITED)。
    const client = this.client;
    this.client = undefined;
    await this.supervisor.stop(DSH_ENGINE_ID);
    client?.dispose();
    this.bridgeEventUnsubscribe?.();
    this.bridgeEventUnsubscribe = undefined;
    await this.contextBridge.stop();
    // ACP session id 只对当前 dsh 进程有效。清空进程内映射，下一轮必须
    // 先尝试 resume；resume 失败时新建，不能把旧 id 直接发给重启后的进程。
    this.byEngineSession.clear();
    this.permissions.clear();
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
    if (this.client && this.started) return this.client;
    if (this.config) {
      // 崩溃后 supervisor 可能已自动拉起新进程；这里重新绑定 ACP 并 initialize。
      await this.start(this.config);
      if (this.client && this.started) return this.client;
    }
    throw new Error('dsh 引擎未启动');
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
      removeDshSessionContext(this.dshHome, session.engineSessionId);
      this.byEngineSession.delete(session.engineSessionId);
    }
    this.sessions.delete(id);
    this.store.deleteSession(id);
    if (session.directory) {
      cleanupSessionRollback(session.directory, id);
    }
    this.emit({ type: 'session.deleted', sessionId: id });
  }

  async getMessages(id: string, query: HistoryQuery = {}): Promise<AgentMessage[]> {
    return this.store.getMessages(id, query);
  }

  async prompt(sessionId: string, input: PromptInput & { suppressTranscript?: boolean }): Promise<PromptResult> {
    let client = await this.requireClient();
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }
    if (session.status === 'busy') {
      throw new Error('当前会话仍在执行中，请等待或先中断');
    }
    const turnId = `turn_${randomUUID()}`;
    const mode = resolveDshAgentMode(input);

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

    // prompt 前检查点：扫描受管产物与 .vds 状态（失败自动降级，不阻塞对话）
    const rollbackTracker = suppressTranscript
      ? undefined
      : new TurnCheckpointTracker({
          workspace: session.directory,
          dshHome: this.dshHome,
          dataforgeSessionId: sessionId,
          userMessageId: user.id,
          turnId,
          promptText: text,
          cache: this.hashCache
        });
    if (rollbackTracker) {
      await rollbackTracker.begin(session.engineSessionId);
    }

    try {
      const acpSessionId = await this.ensureAcpSession(session);
      rollbackTracker?.bindAcpSession(acpSessionId);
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
      this.writeSessionContext(session, input, acpSessionId, turnId, mode);
      // ensureAcpSession 期间进程可能再次退出；不能继续使用函数开头的旧 client。
      if (this.client !== client || !this.started) {
        client = await this.requireClient();
      }
      try {
        await client.request('session/prompt', {
          sessionId: acpSessionId,
          prompt: [{ type: 'text', text }]
        }, 15 * 60_000);
      } catch (error) {
        if (this.client === client && this.started) throw error;
        // 进程代际已变化：重建 ACP 会话绑定后只重试一次，避免重复执行成功请求。
        // 只有传输层在写出前失败时才应重试；无法判断是否已受理时直接交给下一轮。
        const message = error instanceof Error ? error.message : String(error);
        if (!/dsh (?:客户端未启动|进程已退出|客户端已释放)/.test(message)) throw error;
        client = await this.requireClient();
        const recoveredAcpId = await this.ensureAcpSession(session);
        rollbackTracker?.bindAcpSession(recoveredAcpId);
        this.writeSessionContext(session, input, recoveredAcpId, turnId, mode);
        await client.request('session/prompt', {
          sessionId: recoveredAcpId,
          prompt: [{ type: 'text', text }]
        }, 15 * 60_000);
      }

      // 收尾把所有文本/思考分段重新下发一次，前端以存储内容为准（覆盖流式累积）。
      // 旧实现只下发唯一的 run.reasoning；分段后这里必须覆盖每一段。
      for (const part of assistant.parts) {
        if (part.type === 'text' || part.type === 'reasoning') {
          this.emit({ type: 'part.updated', part: clone(part) });
        }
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
      assistant.status = run.aborted ? 'aborted' : 'completed';
      assistant.completedAt = Date.now();
      this.emit({ type: 'message.updated', message: clone(assistant) });

      session.status = 'idle';
      session.updatedAt = Date.now();
      this.store.upsertSession(session);
      this.store.touchMessage(sessionId);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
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
      return {
        messageId: assistant.id,
        status: run.aborted ? 'aborted' : 'error',
        error: { code: 'DSH_PROMPT_FAILED', message }
      } as PromptResult;
    } finally {
      try {
        await rollbackTracker?.finish();
      } catch (error) {
        console.warn('[dsh-adapter] 回滚检查点收尾失败（忽略）', error);
      }
      // 检查点收尾完成前保持 run 存活，避免并发的 revert 抢在 post 清单写入前执行
      this.runs.delete(sessionId);
      this.contextBridge.clearRunContext(sessionId, turnId);
    }
  }

  /** 回滚到指定用户消息：对话上下文与文件变更（默认同时回滚）。 */
  async revert(
    sessionId: string,
    messageId: string,
    partIdOrOptions?: string | RevertOptions
  ): Promise<RevertResult> {
    if (!this.config || this.status().state !== 'ready') {
      throw new RevertError(REVERT_ERROR_CODES.FAILED, 'Agent 引擎未就绪，无法执行回滚', 409);
    }
    const coordinator = new RevertCoordinator({
      store: this.store,
      dshHome: this.dshHome,
      hashCache: this.hashCache,
      assertNoActiveSessions: () => this.assertNoActiveSessions(),
      closeAcpSession: async acpSessionId => {
        if (this.client && this.started) {
          await this.client.request('session/close', { sessionId: acpSessionId }, 10_000);
        }
      },
      stopEngine: async () => {
        await this.stop();
      },
      startEngine: async () => {
        if (!this.config) throw new Error('缺少引擎配置');
        await this.start(this.config);
      },
      resumeAcpSession: async (acpSessionId, cwd) => {
        const client = await this.requireClient();
        await client.request('session/resume', { sessionId: acpSessionId, cwd }, 30_000);
      },
      applySessionState: (id, patch, activeAcpSessionId) => {
        const current = this.store.getSession(id);
        if (!current) return;
        const next: AgentSession = {
          ...current,
          ...(patch.engineSessionId !== undefined ? { engineSessionId: patch.engineSessionId } : {}),
          ...(patch.updatedAt !== undefined ? { updatedAt: patch.updatedAt } : {})
        };
        this.store.upsertSession(next);
        this.sessions.set(id, next);
        if (activeAcpSessionId && next.engineSessionId === activeAcpSessionId) {
          this.byEngineSession.set(activeAcpSessionId, next);
        }
        this.emit({ type: 'session.updated', session: clone(next) });
      },
      emit: event => this.emit(event)
    });
    return coordinator.revert(sessionId, messageId, partIdOrOptions);
  }

  /** 回滚前置检查：任一会话 busy/retrying、存在进行中 run 或待处理权限请求都视为活跃。 */
  private assertNoActiveSessions(): void {
    const activeSessionIds = new Set<string>();
    for (const session of this.store.listSessions()) {
      if (session.status === 'busy' || session.status === 'retrying') {
        activeSessionIds.add(session.id);
      }
    }
    for (const sessionId of this.runs.keys()) activeSessionIds.add(sessionId);
    for (const pending of this.permissions.values()) {
      if (pending.sessionId) activeSessionIds.add(pending.sessionId);
    }
    if (activeSessionIds.size > 0) {
      throw new RevertError(
        REVERT_ERROR_CODES.ACTIVE_SESSIONS,
        `当前有 ${activeSessionIds.size} 个会话正在执行或等待处理，请等待完成或中断后再回滚`,
        409
      );
    }
  }

  /** 适配器只提供当前会话、输入与运行配置；上下文构造和落盘由独立模块负责。 */
  private writeSessionContext(
    session: AgentSession,
    input: PromptInput,
    acpSessionId: string,
    turnId: string,
    mode: DshAgentMode,
  ): void {
    writeDshSessionContext(this.contextBridge, {
      dshHome: this.dshHome,
      session,
      input,
      acpSessionId,
      turnId,
      mode,
      backend: input.backend ?? this.config?.backend,
      identity: input.identity ?? this.config?.identity
    });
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
        // 正文开始同样是思考段边界：后续思考不属于当前段。
        run.reasoning = undefined;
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
        // 每个步骤（两次工具调用之间）的思考独立成一个 reasoning part：
        // 之前只在首轮创建、全程追加，导致一轮内所有步骤的思考合并成一大块
        // （流式与历史回放共用这份 parts，表现一致）。段指针在工具调用/正文
        // 开始时关闭，这里遇到已关闭的段就另起新 part 追加到时间线末尾。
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
        // 工具调用开启新步骤：关闭当前思考段，下一个 thought chunk 另起一段。
        // ACP 事件与思考流同序，是可靠的分段边界；插件桥事件为乱序旁路，不在其上分段。
        run.reasoning = undefined;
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
