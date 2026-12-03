/**
 * opencode 适配器：Supervisor 启动 opencode serve，Node 侧消费 REST + SSE。
 *
 * 不依赖浏览器端 SDK；事件映射为统一领域模型。AgentKit 仍由 opencode 原生加载。
 */
import type {
  AgentEvent,
  AgentMessage,
  AgentModelRef,
  AgentPart,
  AgentSession,
  EngineCapabilities,
  EngineKind,
  EngineStatus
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

function clone<T>(value: T): T {
  return structuredClone(value);
}

function normalizeStatus(status: unknown): AgentPartToolStatus {
  switch (status) {
    case 'running':
      return 'running';
    case 'completed':
      return 'completed';
    case 'error':
      return 'error';
    default:
      return 'pending';
  }
}

type AgentPartToolStatus = 'pending' | 'running' | 'completed' | 'error';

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

function mapPart(part: any, sessionId: string, messageId: string): AgentPart | null {
  if (!part || typeof part !== 'object') {
    return null;
  }
  switch (part.type) {
    case 'text':
      return {
        type: 'text',
        id: part.id,
        sessionId,
        messageId,
        text: String(part.text ?? '')
      };
    case 'reasoning':
      return {
        type: 'reasoning',
        id: part.id,
        sessionId,
        messageId,
        text: String(part.text ?? '')
      };
    case 'tool':
      return {
        type: 'tool',
        id: part.id,
        sessionId,
        messageId,
        callId: String(part.callID ?? part.callId ?? part.id),
        name: String(part.tool ?? 'tool'),
        input: part.state?.input ?? {},
        status: normalizeStatus(part.state?.status),
        title: part.state?.title,
        output: part.state?.output,
        error: part.state?.error,
        startedAt: part.state?.time?.start,
        endedAt: part.state?.time?.end
      };
    case 'file':
      return {
        type: 'file',
        id: part.id,
        sessionId,
        messageId,
        path: String(part.url ?? part.filename ?? ''),
        mime: part.mime
      };
    case 'step-finish':
      return {
        type: 'step',
        id: part.id,
        sessionId,
        messageId,
        tokens: mapTokens(part.tokens),
        cost: part.cost
      };
    default:
      return null;
  }
}

function mapMessage(info: any, parts: any[]): AgentMessage {
  const sessionId = String(info.sessionID ?? info.sessionId ?? '');
  const finish = info.finish;
  return {
    id: String(info.id),
    sessionId,
    role: info.role === 'user' ? 'user' : info.role === 'system' ? 'system' : 'assistant',
    createdAt: info.time?.created ?? Date.now(),
    completedAt: info.time?.completed,
    status: !finish
      ? 'streaming'
      : finish === 'error'
        ? 'error'
        : finish === 'abort' || finish === 'cancelled'
          ? 'aborted'
          : 'completed',
    model: info.modelID
      ? { provider: String(info.providerID ?? ''), id: String(info.modelID) }
      : undefined,
    tokens: mapTokens(info.tokens),
    parts: parts.map(part => mapPart(part, sessionId, String(info.id))).filter((part): part is AgentPart => !!part)
  };
}

export class OpencodeAdapter implements AgentEngine {
  readonly kind: EngineKind = 'opencode';
  readonly capabilities: EngineCapabilities = ALL_CAPABILITIES;

  private readonly supervisor: SidecarSupervisor;
  private readonly store: TranscriptStore;
  private config?: EngineRuntimeConfig;
  private baseUrl = '';
  private started = false;
  private abort?: AbortController;
  private lastError?: EngineStatus['error'];
  private readonly listeners = new Set<(event: AgentEvent) => void>();

  constructor(options: { store: TranscriptStore; supervisor?: SidecarSupervisor }) {
    this.store = options.store;
    this.supervisor = options.supervisor ?? new DefaultSupervisor();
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
        message: status.lastError ?? 'opencode 启动失败'
      };
      throw new Error(this.lastError.message);
    }
    this.started = true;
    this.lastError = undefined;
    this.abort = new AbortController();
    void this.consumeEvents(this.abort.signal);
    const current = this.status();
    this.emit({ type: 'engine.status', status: current });
    return current;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.abort?.abort();
    this.abort = undefined;
    await this.supervisor.stop(OPENCODE_ENGINE_ID);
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

  private headers(directory?: string): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(directory ? { 'x-opencode-directory': encodeURIComponent(directory) } : {})
    };
  }

  private async request<T>(path: string, init: RequestInit = {}, directory?: string): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers(directory), ...(init.headers as Record<string, string> | undefined) }
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`opencode ${init.method ?? 'GET'} ${path} 失败（${response.status}）：${text.slice(0, 300)}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  private sessionJson(session: AgentSession): Record<string, unknown> {
    return {
      id: session.id,
      title: session.title,
      directory: session.directory,
      time: { created: session.createdAt, updated: session.updatedAt },
      parentID: session.parentId
    };
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const created = await this.request<any>(
      `/session?directory=${encodeURIComponent(input.directory)}`,
      { method: 'POST', body: JSON.stringify({ title: input.title ?? '' }) },
      input.directory
    );
    const now = Date.now();
    const session: AgentSession = {
      id: String(created.id),
      engine: 'opencode',
      engineSessionId: String(created.id),
      title: String(created.title ?? input.title ?? ''),
      directory: input.directory,
      parentId: created.parentID,
      createdAt: created.time?.created ?? now,
      updatedAt: created.time?.updated ?? now,
      status: 'idle',
      model: input.model ?? (this.config ? { provider: this.config.model.provider, id: this.config.model.id } : undefined),
      metadata: input.metadata
    };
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
      await this.request(`/session/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: patch.title })
      }, session.directory);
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
      await this.request(`/session/${encodeURIComponent(id)}`, { method: 'DELETE' }, session.directory);
    } catch (error) {
      console.warn('[opencode-adapter] 删除会话失败（忽略）', error);
    }
    this.store.deleteSession(id);
    this.emit({ type: 'session.deleted', sessionId: id });
  }

  async getMessages(id: string, query: HistoryQuery = {}): Promise<AgentMessage[]> {
    const local = this.store.getMessages(id, query);
    if (local.length > 0) {
      return local;
    }
    const session = this.store.getSession(id);
    const page = await this.request<any[]>(
      `/session/${encodeURIComponent(id)}/message?limit=${query.limit ?? 200}`,
      {},
      session?.directory
    );
    for (const entry of page ?? []) {
      const message = mapMessage(entry.info, entry.parts ?? []);
      this.store.upsertMessage(message);
    }
    return this.store.getMessages(id, query);
  }

  async prompt(sessionId: string, input: PromptInput): Promise<PromptResult> {
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }
    session.status = 'busy';
    this.store.upsertSession(session);
    this.emit({ type: 'session.status', sessionId, status: 'busy' });
    try {
      let result: any;
      if (input.command) {
        result = await this.request<any>(
          `/session/${encodeURIComponent(sessionId)}/command`,
          {
            method: 'POST',
            body: JSON.stringify({
              command: input.command,
              arguments: input.text,
              ...(input.agent ? { agent: input.agent } : {}),
              ...(input.model ? { model: `${input.model.provider}/${input.model.id}` } : {}),
              ...(input.taskProfile ? { agent: input.taskProfile } : {})
            })
          },
          session.directory
        );
      } else {
        result = await this.request<any>(
          `/session/${encodeURIComponent(sessionId)}/message`,
          {
            method: 'POST',
            body: JSON.stringify({
              parts: input.parts?.length ? input.parts : [{ type: 'text', text: input.text }],
              ...(input.agent ? { agent: input.agent } : {}),
              ...(input.model ? { model: input.model } : {})
            })
          },
          session.directory
        );
      }
      if (result?.info) {
        const message = mapMessage(result.info, result.parts ?? []);
        this.store.upsertMessage(message);
        this.emit({ type: 'message.updated', message: clone(message) });
      }
      session.status = 'idle';
      session.updatedAt = Date.now();
      this.store.upsertSession(session);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
      return { messageId: String(result?.info?.id ?? ''), status: 'completed' };
    } catch (error) {
      session.status = 'idle';
      this.store.upsertSession(session);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
      const message = error instanceof Error ? error.message : String(error);
      this.emit({ type: 'engine.error', error: { code: 'OPENCODE_PROMPT_FAILED', message } });
      return { messageId: '', status: 'error', error: { code: 'OPENCODE_PROMPT_FAILED', message } };
    }
  }

  async interrupt(sessionId: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    try {
      await this.request(`/session/${encodeURIComponent(sessionId)}/abort`, { method: 'POST' }, session?.directory);
    } catch (error) {
      console.warn('[opencode-adapter] abort 失败', error);
    }
    if (session) {
      session.status = 'idle';
      this.store.upsertSession(session);
      this.emit({ type: 'session.status', sessionId, status: 'idle' });
    }
  }

  async respondPermission(requestId: string, decision: 'once' | 'always' | 'reject'): Promise<void> {
    await this.request(`/permission/${encodeURIComponent(requestId)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ reply: decision })
    });
    this.emit({ type: 'permission.resolved', requestId, decision });
  }

  async setModel(sessionId: string, model: AgentModelRef): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }
    session.model = model;
    this.store.upsertSession(session);
    this.emit({ type: 'session.updated', session: clone(session) });
  }

  private async consumeEvents(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const response = await fetch(`${this.baseUrl}/global/event`, { signal });
        if (!response.ok || !response.body) {
          throw new Error(`SSE 连接失败（${response.status}）`);
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = frame
              .split('\n')
              .filter(line => line.startsWith('data:'))
              .map(line => line.slice(5).trim())
              .join('\n');
            if (data) {
              try {
                this.onEvent(JSON.parse(data));
              } catch {
                // 忽略非法帧
              }
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          console.warn('[opencode-adapter] SSE 断开，1s 后重连', error);
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
    }
  }

  private onEvent(global: any): void {
    const event = global?.payload;
    if (!event?.type) {
      return;
    }
    const props = event.properties ?? {};
    switch (event.type) {
      case 'message.updated': {
        const info = props.info;
        if (!info?.id || !info.sessionID) {
          return;
        }
        const existing = this.store.getMessages(info.sessionID).find(message => message.id === info.id);
        const message = mapMessage(info, (existing?.parts ?? []).map(part => this.toOpencodePart(part)));
        this.store.upsertMessage(message);
        this.emit({ type: existing ? 'message.updated' : 'message.created', message: clone(message) });
        return;
      }
      case 'message.part.updated': {
        const part = props.part;
        if (!part?.id || !part.messageID) {
          return;
        }
        const messages = this.store.getMessages(part.sessionID ?? '');
        const existing = messages.find(message => message.id === part.messageID);
        const mapped = mapPart(part, String(part.sessionID ?? ''), String(part.messageID));
        if (!mapped) {
          return;
        }
        const message: AgentMessage = existing ?? {
          id: String(part.messageID),
          sessionId: String(part.sessionID ?? ''),
          role: 'assistant',
          createdAt: Date.now(),
          status: 'streaming',
          parts: []
        };
        const index = message.parts.findIndex(item => item.id === mapped.id);
        if (index >= 0) {
          message.parts[index] = mapped;
        } else {
          message.parts.push(mapped);
        }
        this.store.upsertMessage(message);
        this.emit({ type: 'part.updated', part: clone(mapped) });
        return;
      }
      case 'message.part.delta': {
        if (!props.messageID || !props.partID || !props.delta) {
          return;
        }
        this.emit({
          type: 'part.delta',
          sessionId: String(props.sessionID ?? ''),
          messageId: String(props.messageID),
          partId: String(props.partID),
          channel: props.field === 'reasoning' ? 'reasoning' : 'text',
          delta: String(props.delta)
        });
        return;
      }
      case 'session.status': {
        const status = props.status?.type === 'busy' ? 'busy' : props.status?.type === 'retry' ? 'retrying' : 'idle';
        this.emit({ type: 'session.status', sessionId: String(props.sessionID ?? ''), status });
        return;
      }
      case 'session.idle': {
        this.emit({ type: 'session.status', sessionId: String(props.sessionID ?? ''), status: 'idle' });
        return;
      }
      case 'session.error': {
        this.emit({
          type: 'engine.error',
          error: {
            code: 'OPENCODE_SESSION_ERROR',
            message: String(props.error?.data?.message ?? props.error?.name ?? 'opencode 会话错误')
          }
        });
        return;
      }
      case 'permission.asked': {
        this.emit({
          type: 'permission.requested',
          request: {
            id: String(props.id ?? ''),
            sessionId: String(props.sessionID ?? ''),
            toolName: String(props.tool?.callID ?? props.permission ?? 'tool'),
            permission: String(props.permission ?? 'tool'),
            patterns: Array.isArray(props.patterns) ? props.patterns.map(String) : [],
            metadata: props.metadata
          }
        });
        return;
      }
      case 'permission.replied': {
        this.emit({
          type: 'permission.resolved',
          requestId: String(props.requestID ?? ''),
          decision: props.reply === 'reject' ? 'reject' : props.reply === 'always' ? 'always' : 'once'
        });
        return;
      }
      default:
        return;
    }
  }

  private toOpencodePart(part: AgentPart): any {
    switch (part.type) {
      case 'text':
        return { id: part.id, type: 'text', text: part.text };
      case 'reasoning':
        return { id: part.id, type: 'reasoning', text: part.text };
      case 'tool':
        return {
          id: part.id,
          type: 'tool',
          callID: part.callId,
          tool: part.name,
          state: {
            status: part.status,
            input: part.input,
            output: part.output,
            error: part.error,
            title: part.title,
            time: { start: part.startedAt, end: part.endedAt }
          }
        };
      case 'file':
        return { id: part.id, type: 'file', url: part.path, mime: part.mime };
      case 'step':
        return {
          id: part.id,
          type: 'step-finish',
          tokens: part.tokens
            ? {
                input: part.tokens.input,
                output: part.tokens.output,
                reasoning: part.tokens.reasoning,
                cache: { read: part.tokens.cacheRead, write: part.tokens.cacheWrite }
              }
            : undefined,
          cost: part.cost
        };
      default:
        return { id: part.id, type: 'text', text: '' };
    }
  }
}
