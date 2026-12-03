/**
 * P3：AgentService 引擎切换 / 回滚 / 只读会话，以及归一化网关。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  AgentEvent,
  AgentMessage,
  AgentSession,
  EngineCapabilities,
  EngineKind,
  EngineStatus
} from '../src/common/agent/domain.js';
import type {
  AgentEngine,
  CreateSessionInput,
  EngineRuntimeConfig,
  PromptInput,
  PromptResult
} from '../src/common/agent/engine.js';
import { AgentService } from '../src/node/agent/service.js';
import { AgentGateway } from '../src/node/agent/gateway.js';
import { TranscriptStore } from '../src/node/agent/store.js';

class FakeEngine implements AgentEngine {
  readonly capabilities: EngineCapabilities = {
    agentPresets: true,
    commands: true,
    questions: true,
    todos: true,
    subagents: true,
    fileReview: true,
    revert: true,
    compact: true,
    modelSwitch: true,
    structuredOutput: true
  };

  started = false;
  startCount = 0;
  stopCount = 0;
  private readonly sessions = new Map<string, AgentSession>();
  private readonly messages = new Map<string, AgentMessage[]>();
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private seq = 0;

  constructor(readonly kind: EngineKind) {}

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async start(config: EngineRuntimeConfig): Promise<EngineStatus> {
    if (config.model.id === 'fail') {
      throw new Error('fake start failure');
    }
    this.startCount += 1;
    this.started = true;
    return this.status();
  }

  async stop(): Promise<void> {
    this.stopCount += 1;
    this.started = false;
  }

  status(): EngineStatus {
    return {
      kind: this.kind,
      state: this.started ? 'ready' : 'stopped',
      capabilities: this.capabilities
    };
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const session: AgentSession = {
      id: `${this.kind}-ses-${++this.seq}`,
      engine: this.kind,
      title: input.title ?? '',
      directory: input.directory,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'idle',
      metadata: input.metadata
    };
    this.sessions.set(session.id, session);
    this.emit({ type: 'session.created', session: { ...session } });
    return session;
  }

  async listSessions(filter: { directory?: string } = {}): Promise<AgentSession[]> {
    return [...this.sessions.values()].filter(s => !filter.directory || s.directory === filter.directory);
  }

  async getSession(id: string): Promise<AgentSession | null> {
    return this.sessions.get(id) ?? null;
  }

  async updateSession(id: string, patch: { title?: string }): Promise<AgentSession> {
    const session = this.sessions.get(id);
    if (!session) throw new Error('missing');
    if (patch.title !== undefined) session.title = patch.title;
    return session;
  }

  async deleteSession(id: string): Promise<void> {
    this.sessions.delete(id);
    this.messages.delete(id);
  }

  async getMessages(id: string): Promise<AgentMessage[]> {
    return this.messages.get(id) ?? [];
  }

  async prompt(sessionId: string, input: PromptInput): Promise<PromptResult> {
    const now = Date.now();
    const user: AgentMessage = {
      id: `msg-u-${++this.seq}`,
      sessionId,
      role: 'user',
      createdAt: now,
      status: 'completed',
      parts: [{ type: 'text', id: `prt-u-${this.seq}`, sessionId, messageId: `msg-u-${this.seq}`, text: input.text }]
    };
    const assistant: AgentMessage = {
      id: `msg-a-${++this.seq}`,
      sessionId,
      role: 'assistant',
      createdAt: now,
      status: 'completed',
      parts: [{ type: 'text', id: `prt-a-${this.seq}`, sessionId, messageId: `msg-a-${this.seq}`, text: 'ok' }]
    };
    this.messages.set(sessionId, [...(this.messages.get(sessionId) ?? []), user, assistant]);
    return { messageId: assistant.id, status: 'completed' };
  }

  async interrupt(): Promise<void> {}

  async respondPermission(): Promise<void> {}

  async setModel(): Promise<void> {}
}

function config(engine: EngineKind, model = 'model'): EngineRuntimeConfig {
  return {
    engine,
    model: { provider: 'deepseek', id: model },
    permissionMode: 'auto'
  };
}

function buildService(): { service: AgentService; engines: Map<EngineKind, FakeEngine> } {
  const engines = new Map<EngineKind, FakeEngine>();
  const service = new AgentService({
    store: new TranscriptStore(),
    createAdapter: kind => {
      const engine = new FakeEngine(kind);
      engines.set(kind, engine);
      return engine;
    }
  });
  return { service, engines };
}

test('AgentService：切换引擎、旧会话只读、切回恢复', async () => {
  const { service, engines } = buildService();
  try {
    await service.start(config('dsh'));
    assert.equal(service.activeEngine, 'dsh');
    const session = await service.createSession({ title: 'dsh 会话', directory: '/tmp/dsh' });
    assert.equal(session.engine, 'dsh');

    await service.switchEngine('opencode', config('opencode'));
    assert.equal(service.activeEngine, 'opencode');
    assert.equal((await service.getSession(session.id))?.readonly, true);
    await assert.rejects(() => service.prompt(session.id, { text: '旧会话' }), /只读|当前引擎|其他引擎/);

    const opencodeSession = await service.createSession({ title: 'oc 会话', directory: '/tmp/oc' });
    assert.equal(opencodeSession.engine, 'opencode');

    await service.switchEngine('dsh', config('dsh'));
    assert.equal(service.activeEngine, 'dsh');
    assert.equal((await service.getSession(session.id))?.readonly, false);
    assert.equal((await service.getSession(opencodeSession.id))?.readonly, true);
  } finally {
    await service.stop();
  }
});

test('AgentService：切换失败回滚旧引擎', async () => {
  const { service, engines } = buildService();
  try {
    await service.start(config('dsh'));
    const dsh = engines.get('dsh');
    assert.ok(dsh);
    await assert.rejects(() => service.switchEngine('opencode', config('opencode', 'fail')), /fake start failure/);
    assert.equal(service.activeEngine, 'dsh');
    assert.ok((dsh?.startCount ?? 0) >= 2, '回滚应重新启动 dsh');
    assert.equal((await service.getMessages('missing')).length, 0);
  } finally {
    await service.stop();
  }
});

interface SseReader {
  events: Array<Record<string, any>>;
  waitFor: (predicate: (event: Record<string, any>) => boolean, ms?: number) => Promise<Record<string, any>>;
  stop: () => void;
}

async function openEvents(url: string): Promise<SseReader> {
  const controller = new AbortController();
  const response = await fetch(`${url}/agent/events`, { signal: controller.signal });
  assert.equal(response.status, 200);
  const events: Array<Record<string, any>> = [];
  const listeners = new Set<(event: Record<string, any>) => void>();
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  void (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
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
              const event = JSON.parse(data);
              events.push(event);
              for (const listener of listeners) listener(event);
            } catch {
              // ignore
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // aborted
    }
  })();
  return {
    events,
    stop: () => controller.abort(),
    waitFor: (predicate, ms = 3000) =>
      new Promise((resolve, reject) => {
        const existing = events.find(predicate);
        if (existing) return resolve(existing);
        const timer = setTimeout(() => reject(new Error('等待事件超时')), ms);
        const listener = (event: Record<string, any>) => {
          if (predicate(event)) {
            clearTimeout(timer);
            listeners.delete(listener);
            resolve(event);
          }
        };
        listeners.add(listener);
      })
  };
}

test('AgentGateway：会话、prompt、messages、SSE 快照与引擎切换', async () => {
  const { service } = buildService();
  await service.start(config('dsh'));
  const gateway = new AgentGateway({ service, port: 0 });
  const port = await gateway.listen();
  const url = `http://127.0.0.1:${port}`;
  const sse = await openEvents(url);
  try {
    const snapshot = await sse.waitFor(event => event.type === 'snapshot');
    assert.ok(Array.isArray(snapshot.sessions));

    const created = (await (
      await fetch(`${url}/agent/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '网关会话', directory: '/tmp/gateway', taskProfile: 'analysis' })
      })
    ).json()) as AgentSession;
    assert.equal(created.engine, 'dsh');

    const prompt = (await (
      await fetch(`${url}/agent/sessions/${created.id}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '你好', taskProfile: 'analysis' })
      })
    ).json()) as PromptResult;
    assert.equal(prompt.status, 'completed');

    const messages = (await (await fetch(`${url}/agent/sessions/${created.id}/messages`)).json()) as AgentMessage[];
    assert.equal(messages.length, 2);

    const switched = (await (
      await fetch(`${url}/agent/engine`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ engine: 'opencode', config: config('opencode') })
      })
    ).json()) as any;
    assert.equal(switched.ok, true);
    const engine = (await (await fetch(`${url}/agent/engine`)).json()) as any;
    assert.equal(engine.engine, 'opencode');
  } finally {
    sse.stop();
    await gateway.close();
    await service.stop();
  }
});
