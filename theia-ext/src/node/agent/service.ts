/**
 * AgentService：引擎注册表、切换编排、会话路由、事件总线入口。
 *
 * 同一时刻只保活一个 active engine；旧引擎会话保留在 TranscriptStore 中并标记只读。
 */
import type { AgentEvent, AgentSession, EngineKind, EngineStatus } from '../../common/agent/domain.js';
import type {
  AgentEngine,
  CreateSessionInput,
  EngineRuntimeConfig,
  HistoryQuery,
  PromptInput,
  PromptResult
} from '../../common/agent/engine.js';
import { DshAdapter } from './adapters/dsh.js';
import { OpencodeAdapter } from './adapters/opencode.js';
import { AgentEventBus } from './event-bus.js';
import { TranscriptStore } from './store.js';

export interface AgentServiceOptions {
  store?: TranscriptStore;
  bus?: AgentEventBus;
  /** 测试注入；默认按 kind 创建真实适配器 */
  createAdapter?: (kind: EngineKind, store: TranscriptStore) => AgentEngine;
}

export interface AgentServiceStatus {
  engine?: EngineKind;
  status?: EngineStatus;
  switching: boolean;
}

export class AgentService {
  readonly store: TranscriptStore;
  readonly bus: AgentEventBus;

  private readonly engines = new Map<EngineKind, AgentEngine>();
  private readonly unsubscribes = new Map<EngineKind, () => void>();
  private readonly createAdapter: (kind: EngineKind, store: TranscriptStore) => AgentEngine;
  private active?: EngineKind;
  private config?: EngineRuntimeConfig;
  private switching?: Promise<EngineStatus>;

  constructor(options: AgentServiceOptions = {}) {
    this.store = options.store ?? new TranscriptStore();
    this.bus = options.bus ?? new AgentEventBus();
    this.createAdapter =
      options.createAdapter ??
      ((kind, store) =>
        kind === 'dsh' ? new DshAdapter({ store }) : new OpencodeAdapter({ store }));
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    return this.bus.subscribe(listener);
  }

  get activeEngine(): EngineKind | undefined {
    return this.active;
  }

  status(): AgentServiceStatus {
    const adapter = this.active ? this.engines.get(this.active) : undefined;
    return {
      engine: this.active,
      status: adapter?.status(),
      switching: !!this.switching
    };
  }

  async start(config: EngineRuntimeConfig): Promise<EngineStatus> {
    if (this.active === config.engine) {
      const adapter = this.engines.get(config.engine);
      if (adapter && adapter.status().state === 'ready') {
        return adapter.status();
      }
    }
    // 不在 doSwitch 之前改 this.config：否则回滚时 prevConfig 会变成新配置。
    return this.switchEngine(config.engine, config);
  }

  async stop(): Promise<void> {
    await this.deactivate();
    this.config = undefined;
  }

  /** 一键切换：先停旧引擎，再起新引擎；失败回滚旧引擎。 */
  switchEngine(kind: EngineKind, config: EngineRuntimeConfig): Promise<EngineStatus> {
    // 同引擎同配置且已就绪：不重启，避免每次打开面板都杀一次会话。
    if (this.active === kind && !this.switching) {
      const adapter = this.engines.get(kind);
      const sameModel =
        this.config?.model.provider === config.model.provider &&
        this.config?.model.id === config.model.id &&
        this.config?.model.apiKey === config.model.apiKey &&
        this.config?.model.baseUrl === config.model.baseUrl;
      if (adapter && adapter.status().state === 'ready' && sameModel) {
        return Promise.resolve(adapter.status());
      }
    }
    if (this.switching) {
      return this.switching;
    }
    const task = this.doSwitch(kind, config).finally(() => {
      if (this.switching === task) {
        this.switching = undefined;
      }
    });
    this.switching = task;
    return task;
  }

  private async doSwitch(kind: EngineKind, config: EngineRuntimeConfig): Promise<EngineStatus> {
    const previousKind = this.active;
    const previousConfig = this.config;
    await this.deactivate();
    try {
      return await this.activate(kind, config);
    } catch (error) {
      if (previousKind && previousConfig) {
        try {
          await this.activate(previousKind, previousConfig);
        } catch (rollbackError) {
          console.error('[agent-service] 回滚旧引擎失败', rollbackError);
        }
      }
      throw error;
    }
  }

