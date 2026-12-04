/**
 * 会话与 transcript 的唯一事实源。
 *
 * 引擎侧的 session 只是实现细节；切换引擎后历史仍从这里读取。
 * 当前用单 JSON 文件（原子写 + 150ms 合并），后续可平滑替换成 SQLite。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentMessage, AgentSession } from '../../common/agent/domain.js';

interface StoreFile {
  version: 1;
  sessions: AgentSession[];
  messages: Record<string, AgentMessage[]>;
}

export class TranscriptStore {
  private readonly sessions = new Map<string, AgentSession>();
  private readonly messages = new Map<string, AgentMessage[]>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly filePath?: string) {
    this.load();
  }

  private load(): void {
    if (!this.filePath) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const data = JSON.parse(raw) as StoreFile;
      for (const session of data.sessions ?? []) {
        if (session?.id) {
          this.sessions.set(session.id, { ...session, status: 'idle' });
        }
      }
      for (const [sessionId, list] of Object.entries(data.messages ?? {})) {
        if (Array.isArray(list)) {
          this.messages.set(sessionId, list);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[agent-store] 读取失败', error);
      }
    }
  }

  touch(): void {
    if (!this.filePath || this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 150);
    this.timer.unref?.();
  }

  flush(): void {
    if (!this.filePath) {
      return;
    }
    try {
      const data: StoreFile = {
        version: 1,
        sessions: [...this.sessions.values()],
        messages: Object.fromEntries(this.messages)
      };
      const tmp = `${this.filePath}.tmp`;
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, this.filePath);
    } catch (error) {
      console.warn('[agent-store] 写入失败', error);
    }
  }

  close(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.flush();
  }

  upsertSession(session: AgentSession): AgentSession {
    this.sessions.set(session.id, session);
    this.touch();
    return session;
  }

  getSession(id: string): AgentSession | null {
    const session = this.sessions.get(id);
    return session ? { ...session } : null;
  }

  listSessions(filter: { directory?: string; engine?: AgentSession['engine'] } = {}): AgentSession[] {
    const directory = filter.directory?.replace(/\/+$/, '');
    return [...this.sessions.values()]
      .filter(session => !directory || session.directory.replace(/\/+$/, '') === directory)
      .filter(session => !filter.engine || session.engine === filter.engine)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(session => ({ ...session }));
  }

  deleteSession(id: string): void {
    this.sessions.delete(id);
    this.messages.delete(id);
    this.touch();
  }

  /** 返回存储中的引用，适配器可原地更新后调用 touch。 */
  appendMessage(message: AgentMessage): AgentMessage {
    const list = this.messages.get(message.sessionId) ?? [];
    list.push(message);
    this.messages.set(message.sessionId, list);
    this.touch();
    return message;
  }

  /** 按 id 覆写（opencode 的 message.updated / part.updated 用）。 */
  upsertMessage(message: AgentMessage): AgentMessage {
    const list = this.messages.get(message.sessionId) ?? [];
    const index = list.findIndex(item => item.id === message.id);
    if (index >= 0) {
      list[index] = message;
    } else {
      list.push(message);
    }
    this.messages.set(message.sessionId, list);
    this.touch();
    return message;
  }

  getMessages(sessionId: string, query: { limit?: number; before?: string } = {}): AgentMessage[] {
    const list = this.messages.get(sessionId) ?? [];
    const limit = Math.max(1, query.limit ?? 200);
    const end = query.before ? list.findIndex(message => message.id === query.before) : list.length;
    const safeEnd = end < 0 ? list.length : end;
    const start = Math.max(0, safeEnd - limit);
    return list.slice(start, safeEnd).map(message => structuredClone(message));
  }

  /** 历史裁剪（回退/删除消息）。 */
  replaceMessages(sessionId: string, list: AgentMessage[]): void {
    this.messages.set(sessionId, list);
    this.touch();
  }

  touchMessage(sessionId: string): void {
    if (this.messages.has(sessionId)) {
      this.touch();
    }
  }

  getMessageCount(sessionId: string): number {
    return this.messages.get(sessionId)?.length ?? 0;
  }
}
