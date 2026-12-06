/**
 * opencode 2.4 Node 适配器：Supervisor 启动 + Basic 鉴权 REST/SSE。
 *
 * 2.4 的 prompt/command 只负责入队，最终 assistant 消息要通过 wait、事件和
 * message.list 获取。所有 wire any 都集中在本文件边界，映射后只暴露领域模型。
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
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
  QuestionInfo
} from '../../../common/agent/domain.js';
import type {
  AgentEngine,
  CreateSessionInput,
  EngineRuntimeConfig,
  HistoryQuery,
  PromptInput,
  PromptResult
} from '../../../common/agent/engine.js';
import { ALL_CAPABILITIES } from '../../../common/agent/engine.js';
import type { SidecarSupervisor } from '../supervisor.js';
import { SidecarSupervisor as DefaultSupervisor } from '../supervisor.js';
import type { TranscriptStore } from '../store.js';
import { createOpencodeSpec, opencodeBaseUrl, OPENCODE_ENGINE_ID } from '../engines/opencode-spec.js';
import { forgetOpencodePassword, getOpencodeAuthHeader, getOpencodeClient, getOpencodePassword } from '../engines/opencode-connection.js';
import { CodeAgentHost, type HiddenLlmCompletion, type HiddenLlmUsage } from '../code-agent-host.js';
import { loadDshRunRuntime, type DshRunRuntime } from '../dsh-run-runtime.js';

const CODE_AGENT_IDS = ['docs-agent', 'code-agent', 'onto-agent', 'task-agent', 'data-agent'];

const OPENCODE_CAPABILITIES: EngineCapabilities = {
  ...ALL_CAPABILITIES,
  todos: false,
  subagents: false,
  structuredOutput: false
};

const PROMPT_TIMEOUT_MS = 30 * 60_000;
const HISTORY_PAGE_LIMIT = 100;
const MAX_HISTORY_PAGES = 20;

interface RunState {
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  error?: string;
  assistantMessageId?: string;
}

interface PendingForm {
  sessionId: string;
  fields: any[];
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function errorMessage(error: any): string {
  return String(error?.data?.message ?? error?.message ?? error ?? 'opencode 错误');
}

function toolOutput(content: any): string | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const parts = content.map((item: any) => {
    if (item?.type === 'text') {
      return String(item.text ?? '');
    }
    if (item?.type === 'file') {
      return String(item.uri ?? item.name ?? '');
    }
    return '';
  }).filter(Boolean);
  return parts.length ? parts.join('\n') : undefined;
}

function normalizeToolStatus(status: unknown): 'pending' | 'running' | 'completed' | 'error' {
  switch (status) {
    case 'running':
      return 'running';
    case 'completed':
      return 'completed';
    case 'error':
      return 'error';
    default:
      // streaming / 未开始执行
      return 'pending';
  }
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * 汇总一次隐藏会话中的 assistant 消息。runner 每步新建会话，所以这里的
 * input/output/cache 可以准确归属到该次决策（包括 opencode 内部多次模型往返）。
 */
function summarizeHiddenUsage(messages: Array<{ info: any }>): HiddenLlmUsage | undefined {
  const withTokens = messages.filter(message => message.info?.tokens);
  if (!withTokens.length) return undefined;
  const total: HiddenLlmUsage = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    cost: 0,
    messages: withTokens.length,
    messageIds: []
  };
  for (const { info } of withTokens) {
    const tokens = info.tokens ?? {};
    const input = numberValue(tokens.input);
    const output = numberValue(tokens.output);
    const reasoning = numberValue(tokens.reasoning);
    const cacheRead = numberValue(tokens.cache?.read);
    const cacheWrite = numberValue(tokens.cache?.write);
    total.input += input;
    total.output += output;
    total.reasoning += reasoning;
    total.cacheRead += cacheRead;
    total.cacheWrite += cacheWrite;
    total.total += numberValue(tokens.total) || input + output + reasoning + cacheRead + cacheWrite;
    total.cost += numberValue(info.cost);
    if (info.id) total.messageIds!.push(String(info.id));
    if (!total.modelId && info.model?.id) {
      total.modelId = String(info.model.id);
      total.providerId = String(info.model.providerID ?? info.model.provider ?? '') || null;
    }
  }
  return total;
}

function mapTokens(tokens: any): AgentMessage['tokens'] | undefined {
  if (!tokens) {
    return undefined;
  }
  return {
    input: tokens.input ?? 0,
    output: tokens.output ?? 0,
    reasoning: tokens.reasoning ?? 0,
    cacheRead: tokens.cache?.read ?? 0,
    cacheWrite: tokens.cache?.write ?? 0,
    total: tokens.total
  };
}

function modelRef(model: any): AgentModelRef | undefined {
  if (!model?.id) {
    return undefined;
  }
  return {
    provider: String(model.providerID ?? model.provider ?? ''),
    id: String(model.id),
    ...(model.variant ? { variant: String(model.variant) } : {})
  };
}

function mapContentParts(info: any, sessionId: string, messageId: string): AgentPart[] {
  const parts: AgentPart[] = [];
  let textOrdinal = 0;
  let reasoningOrdinal = 0;
  for (const content of Array.isArray(info.content) ? info.content : []) {
    if (content?.type === 'text') {
      const ordinal = textOrdinal++;
      parts.push({
        type: 'text',
        id: `${messageId}:text:${ordinal}`,
        sessionId,
        messageId,
        text: String(content.text ?? '')
      });
    } else if (content?.type === 'reasoning') {
      const ordinal = reasoningOrdinal++;
      parts.push({
        type: 'reasoning',
        id: `${messageId}:reasoning:${ordinal}`,
        sessionId,
        messageId,
        text: String(content.text ?? '')
      });
    } else if (content?.type === 'tool') {
      const state = asRecord(content.state);
      const time = asRecord(content.time);
      const stateError = asRecord(state.error);
      const stateMetadata = asRecord(state.metadata);
      parts.push({
        type: 'tool',
        id: String(content.id),
        sessionId,
        messageId,
        callId: String(content.id),
        name: String(content.name ?? 'tool'),
        input: asRecord(state.input ?? content.input),
        status: normalizeToolStatus(state.status),
        title: typeof stateMetadata.title === 'string' ? stateMetadata.title : String(content.name ?? ''),
        output: toolOutput(state.content) ?? (typeof state.output === 'string' ? state.output : undefined),
        error: state.error ? String(stateError.message ?? state.error) : undefined,
        startedAt: typeof time.created === 'number' ? time.created : undefined,
        endedAt: typeof time.completed === 'number' ? time.completed : undefined
      });
    }
  }
  return parts;
}

