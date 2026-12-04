/**
 * P3：AgentService 引擎切换 / 回滚 / 只读会话，以及归一化网关。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
  readonly permissionCalls: Array<{ requestId: string; decision: string }> = [];
  readonly questionCalls: Array<{ requestId: string; answers: string[][]; cancelled: boolean }> = [];
  private readonly pendingPermissions = new Set<string>();
  private readonly pendingQuestions = new Set<string>();

  registerPermission(requestId: string): void {
    this.pendingPermissions.add(requestId);
  }

  registerQuestion(requestId: string): void {
    this.pendingQuestions.add(requestId);
  }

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

  async respondPermission(requestId: string, decision: 'once' | 'always' | 'reject'): Promise<void> {
    // 与真实适配器一致：未知 requestId 必须报“缺少会话上下文”，不得静默成功。
    if (!this.pendingPermissions.has(requestId)) {
      throw new Error(`审批请求缺少会话上下文: ${requestId}`);
    }
    this.pendingPermissions.delete(requestId);
    this.permissionCalls.push({ requestId, decision });
  }

  async respondQuestion(requestId: string, answers: string[][], cancelled = false): Promise<void> {
    if (!this.pendingQuestions.has(requestId)) {
      throw new Error(`提问请求缺少会话上下文: ${requestId}`);
    }
    this.pendingQuestions.delete(requestId);
    this.questionCalls.push({ requestId, answers, cancelled });
  }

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

test('AgentService：双引擎并存，会话按 engine 路由且互不停止', async () => {
  const { service, engines } = buildService();
  try {
    await service.start(config('dsh'));
    assert.equal(service.activeEngine, 'dsh');
    const dshSession = await service.createSession({ title: 'dsh 会话', directory: '/tmp/dsh' });
    assert.equal(dshSession.engine, 'dsh');

    await service.switchEngine('opencode', config('opencode'));
    assert.equal(service.activeEngine, 'opencode');
    assert.equal((await service.getSession(dshSession.id))?.readonly, false);
    assert.equal(engines.get('dsh')?.stopCount, 0, '启动 opencode 不应停止 dsh');

    const opencodeSession = await service.createSession({ title: 'oc 会话', directory: '/tmp/oc', engine: 'opencode' });
    assert.equal(opencodeSession.engine, 'opencode');

    await service.prompt(dshSession.id, { text: '仍走 dsh' });
    await service.prompt(opencodeSession.id, { text: '走 opencode' });
    assert.equal(engines.get('dsh')?.startCount, 1);
    assert.equal(engines.get('opencode')?.startCount, 1);
    assert.equal(engines.get('dsh')?.stopCount, 0);
    assert.equal(engines.get('opencode')?.stopCount, 0);

    await service.switchEngine('dsh', config('dsh'));
    assert.equal(service.activeEngine, 'dsh');
    assert.equal((await service.getSession(opencodeSession.id))?.readonly, false);
    assert.equal(engines.get('opencode')?.stopCount, 0);
  } finally {
    await service.stop();
  }
});

test('AgentService：停止目标引擎后其会话只读，另一引擎不受影响', async () => {
  const { service, engines } = buildService();
  try {
    await service.start(config('dsh'));
    await service.switchEngine('opencode', config('opencode'));
    const dshSession = await service.createSession({ directory: '/tmp/dsh', engine: 'dsh' });
    const ocSession = await service.createSession({ directory: '/tmp/oc', engine: 'opencode' });

    await service.stop('opencode');
    assert.equal((await service.getSession(ocSession.id))?.readonly, true);
    assert.equal((await service.getSession(dshSession.id))?.readonly, false);
    await assert.rejects(() => service.prompt(ocSession.id, { text: '只读' }), /只读|未启动/);
    assert.equal(engines.get('dsh')?.stopCount, 0);
  } finally {
    await service.stop();
  }
});

test('AgentService：权限、token、端口等完整配置变化会重启对应引擎', async () => {
  const { service, engines } = buildService();
  try {
    const base = config('opencode');
    await service.start(base);
    await service.start({ ...base, model: { ...base.model } });
    assert.equal(engines.get('opencode')?.startCount, 1, '等价配置不应重启');

    const changed: EngineRuntimeConfig[] = [
      { ...base, permissionMode: 'ask' },
      { ...base, backend: { authToken: 'user-B' } },
      { ...base, model: { ...base.model, reasoningEffort: 'high' } },
      { ...base, engines: { opencode: { port: 4399 } } }
    ];
    for (const next of changed) {
      await service.start(next);
    }
    assert.equal(engines.get('opencode')?.startCount, 5);
  } finally {
    await service.stop();
  }
});

test('AgentService：opencode 启动失败不影响已运行的 dsh', async () => {
  const { service, engines } = buildService();
  try {
    await service.start(config('dsh'));
    const dsh = engines.get('dsh');
    assert.ok(dsh);
    await assert.rejects(() => service.switchEngine('opencode', config('opencode', 'fail')), /fake start failure/);
    assert.equal(service.activeEngine, 'dsh');
    assert.equal(dsh?.startCount, 1);
    assert.equal(dsh?.stopCount, 0);
    assert.equal(dsh?.status().state, 'ready');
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

test('AgentGateway：CORS 预检 204、本地 Origin 放行、外部 Origin 拒绝', async () => {
  const { service } = buildService();
  await service.start(config('dsh'));
  const gateway = new AgentGateway({ service, port: 0 });
  const port = await gateway.listen();
  const url = `http://127.0.0.1:${port}`;
  try {
    const preflight = await fetch(`${url}/agent/engine`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://127.0.0.1:3000',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-dataforge-token'
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3000');
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /content-type/);
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-dataforge-token/);

    const evil = await fetch(`${url}/agent/engine`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
    assert.equal(evil.headers.get('access-control-allow-origin'), null, '外部 Origin 不得返回 ACAO');

    // 浏览器风格：GET 也带 content-type，先预检再实际 POST。
    const crossPost = await fetch(`${url}/agent/engine`, {
      method: 'POST',
      headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
      body: JSON.stringify({ engine: 'opencode', config: config('opencode') })
    });
    assert.equal(crossPost.status, 200);
    assert.equal(crossPost.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  } finally {
    await gateway.close();
    await service.stop();
  }
});

test('AgentService：审批/提问按 requestId 归属路由，未知审批不误发 dsh', async () => {
  const { service, engines } = buildService();
  try {
    await service.start(config('dsh'));
    await service.switchEngine('opencode', config('opencode'));
    const dshSession = await service.createSession({ title: 'dsh', directory: '/tmp/dsh' });
    const ocSession = await service.createSession({ title: 'oc', directory: '/tmp/oc', engine: 'opencode' });

    // opencode 的 requestId 误带 dsh sessionId：dsh 先试但报缺少上下文，最终落在 opencode。
    engines.get('opencode')!.registerPermission('perm_oc');
    await service.respondPermission('perm_oc', 'once', dshSession.id);
    assert.equal(engines.get('dsh')!.permissionCalls.length, 0, '未知审批不得在 dsh 记录决策');
    assert.deepEqual(engines.get('opencode')!.permissionCalls.map(call => call.requestId), ['perm_oc']);

    // 正确归属：dsh 审批 + dsh sessionId 直接命中。
    engines.get('dsh')!.registerPermission('perm_dsh');
    await service.respondPermission('perm_dsh', 'reject', dshSession.id);
    assert.deepEqual(engines.get('dsh')!.permissionCalls.map(call => call.decision), ['reject']);

    await assert.rejects(
      () => service.respondPermission('perm_missing', 'once', dshSession.id),
      /缺少会话上下文|无法定位审批所属引擎/
    );

    engines.get('opencode')!.registerQuestion('frm_oc');
    await service.respondQuestion('frm_oc', [['actual']], ocSession.id, true);
    assert.equal(engines.get('dsh')!.questionCalls.length, 0);
    assert.deepEqual(engines.get('opencode')!.questionCalls, [
      { requestId: 'frm_oc', answers: [['actual']], cancelled: true }
    ]);
  } finally {
    await service.stop();
  }
});

test('AgentService：诊断会话缺省目录回退到 ~/.dataforge/diagnosis', async () => {
  const { service } = buildService();
  try {
    await service.start(config('dsh'));
    const session = await service.createSession({ title: '诊断', directory: '', metadata: { taskProfile: 'diag' } });
    assert.equal(session.directory, path.join(os.homedir(), '.dataforge', 'diagnosis'));
    assert.ok(fs.existsSync(session.directory), '默认诊断目录必须真实创建');
  } finally {
    await service.stop();
  }
});
