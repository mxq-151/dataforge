/**
 * AgentService：引擎注册、并存启动、会话路由、事件总线入口。
 *
 * dsh 与 opencode 可以同时保活：开发助手继续使用 dsh 时，诊断/本体建模
 * 可以单独启动 opencode。每个会话按 store 中的 engine 路由，不再因为切换
 * 默认引擎而把仍在运行的另一引擎会话标记为只读。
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
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';

export interface AgentServiceOptions {
  store?: TranscriptStore;
  bus?: AgentEventBus;
  /** 测试注入；默认按 kind 创建真实适配器 */
  createAdapter?: (kind: EngineKind, store: TranscriptStore) => AgentEngine;
}

export interface AgentServiceStatus {
  /** 最近一次显式启动/切换的引擎，保留给旧客户端；不代表唯一存活引擎。 */
  engine?: EngineKind;
  status?: EngineStatus;
  /** 所有正在运行/已启动引擎的状态。 */
  engines?: Partial<Record<EngineKind, EngineStatus>>;
  switching: boolean;
}

export class AgentService {
  readonly store: TranscriptStore;
  readonly bus: AgentEventBus;

  private readonly engines = new Map<EngineKind, AgentEngine>();
  private readonly unsubscribes = new Map<EngineKind, () => void>();
  private readonly configs = new Map<EngineKind, EngineRuntimeConfig>();
  private readonly createAdapter: (kind: EngineKind, store: TranscriptStore) => AgentEngine;
  private active?: EngineKind;
  private switching = new Map<EngineKind, Promise<EngineStatus>>();
  private dshPrewarm?: Promise<void>;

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
    const engines: Partial<Record<EngineKind, EngineStatus>> = {};
    for (const [kind, adapter] of this.engines) {
      engines[kind] = adapter.status();
    }
    return {
      engine: this.active,
      status: this.active ? this.engines.get(this.active)?.status() : undefined,
      engines,
      switching: [...this.switching.values()].some(Boolean)
    };
  }

  async start(config: EngineRuntimeConfig): Promise<EngineStatus> {
    const adapter = this.engines.get(config.engine);
    if (adapter?.status().state === 'ready' && this.sameConfig(this.configs.get(config.engine), config)) {
      this.active = config.engine;
      return adapter.status();
    }
    return this.switchEngine(config.engine, config);
  }

  async stop(kind?: EngineKind): Promise<void> {
    if (kind) {
      await this.deactivate(kind);
      this.configs.delete(kind);
      this.wireDocsDelegates();
      if (this.active === kind) {
        this.active = [...this.engines.keys()].find(item => item !== kind);
      }
      this.markReadonlyForStoppedEngines();
      return;
    }
    for (const engine of [...this.engines.keys()]) {
      await this.deactivate(engine);
      this.configs.delete(engine);
    }
    this.wireDocsDelegates();
    this.active = undefined;
    this.markReadonlyForStoppedEngines();
  }

  /** 启动/重启目标引擎；不再停止另一引擎。启动失败时保留目标引擎旧状态。 */
  switchEngine(kind: EngineKind, config: EngineRuntimeConfig): Promise<EngineStatus> {
    const existing = this.engines.get(kind);
    if (existing?.status().state === 'ready' && !this.switching.has(kind) && this.sameConfig(this.configs.get(kind), config)) {
      this.active = kind;
      return Promise.resolve(existing.status());
    }
    const running = this.switching.get(kind);
    if (running) {
      return running;
    }
    const task = this.activate(kind, config).finally(() => this.switching.delete(kind));
    this.switching.set(kind, task);
    return task;
  }

  private sameConfig(previous: EngineRuntimeConfig | undefined, next: EngineRuntimeConfig): boolean {
    if (!previous) return false;
    // 比较完整生效配置：权限、后端 token、推理强度和 sidecar 端口变化也必须重启。
    // 仅在内存中序列化，绝不写入日志或状态。
    try {
      return JSON.stringify(previous) === JSON.stringify(next);
    } catch {
      return false;
    }
  }

  private async activate(kind: EngineKind, config: EngineRuntimeConfig): Promise<EngineStatus> {
    let adapter = this.engines.get(kind);
    const wasReady = adapter?.status().state === 'ready';
    if (!adapter) {
      adapter = this.createAdapter(kind, this.store);
      this.engines.set(kind, adapter);
      this.bind(kind, adapter);
    } else if (wasReady) {
      // 配置变化需要重启该引擎，但不能影响另一引擎。
      await this.deactivate(kind);
    }
    const status = await adapter.start(config);
    this.bind(kind, adapter);
    this.active = kind;
    this.configs.set(kind, config);
    if (kind === 'opencode' && config.agentKit?.codedRuntime === 'dsh') {
      void this.prewarmDsh(config).catch(error => {
        console.warn('[agent-service] DSH 预检启动失败，docs 将在确认无写入后回退 opencode', error);
      });
    }
    this.wireDocsDelegates();
    this.markReadonlyForStoppedEngines();
    this.bus.emit({ type: 'engine.status', status });
    return status;
  }

  private async deactivate(kind: EngineKind): Promise<void> {
    const unsubscribe = this.unsubscribes.get(kind);
    unsubscribe?.();
    this.unsubscribes.delete(kind);
    const adapter = this.engines.get(kind);
    try {
      await adapter?.stop();
    } catch (error) {
      console.warn(`[agent-service] 停止 ${kind} 失败`, error);
    }
    // 保留 adapter 实例以便再次 start；activate 成功后会重新 subscribe。
  }

  /** DSH 与 opencode 使用同一模型/后端配置；预热失败不阻断 opencode 启动。 */
  private prewarmDsh(opencodeConfig: EngineRuntimeConfig): Promise<void> {
    if (this.dshPrewarm) return this.dshPrewarm;
    const dshConfig: EngineRuntimeConfig = {
      ...opencodeConfig,
      engine: 'dsh',
      agentKit: { ...opencodeConfig.agentKit, codedRuntime: 'dsh' }
    };
    this.dshPrewarm = this.switchEngine('dsh', dshConfig)
      .then(() => undefined)
      .finally(() => {
        this.dshPrewarm = undefined;
        this.wireDocsDelegates();
      });
    return this.dshPrewarm;
  }

  /** opencode 会话中的 docs-agent 可按配置委托给并存的 DSH 适配器。 */
  private wireDocsDelegates(): void {
    const dsh = this.engines.get('dsh');
    const opencode = this.engines.get('opencode');
    if (opencode instanceof OpencodeAdapter) {
      opencode.setDshDocsDelegate(
        dsh instanceof DshAdapter && dsh.status().state === 'ready'
          ? (sessionId, input) => dsh.prompt(sessionId, { ...input, suppressTranscript: true })
          : undefined,
        // 即使 DSH 未就绪也必须预检写入标记；否则崩溃/停机后可能绕过
        // “写后禁止自动换引擎重放”的约束直接进入 opencode。
        dsh instanceof DshAdapter
          ? (sessionId, input) => dsh.prepareDocsDelegate(sessionId, input)
          : undefined
      );
    }
  }

  private bind(kind: EngineKind, adapter: AgentEngine): void {
    if (this.unsubscribes.has(kind)) return;
    const unsubscribe = adapter.subscribe(event => {
      this.bus.emit(event);
      if (event.type === 'session.created' || event.type === 'session.updated') {
        const current = this.store.getSession(event.session.id);
        if (current) {
          this.store.upsertSession({ ...current, ...event.session, readonly: false });
        }
      }
    });
    this.unsubscribes.set(kind, unsubscribe);
  }

  /** 只有所属引擎未运行时，会话才是只读；运行中的另一引擎继续可写。 */
  private markReadonlyForStoppedEngines(): void {
    for (const session of this.store.listSessions()) {
      const ready = this.engines.get(session.engine)?.status().state === 'ready';
      const readonly = !ready;
      if (session.readonly !== readonly) {
        session.readonly = readonly;
        this.store.upsertSession(session);
        this.bus.emit({ type: 'session.updated', session: { ...session } });
      }
    }
  }

  private requireEngine(kind: EngineKind): AgentEngine {
    const adapter = this.engines.get(kind);
    if (!adapter || adapter.status().state !== 'ready') {
      throw new Error(`Agent 引擎 ${kind} 未启动`);
    }
    return adapter;
  }

  private requireSession(id: string): { session: AgentSession; engine: AgentEngine } {
    const session = this.store.getSession(id);
    if (!session) {
      throw new Error(`会话不存在: ${id}`);
    }
    if (session.readonly) {
      throw new Error('该会话所属引擎未运行，当前为只读；请新建会话');
    }
    return { session, engine: this.requireEngine(session.engine) };
  }

  async createSession(input: CreateSessionInput & { engine?: EngineKind }): Promise<AgentSession> {
    const kind = input.engine ?? this.active;
    if (!kind) {
      throw new Error('尚未选择 Agent 引擎');
    }
    const engine = this.requireEngine(kind);
    const directory = input.directory || (input.metadata?.taskProfile === 'diag'
      ? path.join(os.homedir(), '.dataforge', 'diagnosis')
      : '');
    if (!directory) {
      throw new Error('创建会话需要工作目录');
    }
    fs.mkdirSync(directory, { recursive: true });
    const session = await engine.createSession({ ...input, directory });
    this.store.upsertSession({ ...session, engine: kind, readonly: false });
    return session;
  }

  async listSessions(filter: { directory?: string; engine?: EngineKind } = {}): Promise<AgentSession[]> {
    return this.store.listSessions(filter);
  }

  async getSession(id: string): Promise<AgentSession | null> {
    return this.store.getSession(id);
  }

  async updateSession(id: string, patch: { title?: string }): Promise<AgentSession> {
    const { session, engine } = this.requireSession(id);
    const updated = await engine.updateSession(id, patch);
    const merged = { ...session, ...updated, engine: session.engine, readonly: false };
    this.store.upsertSession(merged);
    return merged;
  }

  async deleteSession(id: string): Promise<void> {
    const session = this.store.getSession(id);
    if (!session) {
      return;
    }
    const adapter = this.engines.get(session.engine);
    if (adapter?.status().state === 'ready') {
      await adapter.deleteSession(id);
    }
    this.store.deleteSession(id);
    if (adapter instanceof OpencodeAdapter) {
      adapter.deleteCodeAgentSessionData?.(id);
    } else if (this.engines.get('opencode') instanceof OpencodeAdapter) {
      // DSH 会话也可能复用同一 agents-core 状态库；删除时统一清理 root/child 数据。
      (this.engines.get('opencode') as OpencodeAdapter).deleteCodeAgentSessionData?.(id);
    }
    this.bus.emit({ type: 'session.deleted', sessionId: id });
  }

  async getMessages(id: string, query: HistoryQuery = {}): Promise<import('../../common/agent/domain.js').AgentMessage[]> {
    const messages = this.store.getMessages(id, query);
    if (messages.length > 0) {
      return messages;
    }
    const session = this.store.getSession(id);
    if (session && !session.readonly && this.engines.get(session.engine)?.status().state === 'ready') {
      return this.requireEngine(session.engine).getMessages(id, query);
    }
    return messages;
  }

  async prompt(sessionId: string, input: PromptInput): Promise<PromptResult> {
    const { engine } = this.requireSession(sessionId);
    if (input.backend && engine instanceof OpencodeAdapter) {
      // 只更新内存中的连接配置；sidecar 无需为 token 刷新重启。
      engine.updateBackendContext(input.backend);
      const dsh = this.engines.get('dsh');
      const dshConfig = this.configs.get('dsh');
      if (dsh instanceof DshAdapter && dshConfig) {
        dsh.updateBackendContext(input.backend);
        this.configs.set('dsh', {
          ...dshConfig,
          backend: { ...(dshConfig.backend ?? {}), ...input.backend }
        });
      }
    }
    if (
      engine instanceof OpencodeAdapter &&
      input.agent === 'docs-agent' &&
      this.configs.get('opencode')?.agentKit?.codedRuntime === 'dsh' &&
      this.dshPrewarm
    ) {
      // 等待启动结果，避免首个 docs 请求在 delegate 尚未接线时直接走 opencode。
      await this.dshPrewarm.catch(() => undefined);
      this.wireDocsDelegates();
    }
    return engine.prompt(sessionId, input);
  }

  async interrupt(sessionId: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session) return;
    const adapter = this.engines.get(session.engine);
    if (adapter?.status().state === 'ready') {
      await adapter.interrupt(sessionId);
    }
  }

  async respondPermission(requestId: string, decision: 'once' | 'always' | 'reject', sessionId?: string): Promise<void> {
    const candidates = this.permissionEngineOrder(sessionId);
    let lastError: unknown;
    for (const kind of candidates) {
      const engine = this.engines.get(kind);
      if (!engine || engine.status().state !== 'ready') continue;
      try {
        await engine.respondPermission(requestId, decision);
        return;
      } catch (error) {
        lastError = error;
        // 只有“会话上下文缺失”才尝试下一个引擎；真实 HTTP 失败必须向上抛出，
        // 避免重复审批或把一次成功/失败掩盖成另一个引擎的探测。
        if (!(error instanceof Error) || !/缺少会话上下文|not found|404/i.test(error.message)) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`无法定位审批所属引擎: ${requestId}`);
  }

  private permissionEngineOrder(sessionId?: string): EngineKind[] {
    const hinted = sessionId ? this.store.getSession(sessionId)?.engine : undefined;
    const order: EngineKind[] = [];
    if (hinted) order.push(hinted);
    for (const kind of this.engines.keys()) {
      if (!order.includes(kind)) order.push(kind);
    }
    return order;
  }

  async respondQuestion(requestId: string, answers: string[][], sessionId?: string, cancelled = false): Promise<void> {
    const candidates = this.permissionEngineOrder(sessionId);
    let lastError: unknown;
    for (const kind of candidates) {
      const engine = this.engines.get(kind);
      if (!engine?.respondQuestion || engine.status().state !== 'ready') continue;
      try {
        await engine.respondQuestion(requestId, answers, cancelled);
        return;
      } catch (error) {
        lastError = error;
        if (!(error instanceof Error) || !/缺少会话上下文|not found|404/i.test(error.message)) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`无法定位提问所属引擎: ${requestId}`);
  }

  async setModel(sessionId: string, model: { provider: string; id: string }): Promise<void> {
    const { engine } = this.requireSession(sessionId);
    await engine.setModel?.(sessionId, model);
  }

  async compact(sessionId: string): Promise<void> {
    const { engine } = this.requireSession(sessionId);
    await engine.compact?.(sessionId);
  }

  async revert(sessionId: string, messageId: string, partId?: string): Promise<void> {
    const { engine } = this.requireSession(sessionId);
    await engine.revert?.(sessionId, messageId, partId);
  }
}