function mapMessage(info: any, sessionId: string): AgentMessage | null {
  if (!info?.id || !info.type) {
    return null;
  }
  const messageId = String(info.id);
  const createdAt = Number(info.time?.created ?? Date.now());
  if (info.type === 'user') {
    const parts: AgentPart[] = [{
      type: 'text',
      id: `${messageId}:text:0`,
      sessionId,
      messageId,
      text: String(info.text ?? '')
    }];
    for (const file of Array.isArray(info.files) ? info.files : []) {
      const uri = String(file?.uri ?? file?.source?.uri ?? file?.path ?? '');
      if (uri) {
        parts.push({
          type: 'file',
          id: `${messageId}:file:${parts.length}`,
          sessionId,
          messageId,
          path: uri,
          mime: file.mime
        });
      }
    }
    return {
      id: messageId,
      sessionId,
      role: 'user',
      createdAt,
      completedAt: Number(info.time?.completed ?? createdAt),
      status: 'completed',
      parts
    };
  }
  if (info.type === 'system') {
    return {
      id: messageId,
      sessionId,
      role: 'system',
      createdAt,
      completedAt: createdAt,
      status: 'completed',
      parts: [{ type: 'text', id: `${messageId}:text:0`, sessionId, messageId, text: String(info.text ?? '') }]
    };
  }
  if (info.type !== 'assistant') {
    // model-switched / compaction / idle 等不是可展示的对话消息；其状态由
    // session/execution 事件处理，避免产生空气泡。
    return null;
  }

  const finished = !!info.finish || !!info.time?.completed;
  const failed = info.finish === 'error' || info.error;
  const parts = mapContentParts(info, sessionId, messageId);
  const tokens = mapTokens(info.tokens);
  if (finished && tokens) {
    parts.push({ type: 'step', id: `${messageId}:usage`, sessionId, messageId, tokens, cost: info.cost });
  }
  return {
    id: messageId,
    sessionId,
    role: 'assistant',
    // 时间线按 parentID 把回复挂到用户轮次；2.4.3 正常返回 parentID，缺失时前端兜底。
    parentId: info.parentID ? String(info.parentID) : undefined,
    createdAt,
    completedAt: info.time?.completed,
    status: failed ? 'error' : finished ? 'completed' : 'streaming',
    model: modelRef(info.model),
    tokens,
    parts
  };
}

function formQuestions(form: any): QuestionInfo[] {  return (Array.isArray(form?.fields) ? form.fields : []).map((field: any) => ({
    question: String(field?.title ?? field?.key ?? '请回答'),
    header: String(field?.title ?? field?.key ?? '问题'),
    options: Array.isArray(field?.options)
      ? field.options.map((option: any) => ({
          label: String(option?.label ?? option?.value ?? ''),
          description: String(option?.description ?? ''),
          value: String(option?.value ?? option?.label ?? '')
        }))
      : [],
    multiple: field?.type === 'multiselect',
    custom: field?.custom === true || field?.type === 'string'
  }));
}

export class OpencodeAdapter implements AgentEngine {
  readonly kind: EngineKind = 'opencode';
  readonly capabilities: EngineCapabilities = OPENCODE_CAPABILITIES;

  private readonly supervisor: SidecarSupervisor;
  private readonly store: TranscriptStore;
  private config?: EngineRuntimeConfig;
  private baseUrl = '';
  private started = false;
  private abort?: AbortController;
  private lastError?: EngineStatus['error'];
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly permissionSessions = new Map<string, string>();
  private readonly forms = new Map<string, PendingForm>();
  private readonly runs = new Map<string, RunState>();
  private readonly deltas = new Map<string, string>();
  private readonly messageSyncs = new Map<string, Promise<void>>();
  private readonly hiddenEngineSessions = new Set<string>();
  private readonly codeAgentHost: CodeAgentHost;
  private dshDocsDelegate?: (sessionId: string, input: PromptInput) => Promise<PromptResult>;
  private dshPreflight?: (sessionId: string, input: PromptInput) => Promise<void>;
  private runRuntime?: DshRunRuntime;

