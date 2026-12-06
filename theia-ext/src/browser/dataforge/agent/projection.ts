/**
 * 领域模型 → 现有 UI 视图模型（MessageEntry / Part）。
 *
 * 组件层不做改动；opencode 风格字段名在这里集中映射。
 */
import type { AgentMessage, AgentPart } from '../../../common/agent/domain.js';
import type { MessageEntry, Part } from '../types/agent-backend';

export function toViewPart(part: AgentPart): Part {
  switch (part.type) {
    case 'text':
      return { id: part.id, type: 'text', text: part.text, messageID: part.messageId, sessionID: part.sessionId } as unknown as Part;
    case 'reasoning':
      return {
        id: part.id,
        type: 'reasoning',
        text: part.text,
        messageID: part.messageId,
        sessionID: part.sessionId,
        time: { start: Date.now() }
      } as unknown as Part;
    case 'tool':
      return {
        id: part.id,
        type: 'tool',
        callID: part.callId,
        tool: part.name,
        messageID: part.messageId,
        sessionID: part.sessionId,
        state: {
          status: part.status,
          input: part.input,
          output: part.output,
          error: part.error,
          title: part.title,
          metadata: part.metadata,
          time: { start: part.startedAt, end: part.endedAt }
        }
      } as unknown as Part;
    case 'file':
      return {
        id: part.id,
        type: 'file',
        url: part.path,
        mime: part.mime,
        messageID: part.messageId,
        sessionID: part.sessionId
      } as unknown as Part;
    case 'step':
      return {
        id: part.id,
        type: 'step-finish',
        reason: 'stop',
        cost: part.cost ?? 0,
        messageID: part.messageId,
        sessionID: part.sessionId,
        tokens: part.tokens
          ? {
              input: part.tokens.input,
              output: part.tokens.output,
              reasoning: part.tokens.reasoning,
              cache: { read: part.tokens.cacheRead, write: part.tokens.cacheWrite },
              total: part.tokens.total
            }
          : { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
      } as unknown as Part;
    case 'error':
      return {
        id: part.id,
        type: 'text',
        text: `\n\n**执行失败**：${part.message}`,
        messageID: part.messageId,
        sessionID: part.sessionId
      } as unknown as Part;
    default:
      return { id: 'unknown', type: 'text', text: '' } as unknown as Part;
  }
}

export function toViewMessage(message: AgentMessage): MessageEntry {
  const tokens = message.tokens;
  const info = {
    id: message.id,
    sessionID: message.sessionId,
    role: message.role,
    // 时间线按 parentID 把 assistant 回复挂到 user 轮次，缺失会导致回复不可见。
    parentID: message.parentId,
    time: { created: message.createdAt, completed: message.completedAt },
    finish: message.status === 'completed' ? 'stop' : message.status === 'error' ? 'error' : message.status === 'aborted' ? 'abort' : undefined,
    modelID: message.model?.id,
    providerID: message.model?.provider,
    tokens: tokens
      ? {
          input: tokens.input,
          output: tokens.output,
          reasoning: tokens.reasoning,
          cache: { read: tokens.cacheRead, write: tokens.cacheWrite },
          total: tokens.total
        }
      : undefined
  };
  return {
    info: info as unknown as MessageEntry['info'],
    parts: message.parts.map(toViewPart)
  };
}

/**
 * 兜底补齐 assistant 消息的 parentID。
 *
 * 时间线（assistantMessagesByParent）严格按 parentID 把助手回复挂到用户轮次；
 * 一旦缺失，回复会整条从界面消失（用户消息仍显示）。这里按 createdAt 升序
 * 把每条 assistant 归到它之前最近的 user 消息。
 *
 * 两种需要纠正的情况：
 * 1. 引擎没给 parentID；
 * 2. parentID 指向的 user 已不在当前列表里（例如流式事件先挂到了乐观用户消息，
 *    真实用户消息到达后乐观消息被移除）。
 * 已有且仍有效的 parentID 保持原引用，避免无谓重渲染。
 */
export function attachParentTurns(entries: MessageEntry[]): MessageEntry[] {
  const userIds = new Set(entries.filter(entry => entry.info.role === 'user').map(entry => entry.info.id));
  const ordered = [...entries].sort((a, b) => (a.info.time?.created ?? 0) - (b.info.time?.created ?? 0));
  const inferred = new Map<string, string>();
  let lastUserID: string | undefined;
  for (const entry of ordered) {
    if (entry.info.role === 'user') {
      lastUserID = entry.info.id;
    } else if (entry.info.role === 'assistant') {
      const existing = (entry.info as { parentID?: string }).parentID;
      if ((!existing || !userIds.has(existing)) && lastUserID) {
        inferred.set(entry.info.id, lastUserID);
      }
    }
  }
  if (inferred.size === 0) {
    return entries;
  }
  return entries.map(entry => {
    if (entry.info.role !== 'assistant') return entry;
    const parentID = inferred.get(entry.info.id);
    if (!parentID) return entry;
    return { ...entry, info: { ...entry.info, parentID } as MessageEntry['info'] };
  });
}
