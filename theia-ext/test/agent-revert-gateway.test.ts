/**
 * 回滚协议测试：AgentService 透传选项、AgentGateway 结果结构与错误码映射、session.reverted SSE。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  AgentEvent,
  AgentMessage,
  AgentSession,
  EngineCapabilities,
  EngineKind,
  EngineStatus,
  RevertResult
} from '../src/common/agent/domain.js';
import type {
  AgentEngine,
  CreateSessionInput,
  EngineRuntimeConfig,
  PromptInput,
  PromptResult,
  RevertOptions
} from '../src/common/agent/engine.js';
import { AgentService } from '../src/node/agent/service.js';
import { AgentGateway } from '../src/node/agent/gateway.js';
import { TranscriptStore } from '../src/node/agent/store.js';
import { RevertError } from '../src/node/agent/rollback/revert-error.js';

class RevertFakeEngine implements AgentEngine {
  readonly kind: EngineKind = 'dsh';
  readonly capabilities: EngineCapabilities = {
    agentPresets: false,
    commands: false,
    questions: false,
    todos: false,
    subagents: false,
    fileReview: false,
    revert: true,
    modelSwitch: false,
    structuredOutput: false
  };
  private started = false;
  private readonly sessions = new Map<string, AgentSession>();
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  revertCalls: Array<{ sessionId: string; messageId: string; partIdOrOptions?: string | RevertOptions }> = [];
  revertImpl: (sessionId: string, messageId: string) => Promise<RevertResult> = async () => ({
    ok: true,
    mode: { context: true, files: true },
    removedMessageIds: ['msg-u1'],
    restoredFiles: [{ path: 'docs/a.md', action: 'restored' }]
  });

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async start(_config: EngineRuntimeConfig): Promise<EngineStatus> {
    this.started = true;
    return this.status();
  }

  async stop(): Promise<void> {
    this.started = false;
  }

  status(): EngineStatus {
    return {
      kind: 'dsh',
      state: this.started ? 'ready' : 'stopped',
      capabilities: this.capabilities
    };
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const session: AgentSession = {
      id: `ses-${this.sessions.size + 1}`,
      engine: 'dsh',
      title: input.title ?? '',
      directory: input.directory,
      createdAt: 1,
      updatedAt: 1,
      status: 'idle'
    };
    this.sessions.set(session.id, session);
    return session;
  }

  async listSessions(): Promise<AgentSession[]> {
    return [...this.sessions.values()];
  }

  async getSession(id: string): Promise<AgentSession | null> {
    return this.sessions.get(id) ?? null;
  }

  async updateSession(id: string): Promise<AgentSession> {
    const session = this.sessions.get(id);
    if (!session) throw new Error('missing');
    return session;
  }

  async deleteSession(): Promise<void> {
    // noop
  }

  async getMessages(): Promise<AgentMessage[]> {
    return [];
  }

  async prompt(): Promise<PromptResult> {
    return { messageId: 'msg-a1', status: 'completed' };
  }

  async interrupt(): Promise<void> {}
  async respondPermission(): Promise<void> {}

  async revert(
    sessionId: string,
    messageId: string,
    partIdOrOptions?: string | RevertOptions
  ): Promise<RevertResult> {
    this.revertCalls.push({ sessionId, messageId, partIdOrOptions });
    const result = await this.revertImpl(sessionId, messageId);
    this.emit({
      type: 'session.reverted',
      sessionId,
      messageId,
      removedMessageIds: result.removedMessageIds,
      restoredFiles: result.restoredFiles
    });
    return result;
  }
}

async function buildGateway(): Promise<{
  service: AgentService;
  engine: RevertFakeEngine;
  gateway: AgentGateway;
  url: string;
  close: () => Promise<void>;
}> {
  const engine = new RevertFakeEngine();
  const service = new AgentService({
    store: new TranscriptStore(),
    createAdapter: () => engine
  });
  await service.start({
    engine: 'dsh',
    model: { provider: 'deepseek', id: 'deepseek-flash' },
    permissionMode: 'auto'
  });
  const session = await service.createSession({ title: '回滚', directory: '/tmp/revert-ws' });
  assert.equal(session.id, 'ses-1');
  const gateway = new AgentGateway({ service, port: 0 });
  const port = await gateway.listen();
  return {
    service,
    engine,
    gateway,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      await gateway.close();
      await service.stop();
    }
  };
}

async function postRevert(url: string, sessionId: string, body: Record<string, unknown>) {
  const response = await fetch(`${url}/agent/sessions/${sessionId}/revert`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const json = (await response.json()) as Record<string, any>;
  return { status: response.status, json };
}

test('RevertGateway：成功返回结果结构，选项与 partId 透传，错误码按协议映射', async () => {
  const ctx = await buildGateway();
  try {
    const success = await postRevert(ctx.url, 'ses-1', { messageId: 'msg-u1' });
    assert.equal(success.status, 200);
    assert.equal(success.json.ok, true);
    assert.deepEqual(success.json.result, {
      ok: true,
      mode: { context: true, files: true },
      removedMessageIds: ['msg-u1'],
      restoredFiles: [{ path: 'docs/a.md', action: 'restored' }]
    });
    assert.deepEqual(ctx.engine.revertCalls[0], {
      sessionId: 'ses-1',
      messageId: 'msg-u1',
      partIdOrOptions: undefined
    });

    await postRevert(ctx.url, 'ses-1', {
      messageId: 'msg-u1',
      restoreContext: false,
      restoreFiles: true
    });
    assert.deepEqual(ctx.engine.revertCalls[1].partIdOrOptions, {
      restoreContext: false,
      restoreFiles: true
    });

    await postRevert(ctx.url, 'ses-1', { messageId: 'msg-u1', partId: 'part-1' });
    assert.equal(ctx.engine.revertCalls[2].partIdOrOptions, 'part-1');

    ctx.engine.revertImpl = async () => {
      throw new RevertError(
        'E_ROLLBACK_ACTIVE_SESSIONS',
        '当前有 1 个会话正在执行或等待处理，请等待完成或中断后再回滚',
        409
      );
    };
    const active = await postRevert(ctx.url, 'ses-1', { messageId: 'msg-u1' });
    assert.equal(active.status, 409);
    assert.equal(active.json.code, 'E_ROLLBACK_ACTIVE_SESSIONS');
    assert.match(active.json.error, /正在执行/);

    ctx.engine.revertImpl = async () => {
      throw new RevertError('E_ROLLBACK_FAILED', '回滚失败，已尝试恢复原状态：boom', 500, '备份目录 /tmp/op');
    };
    const failed = await postRevert(ctx.url, 'ses-1', { messageId: 'msg-u1' });
    assert.equal(failed.status, 500);
    assert.equal(failed.json.code, 'E_ROLLBACK_FAILED');
    assert.equal(failed.json.detail, '备份目录 /tmp/op');

    const missing = await postRevert(ctx.url, 'ses-unknown', { messageId: 'msg-u1' });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, 'E_ROLLBACK_SESSION_NOT_FOUND');
  } finally {
    await ctx.close();
  }
});

test('RevertGateway：session.reverted 事件通过 SSE 广播（含 restoredFiles）', async () => {
  const ctx = await buildGateway();
  const controller = new AbortController();
  const events: Array<Record<string, any>> = [];
  const response = await fetch(`${ctx.url}/agent/events`, { signal: controller.signal });
  assert.equal(response.status, 200);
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
              events.push(JSON.parse(data));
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
  try {
    for (let i = 0; i < 100 && !events.some(event => event.type === 'snapshot'); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await postRevert(ctx.url, 'ses-1', { messageId: 'msg-u1' });
    for (let i = 0; i < 100 && !events.some(event => event.type === 'session.reverted'); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const reverted = events.find(event => event.type === 'session.reverted');
    assert.ok(reverted);
    assert.equal(reverted.sessionId, 'ses-1');
    assert.equal(reverted.messageId, 'msg-u1');
    assert.deepEqual(reverted.removedMessageIds, ['msg-u1']);
    assert.deepEqual(reverted.restoredFiles, [{ path: 'docs/a.md', action: 'restored' }]);
  } finally {
    controller.abort();
    await ctx.close();
  }
});
