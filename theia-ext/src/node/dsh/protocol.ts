/**
 * opencode v2 wire 形状的构造工具。
 *
 * 现有 UI 使用应用自有的 info + parts 视图类型，dsh 引擎继续输出兼容的
 * Session/Message/Part/GlobalEvent JSON。
 * 这一层只负责构造视图期望的协议 JSON，
 * 让所有 UI 组件（开发助手 / 数据探索 / 调度诊断 / 本体建模）无需改动。
 */
import { randomUUID } from 'node:crypto';

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

/** SSE 帧：GET /global/event 的 stream 元素形状。 */
export function globalEvent(directory: string, type: string, properties: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    directory,
    payload: { id: newId('evt'), type, properties }
  };
}

export interface SessionRecord {
  id: string;
  acpSessionId?: string;
  title: string;
  directory: string;
  createdAt: number;
  updatedAt: number;
  parentID?: string;
  agent?: string;
  model?: string;
  busy: boolean;
  /** 当前正在执行的 prompt 的流式状态（由桥接层填充）。 */
  currentRun?: any;
}

export interface MessageEntry {
  info: Record<string, any>;
  parts: Array<Record<string, any>>;
}

export function sessionJson(session: SessionRecord): Record<string, unknown> {
  return {
    id: session.id,
    slug: session.title || session.id.slice(0, 8),
    projectID: 'global',
    directory: session.directory,
    title: session.title,
    version: 'dsh-bridge',
    time: { created: session.createdAt, updated: session.updatedAt },
    ...(session.parentID ? { parentID: session.parentID } : {}),
    ...(session.agent ? { agent: session.agent } : {}),
    ...(session.model ? { model: { providerID: 'deepseek', modelID: session.model } } : {}),
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total: 0 }
  };
}

export function userMessage(session: SessionRecord, text: string, model?: string): MessageEntry {
  return {
    info: {
      id: newId('msg'),
      sessionID: session.id,
      role: 'user',
      time: { created: Date.now() },
      agent: session.agent ?? 'build',
      model: { providerID: 'deepseek', modelID: model ?? session.model ?? 'deepseek-v4-flash' }
    },
    parts: [
      {
        id: newId('prt'),
        sessionID: session.id,
        messageID: '',
        type: 'text',
        text,
        time: { start: Date.now() }
      }
    ]
  };
}

export function assistantMessage(session: SessionRecord, parentID: string, model?: string): MessageEntry {
  return {
    info: {
      id: newId('msg'),
      sessionID: session.id,
      role: 'assistant',
      time: { created: Date.now() },
      parentID,
      modelID: model ?? session.model ?? 'deepseek-v4-flash',
      providerID: 'deepseek',
      mode: 'primary',
      agent: session.agent ?? 'build',
      path: { cwd: session.directory, root: session.directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total: 0 }
    },
    parts: []
  };
}

export function textPart(session: SessionRecord, messageID: string, text = ''): Record<string, any> {
  return {
    id: newId('prt'),
    sessionID: session.id,
    messageID,
    type: 'text',
    text,
    time: { start: Date.now() }
  };
}

export function reasoningPart(session: SessionRecord, messageID: string, text = ''): Record<string, any> {
  return {
    id: newId('prt'),
    sessionID: session.id,
    messageID,
    type: 'reasoning',
    text,
    time: { start: Date.now(), end: Date.now() }
  };
}

export function toolPart(
  session: SessionRecord,
  messageID: string,
  callId: string,
  name: string,
  input: unknown
): Record<string, any> {
  return {
    id: newId('prt'),
    sessionID: session.id,
    messageID,
    type: 'tool',
    callID: callId,
    tool: name,
    state: { status: 'running', input, title: name, time: { start: Date.now() } }
  };
}

export function stepFinishPart(session: SessionRecord, messageID: string, used?: number, size?: number): Record<string, any> {
  return {
    id: newId('prt'),
    sessionID: session.id,
    messageID,
    type: 'step-finish',
    reason: 'stop',
    cost: 0,
    tokens: {
      input: used ?? 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
      total: used ?? 0
    },
    ...(size ? { contextLimit: size } : {})
  };
}

/** 把 ACP ContentBlock 转成纯文本（本桥接只透传文本；图片等保留占位说明）。 */
export function acpContentToText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!content || typeof content !== 'object') {
    return '';
  }
  const block = content as Record<string, unknown>;
  if (block.type === 'text' && typeof block.text === 'string') {
    return block.text;
  }
  if (typeof block.text === 'string') {
    return block.text;
  }
  return '';
}

/** 把 ACP rawInput（可能是非法 JSON 字符串）规范成工具入参对象。 */
export function normalizeToolInput(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : { input: raw };
    } catch {
      return { input: raw };
    }
  }
  return {};
}

export function toolOutputText(content: unknown): string {
  if (!Array.isArray(content)) {
    return '';
  }
  const chunks: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const block = (item as Record<string, unknown>).content ?? item;
    const text = acpContentToText(block);
    if (text) {
      chunks.push(text);
    }
  }
  return chunks.join('\n');
}
