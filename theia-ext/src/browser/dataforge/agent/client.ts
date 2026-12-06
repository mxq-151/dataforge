/**
 * 归一化 Agent 网关客户端（数据探索 P4 首先使用）。
 *
 * REST + SSE 都走应用自己的 Agent 协议，不依赖任何第三方 opencode SDK。
 */
import type {
  AgentEvent,
  AgentMessage,
  AgentSession,
  EngineKind,
  EngineStatus
} from '../../../common/agent/domain.js';
import type { EngineRuntimeConfig, PromptInput, PromptResult } from '../../../common/agent/engine.js';
import type { OpenCodeConfig } from '../types/opencode-backend';
import { getApiHost, getAuthToken } from '../api';

export interface AgentClientOptions {
  baseUrl: string;
  token?: string;
}

export type AgentEventListener = (event: AgentEvent) => void;

export class AgentClient {
  readonly baseUrl: string;
  private readonly token?: string;
  private abort?: AbortController;
  private listener?: AgentEventListener;
  private connected = false;
  private lastEventId = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;

  constructor(options: AgentClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(this.token ? { 'x-dataforge-token': this.token } : {})
    };
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) }
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Agent 网关 ${init.method ?? 'GET'} ${path} 失败（${response.status}）：${text.slice(0, 300)}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  status(): Promise<{ engine?: string; status?: EngineStatus; switching: boolean }> {
    return this.request('/agent/engine');
  }

  switchEngine(config: EngineRuntimeConfig): Promise<{ ok: boolean; status: EngineStatus }> {
    return this.request('/agent/engine', {
      method: 'POST',
      body: JSON.stringify({ engine: config.engine, config })
    });
  }

  listSessions(directory?: string, engine?: 'dsh' | 'opencode'): Promise<AgentSession[]> {
    const params = new URLSearchParams();
    if (directory) params.set('directory', directory);
    if (engine) params.set('engine', engine);
    const query = params.size ? `?${params.toString()}` : '';
    return this.request(`/agent/sessions${query}`);
  }

  createSession(input: {
    title?: string;
    directory: string;
    taskProfile?: string;
    engine?: 'dsh' | 'opencode';
    agent?: string;
    model?: { provider: string; id: string };
    parentId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<AgentSession> {
    return this.request('/agent/sessions', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  updateSession(id: string, title: string): Promise<AgentSession> {
    return this.request(`/agent/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title })
    });
  }

  deleteSession(id: string): Promise<boolean> {
    return this.request(`/agent/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  getMessages(id: string, query: { limit?: number; before?: string } = {}): Promise<AgentMessage[]> {
    const params = new URLSearchParams();
    if (query.limit) params.set('limit', String(query.limit));
    if (query.before) params.set('before', query.before);
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return this.request(`/agent/sessions/${encodeURIComponent(id)}/messages${suffix}`);
  }

  prompt(id: string, input: PromptInput): Promise<PromptResult> {
    return this.request(`/agent/sessions/${encodeURIComponent(id)}/prompt`, {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  interrupt(id: string): Promise<{ ok: boolean }> {
    return this.request(`/agent/sessions/${encodeURIComponent(id)}/interrupt`, { method: 'POST' });
  }

  respondPermission(requestId: string, decision: 'once' | 'always' | 'reject', sessionId?: string): Promise<{ ok: boolean }> {
    return this.request(`/agent/permissions/${encodeURIComponent(requestId)}`, {
      method: 'POST',
      body: JSON.stringify({ decision, sessionId })
    });
  }

  respondQuestion(requestId: string, answers: string[][], sessionId?: string, cancelled = false): Promise<{ ok: boolean }> {
    return this.request(`/agent/questions/${encodeURIComponent(requestId)}`, {
      method: 'POST',
      body: JSON.stringify({ answers, sessionId, cancelled })
    });
  }

  compactSession(id: string): Promise<{ ok: boolean }> {
    return this.request(`/agent/sessions/${encodeURIComponent(id)}/compact`, { method: 'POST', body: '{}' });
  }

  revertSession(id: string, messageId: string, partId?: string): Promise<{ ok: boolean }> {
    return this.request(`/agent/sessions/${encodeURIComponent(id)}/revert`, {
      method: 'POST',
      body: JSON.stringify({ messageId, partId })
    });
  }

  setSessionModel(id: string, model: { provider: string; id: string }): Promise<{ ok: boolean }> {
    return this.request(`/agent/sessions/${encodeURIComponent(id)}/model`, {
      method: 'POST',
      body: JSON.stringify({ model })
    });
  }

  connect(listener: AgentEventListener): void {
    this.listener = listener;
    if (this.abort) {
      return;
    }
    this.abort = new AbortController();
    void this.consume(this.abort.signal);
  }

  disconnect(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private async consume(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const headers: Record<string, string> = {};
        if (this.lastEventId > 0) {
          headers['Last-Event-ID'] = String(this.lastEventId);
        }
        const response = await fetch(`${this.baseUrl}/agent/events`, { headers, signal });
        if (!response.ok || !response.body) {
          throw new Error(`SSE 连接失败（${response.status}）`);
        }
        this.connected = true;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            let id = 0;
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('id:')) {
                id = Number(line.slice(3).trim()) || 0;
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (id) {
              this.lastEventId = id;
            }
            const data = dataLines.join('\n');
            if (data) {
              try {
                this.listener?.(JSON.parse(data) as AgentEvent);
              } catch {
                // 忽略非法帧
              }
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          console.warn('[agent-client] SSE 断开，1s 后重连', error);
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (!signal.aborted) {
              void this.consume(signal);
            }
          }, 1000);
          return;
        }
      }
    }
    this.connected = false;
  }
}

/** 把设置页配置映射成引擎运行配置；2026-12 起默认引擎为 opencode（dsh 可显式指定）。 */
export async function toEngineConfig(config: OpenCodeConfig, engine: EngineKind = 'opencode'): Promise<EngineRuntimeConfig> {
  const first = config.llmModels?.[0];
  const modelId = config.model?.trim() || first?.modelID || 'deepseek-flash';
  const provider = config.modelProvider?.trim() || first?.providerID || 'deepseek';
  const matched = config.llmModels?.find(item => item.providerID === provider && item.modelID === modelId)
    ?? config.llmModels?.find(item => item.modelID === modelId);
  const token = await getAuthToken();
  const agentKitLlm = config.agentKitLlm ?? 'opencode';
  return {
    engine,
    model: {
      provider,
      id: modelId,
      apiKey: config.apiKey || matched?.apiKey || undefined,
      baseUrl: config.baseUrl || matched?.baseUrl || undefined,
      reasoningEffort:
        matched?.reasoningEffort === 'none'
          ? 'off'
          : (matched?.reasoningEffort as 'off' | 'low' | 'high' | 'max' | undefined),
      // 直连模式需要按模型精确取连接；opencode 模式不额外扩散其他模型的凭据。
      ...(agentKitLlm === 'openai-compatible'
        ? {
            global: { apiKey: config.apiKey || undefined, baseUrl: config.baseUrl || undefined },
            connections: config.llmModels?.map(item => ({
              provider: item.providerID,
              id: item.modelID,
              apiKey: item.apiKey || undefined,
              baseUrl: item.baseUrl || undefined
            }))
          }
        : {})
    },
    agentKit: {
      llm: agentKitLlm,
      // 环境变量仅用于试点/ kill switch；未设置时沿用设置，缺省 opencode。
      codedRuntime:
        process.env.DATAFORGE_CODED_RUNTIME === 'opencode'
          ? 'opencode'
          : process.env.DATAFORGE_CODED_RUNTIME === 'dsh'
            ? 'dsh'
            : (config.codedRuntime ?? 'opencode'),
      ...(typeof config.agentKitLlmTimeoutMs === 'number'
        ? { timeoutMs: config.agentKitLlmTimeoutMs }
        : {})
    },
    cwd: config.cwd || undefined,
    // 设置页语义：auto = 自动放行，accept = 每个工具都要确认，reject = 全部拒绝。
    permissionMode:
      config.permissionMode === 'reject' ? 'reject' : config.permissionMode === 'accept' ? 'ask' : 'auto',
    backend: {
      host: getApiHost() || undefined,
      authToken: token ?? undefined,
      marquezApiUrl: config.marquezApiUrl || undefined
    }
  };
}

/** 确保 4098 网关上的引擎已启动（配置变化时切换）。 */
export async function ensureAgentEngine(config: OpenCodeConfig, gatewayUrl = config.agentGatewayUrl): Promise<EngineStatus> {
  const client = new AgentClient({ baseUrl: gatewayUrl });
  const result = await client.switchEngine(await toEngineConfig(config));
  return result.status;
}
