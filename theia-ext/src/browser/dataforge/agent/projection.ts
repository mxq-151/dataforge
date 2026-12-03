/**
 * 领域模型 → 现有 UI 视图模型（MessageEntry / Part）。
 *
 * 组件层不做改动；opencode 风格字段名在这里集中映射。
 */
import type { AgentMessage, AgentPart } from '../../../common/agent/domain.js';
import type { MessageEntry, Part } from '../types/opencode-backend';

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