  private async activate(kind: EngineKind, config: EngineRuntimeConfig): Promise<EngineStatus> {
    let adapter = this.engines.get(kind);
    if (!adapter) {
      adapter = this.createAdapter(kind, this.store);
      this.engines.set(kind, adapter);
      this.bind(kind, adapter);
    }
    const status = await adapter.start(config);
    this.active = kind;
    this.config = config;
    this.markReadonly(kind);
    this.bus.emit({ type: 'engine.status', status });
    return status;
  }

  private async deactivate(): Promise<void> {
    const active = this.active;
    if (!active) {
      return;
    }
    this.active = undefined;
    const unsubscribe = this.unsubscribes.get(active);
    if (unsubscribe) {
      unsubscribe();
      this.unsubscribes.delete(active);
    }
    const adapter = this.engines.get(active);
    try {
      await adapter?.stop();
    } catch (error) {
      console.warn(`[agent-service] 停止 ${active} 失败`, error);
    }
  }

  private bind(kind: EngineKind, adapter: AgentEngine): void {
    const unsubscribe = adapter.subscribe(event => {
      // 引擎自身的事件直接进总线；UI 只看归一化事件。
      this.bus.emit(event);
    });
    this.unsubscribes.set(kind, unsubscribe);
  }

  /** 非 active 引擎的会话只读；切回时恢复。 */
  private markReadonly(active: EngineKind): void {
    for (const session of this.store.listSessions()) {
      const readonly = session.engine !== active;
      if (session.readonly !== readonly) {
        session.readonly = readonly;
        this.store.upsertSession(session);
        this.bus.emit({ type: 'session.updated', session: { ...session } });
      }
    }
  }

  private requireActive(): AgentEngine {
    const adapter = this.active ? this.engines.get(this.active) : undefined;
    if (!adapter) {
      throw new Error('Agent 引擎未启动');
    }
    return adapter;
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const session = await this.requireActive().createSession(input);
    // 适配器可能已有自己的 store；Service 这一份是唯一事实源，统一落一次。
    this.store.upsertSession(session);
    return session;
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
    if (session.engine !== this.active) {
      throw new Error('该会话属于其他引擎，当前为只读');
    }
    return this.requireActive().updateSession(id, patch);
  }

  async deleteSession(id: string): Promise<void> {
    const session = this.store.getSession(id);
    if (!session) {
      return;
    }
    if (session.engine === this.active) {
      await this.requireActive().deleteSession(id);
    } else {
      this.store.deleteSession(id);
      this.bus.emit({ type: 'session.deleted', sessionId: id });
    }
  }

  async getMessages(id: string, query: HistoryQuery = {}): Promise<import('../../common/agent/domain.js').AgentMessage[]> {
    const messages = this.store.getMessages(id, query);
    if (messages.length > 0) {
      return messages;
    }
    const session = this.store.getSession(id);
    if (session && session.engine === this.active) {
      return this.requireActive().getMessages(id, query);
    }
    return messages;
  }

  async prompt(sessionId: string, input: PromptInput): Promise<PromptResult> {
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }
    if (session.engine !== this.active) {
      throw new Error(`该会话由 ${session.engine} 创建，当前引擎为 ${this.active ?? '未启动'}；请新建会话`);
    }
    if (session.readonly) {
      throw new Error('该会话为只读；请新建会话');
    }
    return this.requireActive().prompt(sessionId, input);
  }

  async interrupt(sessionId: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (session?.engine === this.active) {
      await this.requireActive().interrupt(sessionId);
    }
  }

  async respondPermission(requestId: string, decision: 'once' | 'always' | 'reject'): Promise<void> {
    await this.requireActive().respondPermission(requestId, decision);
  }

  async setModel(sessionId: string, model: { provider: string; id: string }): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (session?.engine === this.active) {
      await this.requireActive().setModel?.(sessionId, model);
    }
  }
}