  constructor(options: { store: TranscriptStore; supervisor?: SidecarSupervisor }) {
    this.store = options.store;
    this.supervisor = options.supervisor ?? new DefaultSupervisor();
    this.codeAgentHost = new CodeAgentHost({
      store: this.store,
      emit: event => this.emit(event),
      createHiddenSession: session => this.createHiddenSession(session),
      promptHidden: (engineSessionId, prompt, signal) => this.promptHidden(engineSessionId, prompt, signal),
      deleteHiddenSession: engineSessionId => this.deleteHiddenSession(engineSessionId)
    });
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
        console.warn('[opencode-adapter] listener 异常', error);
      }
    }
  }

  async start(config: EngineRuntimeConfig): Promise<EngineStatus> {
    if (this.started && this.status().state === 'ready') {
      return this.status();
    }
    this.config = config;
    this.baseUrl = opencodeBaseUrl(config);
    const status = await this.supervisor.start(createOpencodeSpec(config), config);
    if (status.state !== 'ready') {
      this.lastError = {
        code: 'OPENCODE_START_FAILED',
        message: this.sanitize(status.lastError ?? 'opencode 启动失败')
      };
      throw new Error(this.lastError.message);
    }
    this.started = true;
    this.lastError = undefined;
    this.abort = new AbortController();
    void this.consumeEvents(this.abort.signal);
    void this.syncSessions().catch(() => {
      // 会话同步是增强能力；本地 store 仍可独立提供会话。
    });
    const current = this.status();
    this.emit({ type: 'engine.status', status: current });
    return current;
  }

  /** 登录/刷新令牌后由 service 在每轮 prompt 前同步；只保存在内存。 */
  updateBackendContext(backend: { host?: string; authToken?: string }): void {
    if (!this.config) return;
    this.config = {
      ...this.config,
      backend: { ...(this.config.backend ?? {}), ...backend }
    };
  }

  async stop(): Promise<void> {
    this.started = false;
    this.abort?.abort();
    this.abort = undefined;
    await this.supervisor.stop(OPENCODE_ENGINE_ID);
    if (this.baseUrl) {
      forgetOpencodePassword(this.baseUrl);
    }
  }

  status(): EngineStatus {
    const sidecar = this.supervisor.status(OPENCODE_ENGINE_ID);
    return {
      kind: 'opencode',
      state:
        sidecar.state === 'ready'
          ? 'ready'
          : sidecar.state === 'starting'
            ? 'starting'
            : sidecar.state === 'degraded'
              ? 'degraded'
              : sidecar.state === 'failed'
                ? 'failed'
                : 'stopped',
      pid: sidecar.pid,
      model: this.config ? { provider: this.config.model.provider, id: this.config.model.id } : undefined,
      cwd: this.config?.cwd,
      error: this.lastError,
      capabilities: this.capabilities
    };
  }

  private sanitize(message: string): string {
    const password = this.baseUrl ? getOpencodePassword(this.baseUrl) : undefined;
    const auth = this.baseUrl ? getOpencodeAuthHeader(this.baseUrl) : undefined;
    let result = message;
    if (password) {
      result = result.split(password).join('***');
    }
    if (auth) {
      result = result.split(auth).join('Basic ***');
    }
    return result;
  }

  private async request<T>(method: string, endpoint: string, body?: unknown, query?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const url = new URL(`${this.baseUrl}${endpoint}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
    const authorization = getOpencodeAuthHeader(this.baseUrl);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        signal,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(authorization ? { authorization } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      throw new Error(this.sanitize(error instanceof Error ? error.message : String(error)));
    }
    const text = await response.text();
    if (!response.ok) {
      throw new Error(this.sanitize(`opencode ${method} ${url.pathname} 失败（${response.status}）：${text.slice(0, 300)}`));
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  private engineSessionId(session: AgentSession): string {
    return session.engineSessionId ?? session.id;
  }

  private requireSession(id: string): AgentSession {
    const session = this.store.getSession(id);
    if (!session) {
      throw new Error(`会话不存在: ${id}`);
    }
    return session;
  }

  private findSessionByEngineId(engineId: string): AgentSession | undefined {
    return this.store.listSessions().find(session => this.engineSessionId(session) === engineId);
  }

  private upsertServerSession(info: any, emitCreated = false): AgentSession {
    const engineId = String(info.id);
    const existing = this.findSessionByEngineId(engineId);
    const now = Date.now();
    const directory = String(info.location?.directory ?? existing?.directory ?? this.config?.cwd ?? '');
    const session: AgentSession = {
      id: existing?.id ?? engineId,
      engine: 'opencode',
      engineSessionId: engineId,
      title: String(info.title ?? existing?.title ?? ''),
      directory,
      parentId: info.parentID ? String(info.parentID) : existing?.parentId,
      createdAt: Number(info.time?.created ?? existing?.createdAt ?? now),
      updatedAt: Number(info.time?.updated ?? existing?.updatedAt ?? now),
      status: existing?.status ?? 'idle',
      model: modelRef(info.model) ?? existing?.model ?? (this.config ? { provider: this.config.model.provider, id: this.config.model.id } : undefined),
      metadata: (info.metadata as Record<string, unknown> | undefined) ?? existing?.metadata
    };
    this.store.upsertSession(session);
    if (emitCreated && !existing) {
      this.emit({ type: 'session.created', session: clone(session) });
    } else {
      this.emit({ type: 'session.updated', session: clone(session) });
    }
    return session;
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const created = await this.request<any>('POST', '/api/session', {
      title: input.title ?? '',
      ...(input.parentId ? { parentID: input.parentId } : {}),
      // 仅靠 config.model 字符串可能回落到服务端默认模型，必须显式传入。
      model: (() => {
        const model = input.model ?? (this.config ? { provider: this.config.model.provider, id: this.config.model.id } : undefined);
        return model ? {
          id: model.id,
          providerID: model.provider,
          ...(model.variant ? { variant: model.variant } : {})
        } : undefined;
      })(),
      location: { directory: input.directory },
      ...(input.metadata ? { metadata: input.metadata } : {})
    });
    const info = created?.data ?? created;
    const session = this.upsertServerSession({
      ...info,
      location: info.location ?? { directory: input.directory },
      model: info.model ?? input.model,
      metadata: info.metadata ?? input.metadata
    }, true);
    return clone(session);
  }

  private async syncSessions(filter: { directory?: string } = {}): Promise<void> {
    if (!this.started) {
      return;
    }
    const directory = filter.directory ?? this.config?.cwd;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
      const response = await this.request<any>('GET', '/api/session', undefined, {
        directory,
        limit: HISTORY_PAGE_LIMIT,
        cursor
      });
      const list = Array.isArray(response?.data) ? response.data : Array.isArray(response) ? response : [];
      for (const info of list) {
        if (info?.id) {
          if (info?.metadata?.codeAgentHidden === true || this.hiddenEngineSessions.has(String(info.id))) {
            continue;
          }
          this.upsertServerSession(info);
        }
      }
      cursor = response?.cursor?.next ?? undefined;
      if (!cursor) {
        break;
      }
    }
  }

  async listSessions(filter: { directory?: string } = {}): Promise<AgentSession[]> {
    try {
      await this.syncSessions(filter);
    } catch {
      // 离线/旧服务端时仍返回本地缓存。
    }
    return this.store.listSessions(filter);
  }

  async getSession(id: string): Promise<AgentSession | null> {
    return this.store.getSession(id);
  }

  async updateSession(id: string, patch: { title?: string }): Promise<AgentSession> {
    const session = this.requireSession(id);
    if (patch.title !== undefined) {
      await this.request('PATCH', `/api/session/${encodeURIComponent(this.engineSessionId(session))}`, { title: patch.title });
      session.title = patch.title;
    }
    session.updatedAt = Date.now();
    this.store.upsertSession(session);
    this.emit({ type: 'session.updated', session: clone(session) });
    return session;
  }

  async deleteSession(id: string): Promise<void> {
    const session = this.store.getSession(id);
    if (!session) {
      return;
    }
    try {
      await this.request('DELETE', `/api/session/${encodeURIComponent(this.engineSessionId(session))}`);
    } catch (error) {
      console.warn('[opencode-adapter] 删除会话失败（忽略）', this.sanitize(errorMessage(error)));
    }
    this.store.deleteSession(id);
    for (const [requestId, sessionId] of this.permissionSessions) {
      if (sessionId === id) {
        this.permissionSessions.delete(requestId);
      }
    }
    this.emit({ type: 'session.deleted', sessionId: id });
  }

  private async fetchMessagePage(session: AgentSession, query: { limit?: number; cursor?: string } = {}): Promise<{ messages: AgentMessage[]; next?: string; rawCount: number }> {
    const engineId = this.engineSessionId(session);
    const response = await this.request<any>('GET', `/api/session/${encodeURIComponent(engineId)}/message`, undefined, {
      limit: query.limit ?? HISTORY_PAGE_LIMIT,
      order: 'asc',
      ...(query.cursor ? { cursor: query.cursor } : {})
    });
    const list = Array.isArray(response?.data) ? response.data : Array.isArray(response) ? response : [];
    const messages: AgentMessage[] = [];
    for (const info of list) {
      const mapped = mapMessage(info, session.id);
      if (mapped) {
        const previous = this.store.getMessages(session.id).find(message => message.id === mapped.id);
        this.store.upsertMessage(mapped);
        this.emit({ type: previous ? 'message.updated' : 'message.created', message: clone(mapped) });
        for (const part of mapped.parts) {
          if (part.type === 'tool' || part.type === 'step') {
            this.emit({ type: 'part.updated', part: clone(part) });
          }
        }
        messages.push(mapped);
      }
    }
    return { messages, rawCount: list.length, next: response?.cursor?.next ?? undefined };
  }

  private syncMessages(session: AgentSession, limit = HISTORY_PAGE_LIMIT, allPages = false): Promise<void> {
    const key = session.id;
    const existing = this.messageSyncs.get(key);
    if (existing) {
      return existing;
    }
    const task = this.syncMessagesUnlocked(session, limit, allPages).finally(() => this.messageSyncs.delete(key));
    this.messageSyncs.set(key, task);
    return task;
  }

  private async syncMessagesUnlocked(session: AgentSession, limit = HISTORY_PAGE_LIMIT, allPages = false): Promise<void> {
    let cursor: string | undefined;
    let count = 0;
    const visited = new Set<string>();
    const seenMessageIds = new Set(this.store.getMessages(session.id).map(message => message.id));
    for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
      const pageLimit = Math.min(HISTORY_PAGE_LIMIT, Math.max(1, limit - count));
      const result = await this.fetchMessagePage(session, { limit: pageLimit, cursor });
      let newMessages = 0;
      for (const message of result.messages) {
        if (!seenMessageIds.has(message.id)) {
          seenMessageIds.add(message.id);
          newMessages++;
        }
      }
      count += newMessages;
      const next = result.next;
      // cursor.next 在末页也可能非空；空页、重复 cursor、重复消息页都必须终止。
      if (!next || result.rawCount === 0 || next === cursor || visited.has(next) || (!allPages && count >= limit)) {
        break;
      }
      visited.add(next);
      cursor = next;
    }
  }

  async getMessages(id: string, query: HistoryQuery = {}): Promise<AgentMessage[]> {
    const session = this.requireSession(id);
    const local = this.store.getMessages(id, query);
    if (local.length === 0 || query.before) {
      try {
        await this.syncMessages(session, query.limit ?? 200, local.length === 0 && !query.before);
      } catch (error) {
        if (local.length === 0) {
          throw error;
        }
      }
    }
    return this.store.getMessages(id, query);
  }

  setDshDocsDelegate(
    delegate?: (sessionId: string, input: PromptInput) => Promise<PromptResult>,
    preflight?: (sessionId: string, input: PromptInput) => Promise<void>,
  ): void {
    this.dshDocsDelegate = delegate;
    this.dshPreflight = preflight;
  }

  async prompt(sessionId: string, input: PromptInput): Promise<PromptResult> {
    const session = this.requireSession(sessionId);
    const dshConfigured = input.agent === 'docs-agent' && this.config?.agentKit?.codedRuntime === 'dsh';
    if (dshConfigured) {
      try {
        await this.dshPreflight?.(sessionId, input);
        if (this.dshDocsDelegate) return await this.dshDocsDelegate(sessionId, input);
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code) : '';
        const cannotFallback = code === 'E_RUN_LOCKED' || code === 'E_DSH_WRITE_OCCURRED';
        if (cannotFallback) throw error;
        // 只有预检明确允许回退才继续；prompt 进入消息/模型阶段后的错误必须
        // 原样返回，绝不能在 DSH 可能已写入后自动换引擎重放。
        const phase = error instanceof Error && 'phase' in error
          ? String((error as { phase?: unknown }).phase)
          : this.dshDocsDelegate ? '' : 'preflight';
        if (phase !== 'preflight') {
          return {
            messageId: '',
            status: 'error',
            error: {
              code: code || 'DSH_DOCS_PROMPT_FAILED',
              message: error instanceof Error ? error.message : String(error)
            }
          };
        }
        this.emit({
          type: 'engine.error',
          error: {
            code: 'RUNTIME_FALLBACK',
            message: `DSH 预检失败，已使用 opencode：${error instanceof Error ? error.message : String(error)}`
          }
        });
      }
    }
    if (input.agent && CODE_AGENT_IDS.includes(input.agent)) {
      try {
        await this.codeAgentHost.load();
      } catch (error) {
        return {
          messageId: '',
          status: 'error',
          error: {
            code: 'CODED_AGENT_UNAVAILABLE',
            message: error instanceof Error ? error.message : String(error)
          }
        };
      }
      let releaseLock: (() => void) | undefined;
      let runtimeMarkWrite: (() => void) | undefined;
      let heartbeat: NodeJS.Timeout | undefined;
      if (dshConfigured) {
        try {
          this.runRuntime ??= await loadDshRunRuntime();
          const runtime = this.runRuntime;
          const ownerId = `opencode-fallback:${process.pid}:${randomUUID()}`;
          const now = new Date().toISOString();
          const turnId = `oc_fallback_${randomUUID()}`;
          const acquired = runtime.acquireRunLock({
            dataforgeSessionId: sessionId, turnId, engine: 'opencode', ownerId,
            startedAt: now, heartbeatAt: now, writeOccurred: false, childCount: 0
          });
          if (!acquired.acquired) {
            const locked = new Error(`E_RUN_LOCKED: 另一个执行器正在运行（engine=${acquired.current?.engine ?? 'unknown'}）`);
            (locked as Error & { code?: string }).code = 'E_RUN_LOCKED';
            throw locked;
          }
          heartbeat = setInterval(() => runtime.renewRunLock(sessionId, turnId, ownerId), 15_000);
          heartbeat.unref?.();
          releaseLock = () => {
            if (heartbeat) clearInterval(heartbeat);
            runtime.releaseRunLock(sessionId, turnId, ownerId);
          };
          runtimeMarkWrite = () => runtime.markSessionWrite(sessionId, turnId);
        } catch (error) {
          return {
            messageId: '', status: 'error',
            error: { code: 'E_RUN_LOCK_UNAVAILABLE', message: error instanceof Error ? error.message : String(error) }
          };
        }
      }
      try {
        const model = input.model ?? session.model ?? (this.config
          ? { provider: this.config.model.provider, id: this.config.model.id }
          : undefined);
        return await this.codeAgentHost.run({
          session,
          agentId: input.agent,
          input: input.input ?? defaultCodeAgentInput(input.agent, input.text),
          text: input.text,
          model,
          llm: {
            mode: this.config?.agentKit?.llm ?? 'opencode',
            ...(this.config?.agentKit?.timeoutMs ? { timeoutMs: this.config.agentKit.timeoutMs } : {}),
            model: this.config?.model ?? { provider: '', id: '' },
            global: this.config?.model.global,
            connections: this.config?.model.connections,
            reasoningEffort: this.config?.model.reasoningEffort
          },
          backend: this.config?.backend,
          identity: input.identity ?? this.config?.identity,
          ...(runtimeMarkWrite ? { onEvent: (event: { type: string }) => {
            if (/tool\.(succeeded|failed)|subagent\.started/.test(event.type)) runtimeMarkWrite?.();
          } } : {}),
          noResume: input.noResume,
          tombstonedSessionIds: input.input && Array.isArray(input.input.tombstonedSessionIds)
            ? input.input.tombstonedSessionIds.map(String)
            : undefined
        });
      } finally {
        releaseLock?.();
      }
    }
    const engineId = this.engineSessionId(session);
    const run: RunState = {};
    this.runs.set(engineId, run);
    this.setSessionStatus(session, 'busy');
    try {
      const promptModel = input.model ?? session.model ?? (this.config ? { provider: this.config.model.provider, id: this.config.model.id } : undefined);
      if (promptModel) {
        await this.setModel(sessionId, promptModel);
      }
      if (input.agent) {
        await this.request('POST', `/api/session/${encodeURIComponent(engineId)}/agent`, { agent: input.agent });
      }
      const textParts = (input.parts ?? []).filter(part => part.type === 'text').map(part => part.text);
      const files = (input.parts ?? [])
        .filter(part => part.type === 'file')
        .map(part => ({
          uri: pathToFileURL(path.resolve(part.path)).href,
          name: path.basename(part.path),
          ...(part.mime ? { mime: part.mime } : {})
        }));
      let inboxId = '';
      if (input.command) {
        await this.request('POST', `/api/session/${encodeURIComponent(engineId)}/command`, {
          name: input.command,
          text: input.text,
          ...(files.length ? { files } : {})
        });
      } else {
        const accepted = await this.request<any>('POST', `/api/session/${encodeURIComponent(engineId)}/prompt`, {
          text: input.text || textParts.join('\n'),
          ...(files.length ? { files } : {})
        });
        inboxId = String(accepted?.data?.id ?? accepted?.id ?? '');
      }

      // wait 是长轮询：返回 204 表示当前队列已进入 idle。超时只终止本次等待，
      // 不杀死服务端任务；后续事件仍会继续入库。
      await this.requestWithTimeout('POST', `/api/experimental/session/${encodeURIComponent(engineId)}/wait`, PROMPT_TIMEOUT_MS);
      await this.syncMessages(session, HISTORY_PAGE_LIMIT).catch(() => undefined);
      this.setSessionStatus(session, 'idle');
      const messageId = run.assistantMessageId ?? this.latestAssistantMessage(sessionId) ?? inboxId;
      if (run.outcome === 'failed') {
        return { messageId, status: 'error', error: { code: 'OPENCODE_EXECUTION_FAILED', message: run.error ?? 'opencode 执行失败' } };
      }
      if (run.outcome === 'interrupted') {
        return { messageId, status: 'aborted' };
      }
      const assistant = messageId ? this.store.getMessages(sessionId).find(message => message.id === messageId && message.role === 'assistant') : undefined;
      if (assistant?.status === 'error') {
        return { messageId, status: 'error', error: { code: 'OPENCODE_ASSISTANT_FAILED', message: 'opencode assistant 消息失败' } };
      }
      return { messageId, status: 'completed' };
    } catch (error) {
      const message = this.sanitize(errorMessage(error));
      this.setSessionStatus(session, 'idle');
      this.emit({ type: 'engine.error', error: { code: 'OPENCODE_PROMPT_FAILED', message } });
      return { messageId: run.assistantMessageId ?? '', status: 'error', error: { code: 'OPENCODE_PROMPT_FAILED', message } };
    } finally {
      this.runs.delete(engineId);
    }
  }

  private async createHiddenSession(session: AgentSession): Promise<string> {
    const model = session.model ?? (this.config
      ? { provider: this.config.model.provider, id: this.config.model.id }
      : undefined);
    const created = await this.request<any>('POST', '/api/session', {
      title: `[coded-agent] ${session.title || session.id}`.slice(0, 80),
      ...(model ? { model: { id: model.id, providerID: model.provider } } : {}),
      location: { directory: session.directory },
      metadata: { codeAgentHidden: true }
    });
    const id = String(created?.data?.id ?? created?.id ?? '');
    if (!id) {
      throw new Error('opencode 未返回隐藏会话 ID');
    }
    this.hiddenEngineSessions.add(id);
    // 代码智能体的 LLM 步骤只需要文本补全；尽量切到只读 plan agent，
    // 避免隐藏会话自行调用 opencode 的写盘/执行工具。
    try {
      await this.request('POST', `/api/session/${encodeURIComponent(id)}/agent`, { agent: 'plan' });
    } catch {
      // 该 opencode 版本没有 plan agent 时保持默认 agent。
    }
    return id;
  }

  private async promptHidden(engineSessionId: string, prompt: string, signal?: AbortSignal): Promise<HiddenLlmCompletion> {
    await this.request('POST', `/api/session/${encodeURIComponent(engineSessionId)}/prompt`, { text: prompt }, undefined, signal);
    await this.requestWithTimeout(
      'POST',
      `/api/experimental/session/${encodeURIComponent(engineSessionId)}/wait`,
      PROMPT_TIMEOUT_MS
    );
    const response = await this.request<any>(
      'GET',
      `/api/session/${encodeURIComponent(engineSessionId)}/message`,
      undefined,
      { limit: 100, order: 'asc' }
    );
    const list = Array.isArray(response?.data) ? response.data : Array.isArray(response) ? response : [];
    const assistantMessages: any[] = [];
    for (const item of list) {
      const info = item?.info ?? item;
      if (String(info?.role ?? item?.role ?? info?.type ?? '') !== 'assistant') continue;
      // 2.4.3 的 message.list 返回扁平消息：文本/推理在 info.content；
      // 旧版与部分端点则返回 { info, parts }。两种形态都必须兼容，
      // 否则会把真实模型回复误读为空字符串，导致 runner 连续 JSON 解析失败。
      const parts = Array.isArray(item?.parts)
        ? item.parts
        : Array.isArray(info?.parts)
          ? info.parts
          : Array.isArray(info?.content)
            ? info.content
            : [];
      const text = parts
        .filter((part: any) => part?.type === 'text')
        .map((part: any) => String(part.text ?? ''))
        .join('');
      assistantMessages.push({ info, text });
    }
    // 每次 runner 决策使用全新隐藏会话，因此全部 assistant 消息都归属于这一次 LLM 调用。
    const usage = summarizeHiddenUsage(assistantMessages);
    for (let index = assistantMessages.length - 1; index >= 0; index -= 1) {
      if (assistantMessages[index].text.trim()) {
        return { text: assistantMessages[index].text, ...(usage ? { usage } : {}) };
      }
    }
    return { text: '', ...(usage ? { usage } : {}) };
  }

  private async deleteHiddenSession(engineSessionId: string): Promise<void> {
    this.hiddenEngineSessions.delete(engineSessionId);
    try {
      await this.request('DELETE', `/api/session/${encodeURIComponent(engineSessionId)}`);
    } catch {
      // 隐藏会话清理失败不影响用户会话。
    }
  }

  private async requestWithTimeout(method: string, endpoint: string, timeoutMs: number): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('等待 opencode 本轮结束超时')), timeoutMs);
    timer.unref?.();
    try {
      await this.request<void>(method, endpoint, undefined, undefined, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private latestAssistantMessage(sessionId: string): string | undefined {
    return [...this.store.getMessages(sessionId)].reverse().find(message => message.role === 'assistant')?.id;
  }

  private setSessionStatus(session: AgentSession, status: AgentSession['status']): void {
    const current = this.store.getSession(session.id) ?? session;
    current.status = status;
    current.updatedAt = Date.now();
    this.store.upsertSession(current);
    this.emit({ type: 'session.status', sessionId: session.id, status });
  }

  /** 删除会话时同步清理 agentkit 状态/台账/brief；bundle 未加载则无操作。 */
  deleteCodeAgentSessionData(sessionId: string): void {
    this.codeAgentHost.deleteSessionData(sessionId);
  }

  async interrupt(sessionId: string): Promise<void> {
    this.codeAgentHost.interrupt(sessionId);
    const session = this.store.getSession(sessionId);
    if (!session) {
      return;
    }
    const engineId = this.engineSessionId(session);
    try {
      await this.request('POST', `/api/session/${encodeURIComponent(engineId)}/interrupt`, {});
      const run = this.runs.get(engineId);
      if (run) {
        run.outcome = 'interrupted';
      }
    } catch (error) {
      console.warn('[opencode-adapter] interrupt 失败', this.sanitize(errorMessage(error)));
    }
    this.setSessionStatus(session, 'idle');
  }

  async respondPermission(requestId: string, decision: 'once' | 'always' | 'reject'): Promise<void> {
    const sessionId = this.permissionSessions.get(requestId);
    if (!sessionId) {
      // v2 回复路径强制要求 sessionID。事件丢失时可从服务端待审批列表精确恢复，
      // 不能猜测为“当前会话”，否则可能把决策发到另一个会话。
      const candidates = this.store.listSessions().filter(session => session.engine === 'opencode');
      for (const candidate of candidates) {
        try {
          const pending = await this.request<any>('GET', `/api/session/${encodeURIComponent(this.engineSessionId(candidate))}/permission`);
          const list: any[] = Array.isArray(pending?.data) ? pending.data : Array.isArray(pending) ? pending : [];
          if (list.some((item: any) => String(item.id) === requestId)) {
            this.permissionSessions.set(requestId, candidate.id);
            break;
          }
        } catch {
          // 继续查找其他会话。
        }
      }
    }
    const resolvedSessionId = this.permissionSessions.get(requestId);
    if (!resolvedSessionId) {
      throw new Error(`审批请求缺少会话上下文: ${requestId}`);
    }
    const session = this.requireSession(resolvedSessionId);
    await this.request('POST', `/api/session/${encodeURIComponent(this.engineSessionId(session))}/permission/${encodeURIComponent(requestId)}/reply`, {
      decision
    });
    this.permissionSessions.delete(requestId);
    this.emit({ type: 'permission.resolved', requestId, decision });
  }

  async respondQuestion(requestId: string, answers: string[][], cancelled = false): Promise<void> {
    const pending = this.forms.get(requestId);
    if (!pending) {
      throw new Error(`提问请求缺少会话上下文: ${requestId}`);
    }
    const session = this.requireSession(pending.sessionId);
    const endpoint = `/api/session/${encodeURIComponent(this.engineSessionId(session))}/form/${encodeURIComponent(requestId)}`;
    if (cancelled) {
      await this.request('POST', `${endpoint}/cancel`, {});
    } else {
      const answer: Record<string, unknown> = {};
      pending.fields.forEach((field, index) => {
        // UI 回传的是 option.value；兼容旧调用方只给 label 的情况。
        const allowed = new Map<string, string>();
        for (const option of Array.isArray(field.options) ? field.options : []) {
          const value = String(option.value ?? option.label ?? '');
          allowed.set(String(option.label ?? value), value);
          allowed.set(value, value);
        }
        const values = (answers[index] ?? []).map(value => allowed.get(value) ?? value);
        const key = String(field.key ?? index);
        if (field.type === 'multiselect') {
          answer[key] = values;
        } else if (field.type === 'boolean') {
          answer[key] = values[0] === 'true';
        } else if (field.type === 'number' || field.type === 'integer') {
          answer[key] = Number(values[0] ?? 0);
        } else {
          answer[key] = values[0] ?? '';
        }
      });
      await this.request('POST', `${endpoint}/reply`, { answer });
    }
    this.forms.delete(requestId);
    this.emit({ type: 'question.resolved', requestId });
  }

  async setModel(sessionId: string, model: AgentModelRef): Promise<void> {
    const session = this.requireSession(sessionId);
    await this.request('POST', `/api/session/${encodeURIComponent(this.engineSessionId(session))}/model`, {
      model: { id: model.id, providerID: model.provider, ...(model.variant ? { variant: model.variant } : {}) }
    });
    session.model = model;
    this.store.upsertSession(session);
    this.emit({ type: 'session.updated', session: clone(session) });
  }

  async compact(sessionId: string): Promise<void> {
    const session = this.requireSession(sessionId);
    await this.request('POST', `/api/session/${encodeURIComponent(this.engineSessionId(session))}/compact`, {});
  }

  async revert(sessionId: string, messageId: string): Promise<void> {
    const session = this.requireSession(sessionId);
    const engineId = this.engineSessionId(session);
    await this.request('POST', `/api/session/${encodeURIComponent(engineId)}/revert/stage`, { messageID: messageId });
    await this.request('POST', `/api/session/${encodeURIComponent(engineId)}/revert/commit`, {});
  }

  private async consumeEvents(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const client = getOpencodeClient(this.baseUrl);
        for await (const event of client.event.subscribe({ signal })) {
          if (!signal.aborted) {
            await this.onEvent(event);
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          console.warn('[opencode-adapter] SSE 断开，1s 后重连', this.sanitize(errorMessage(error)));
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
    }
  }

  private ensureAssistantMessage(session: AgentSession, messageId: string): AgentMessage {
    const existing = this.store.getMessages(session.id).find(message => message.id === messageId);
    if (existing?.role === 'assistant') {
      return existing;
    }
    const message: AgentMessage = {
      id: messageId,
      sessionId: session.id,
      role: 'assistant',
      createdAt: Date.now(),
      status: 'streaming',
      parts: []
    };
    this.store.upsertMessage(message);
    this.emit({ type: 'message.created', message: clone(message) });
    return message;
  }

  private updateStreamingPart(session: AgentSession, messageId: string, part: AgentPart): void {
    const message = this.ensureAssistantMessage(session, messageId);
    const index = message.parts.findIndex(item => item.id === part.id);
    if (index >= 0) {
      message.parts[index] = part;
    } else {
      message.parts.push(part);
    }
    this.store.upsertMessage(message);
  }

  private onDelta(data: any, channel: 'text' | 'reasoning'): void {
    const session = this.findSessionByEngineId(String(data?.sessionID ?? ''));
    const messageId = String(data?.assistantMessageID ?? '');
    if (!session || !messageId) {
      return;
    }
    const ordinal = Number(data.ordinal ?? 0);
    const partId = `${messageId}:${channel}:${ordinal}`;
    const key = `${partId}:${channel}`;
    const accumulated = (this.deltas.get(key) ?? '') + String(data.delta ?? '');
    this.deltas.set(key, accumulated);
    const part: AgentPart = channel === 'reasoning'
      ? { type: 'reasoning', id: partId, sessionId: session.id, messageId, text: accumulated }
      : { type: 'text', id: partId, sessionId: session.id, messageId, text: accumulated };
    this.updateStreamingPart(session, messageId, part);
    const run = this.runs.get(this.engineSessionId(session));
    if (run) {
      run.assistantMessageId = messageId;
    }
    this.emit({ type: 'part.delta', sessionId: session.id, messageId, partId, channel, delta: String(data.delta ?? '') });
  }

  private onToolEvent(event: any, phase: 'called' | 'progress' | 'success' | 'failed'): void {
    const data = event?.data ?? {};
    const session = this.findSessionByEngineId(String(data.sessionID ?? ''));
    const messageId = String(data.assistantMessageID ?? '');
    const toolId = String(data.id ?? '');
    if (!session || !messageId || !toolId) {
      return;
    }
    const message = this.ensureAssistantMessage(session, messageId);
    const existing = message.parts.find(part => part.type === 'tool' && part.id === toolId);
    const old = existing?.type === 'tool' ? existing : undefined;
    const error = data.error ? errorMessage(data.error) : old?.error;
    const output = toolOutput(data.content) ?? old?.output;
    const status = phase === 'success'
      ? 'completed'
      : phase === 'failed'
        ? 'error'
        : phase === 'called' && data.executed === false
          ? 'pending'
          : 'running';
    const part: AgentPart = {
      type: 'tool',
      id: toolId,
      sessionId: session.id,
      messageId,
      callId: toolId,
      name: old?.name ?? String(data.name ?? 'tool'),
      input: asRecord(data.input ?? old?.input),
      status,
      title: old?.title ?? String(data.name ?? old?.name ?? 'tool'),
      output,
      error,
      startedAt: old?.startedAt ?? event.created,
      endedAt: phase === 'success' || phase === 'failed' ? event.created : old?.endedAt
    };
    this.updateStreamingPart(session, messageId, part);
    this.emit({ type: 'part.updated', part: clone(part) });
    if (this.runs.has(this.engineSessionId(session))) {
      this.runs.get(this.engineSessionId(session))!.assistantMessageId = messageId;
    }
  }

  private async onEvent(event: any): Promise<void> {
    // 新版顶层为 {id,created,type,location,data}；不再兼容旧 global/payload。
    const type = String(event?.type ?? '');
    const data = event?.data ?? {};
    const engineId = String(data.sessionID ?? '');
    if (engineId && this.hiddenEngineSessions.has(engineId)) {
      return;
    }
    const session = engineId ? this.findSessionByEngineId(engineId) : undefined;

    switch (type) {
      case 'session.text.delta':
        this.onDelta(data, 'text');
        return;
      case 'session.reasoning.delta':
        this.onDelta(data, 'reasoning');
        return;
      case 'session.text.ended':
      case 'session.reasoning.ended': {
        if (!session || !data.assistantMessageID) return;
        const channel = type === 'session.text.ended' ? 'text' : 'reasoning';
        const messageId = String(data.assistantMessageID);
        const ordinal = Number(data.ordinal ?? 0);
        const partId = `${messageId}:${channel}:${ordinal}`;
        const part: AgentPart = channel === 'text'
          ? { type: 'text', id: partId, sessionId: session.id, messageId, text: String(data.text ?? '') }
          : { type: 'reasoning', id: partId, sessionId: session.id, messageId, text: String(data.text ?? '') };
        this.deltas.delete(`${partId}:${channel}`);
        this.updateStreamingPart(session, messageId, part);
        this.emit({ type: 'part.updated', part: clone(part) });
        return;
      }
      case 'session.tool.input.started': {
        if (!session || !data.assistantMessageID || !data.id) return;
        const messageId = String(data.assistantMessageID);
        const toolId = String(data.id);
        const part: AgentPart = {
          type: 'tool', id: toolId, sessionId: session.id, messageId, callId: toolId,
          name: String(data.name ?? 'tool'), input: {}, status: 'running', title: String(data.name ?? 'tool'), startedAt: event.created
        };
        this.updateStreamingPart(session, messageId, part);
        this.emit({ type: 'part.updated', part: clone(part) });
        return;
      }
      case 'session.tool.called':
        this.onToolEvent(event, 'called');
        return;
      case 'session.tool.progress':
        this.onToolEvent(event, 'progress');
        return;
      case 'session.tool.success':
        this.onToolEvent(event, 'success');
        return;
      case 'session.tool.failed':
        this.onToolEvent(event, 'failed');
        return;
      case 'session.status': {
        if (!session) return;
        const status = data.status?.type === 'busy' ? 'busy' : data.status?.type === 'retry' ? 'retrying' : 'idle';
        this.setSessionStatus(session, status);
        return;
      }
      case 'session.idle': {
        if (!session) return;
        this.setSessionStatus(session, 'idle');
        void this.syncMessages(session).catch(() => undefined);
        return;
      }
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        if (!session) return;
        const run = this.runs.get(engineId);
        if (run) {
          run.outcome = type === 'session.execution.succeeded' ? 'succeeded' : type === 'session.execution.failed' ? 'failed' : 'interrupted';
          if (data.error) run.error = errorMessage(data.error);
        }
        this.setSessionStatus(session, 'idle');
        void this.syncMessages(session).catch(() => undefined);
        if (type === 'session.execution.failed') {
          this.emit({ type: 'engine.error', error: { code: 'OPENCODE_SESSION_ERROR', message: errorMessage(data.error) } });
        }
        return;
      }
      case 'permission.asked': {
        const requestId = String(data.id ?? '');
        const resolvedSession = session ?? (engineId ? await this.importUnknownSession(engineId) : undefined);
        if (!requestId || !resolvedSession) return;
        this.permissionSessions.set(requestId, resolvedSession.id);
        const request: PermissionRequest = {
          id: requestId,
          sessionId: resolvedSession.id,
          toolName: String(data.action ?? data.metadata?.tool ?? 'tool'),
          permission: String(data.action ?? 'tool'),
          patterns: Array.isArray(data.resources) ? data.resources.map(String) : [],
          metadata: asRecord(data.metadata)
        };
        this.emit({ type: 'permission.requested', request });
        return;
      }
      case 'permission.replied': {
        const requestId = String(data.requestID ?? '');
        const logicalId = this.permissionSessions.get(requestId) ?? session?.id;
        if (logicalId) this.permissionSessions.delete(requestId);
        this.emit({
          type: 'permission.resolved',
          requestId,
          decision: data.reply === 'reject' ? 'reject' : data.reply === 'always' ? 'always' : 'once'
        });
        return;
      }
      case 'form.created': {
        const form = data.form ?? {};
        const formSessionId = String(form.sessionID ?? engineId);
        const resolvedSession = this.findSessionByEngineId(formSessionId) ?? await this.importUnknownSession(formSessionId);
        if (!resolvedSession?.id || !form.id) return;
        this.forms.set(String(form.id), { sessionId: resolvedSession.id, fields: Array.isArray(form.fields) ? form.fields : [] });
        this.emit({
          type: 'question.requested',
          request: { id: String(form.id), sessionId: resolvedSession.id, questions: formQuestions(form) }
        });
        return;
      }
      case 'form.replied':
      case 'form.cancelled': {
        const formId = String(data.id ?? '');
        this.forms.delete(formId);
        this.emit({ type: 'question.resolved', requestId: formId });
        return;
      }
      case 'session.deleted': {
        if (!session) return;
        this.store.deleteSession(session.id);
        this.emit({ type: 'session.deleted', sessionId: session.id });
        return;
      }
      case 'session.created':
      case 'session.renamed':
      case 'session.metadata.updated':
      case 'session.model.selected': {
        if (engineId) await this.importUnknownSession(engineId).catch(() => undefined);
        return;
      }
      default:
        return;
    }
  }

  private async importUnknownSession(engineId: string): Promise<AgentSession | undefined> {
    const existing = this.findSessionByEngineId(engineId);
    if (existing) return existing;
    if (!this.started) return undefined;
    try {
      const info = await this.request<any>('GET', `/api/session/${encodeURIComponent(engineId)}`);
      return this.upsertServerSession(info?.data ?? info, true);
    } catch {
      return undefined;
    }
  }
}

function defaultCodeAgentInput(agentId: string, text: string): Record<string, unknown> {
  switch (agentId) {
    case 'docs-agent':
      return { requestText: text };
    case 'code-agent':
      return { docPath: text };
    case 'data-agent':
      return { question: text };
    case 'onto-agent':
      return { ddlDigest: text };
    default:
      return { text };
  }
}
