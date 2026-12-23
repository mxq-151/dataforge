/**
 * projection.ts — turn-based 行投影逻辑
 *
 * 对齐 opencode 桌面版 projection.ts + rows.ts 的 constructMessageRows，
 * 适配 React + TypeScript（不使用 effect/SolidJS）。
 *
 * 核心函数：
 * - constructMessageRows: 将一个 user message turn 展平为 TimelineRow[]
 * - groupParts: 合并连续 read/glob/grep/list 为 context 组
 * - renderable: 过滤不可渲染的 part
 * - reuseTimelineRows: 引用复用优化
 * - reasoningHeading: 提取 reasoning 首个标题
 * - assistantMessagesByParent: 按 parentID 分组 assistant 消息
 * - activeMessageID: 找当前活跃 turn 的 user message ID
 */

import type { Part, SessionStatus, SnapshotFileDiff, UserMessage, AssistantMessage } from '../../../types/agent-view';
import type { MessageEntry, Todo, FileChange } from '../../../types/agent-backend';
import {
  TimelineRow,
  rowKey,
  rowEquals,
  type TimelineRow as TimelineRowType,
  type SummaryDiff,
    type PartRef,
    type PartGroup
  } from './rows';
import { isContentPart } from '../parts/reasoningActivity';

// PartRef / PartGroup 已迁至 rows.ts（消除两文件的循环依赖），此处 re-export 保持兼容
export type { PartRef, PartGroup };

// ── 常量 ──────────────────────────────────────────────────────

const CONTEXT_GROUP_TOOLS = new Set(['read', 'glob', 'grep', 'list']);
const HIDDEN_TOOLS = new Set(['todowrite']);

// ── groupParts: 合并连续 read/glob/grep/list 为 context 组 ─────

export function groupParts(parts: { messageID: string; part: Part }[]): PartGroup[] {
  const result: PartGroup[] = [];
  let start = -1;

  const flush = (end: number) => {
    if (start < 0) return;
    const first = parts[start];
    const last = parts[end];
    if (!first || !last) {
      start = -1;
      return;
    }
    result.push({
      key: `context:${first.part.id}`,
      type: 'context',
      refs: parts.slice(start, end + 1).map(item => ({
        messageID: item.messageID,
        partID: item.part.id
      }))
    });
    start = -1;
  };

  parts.forEach((item, index) => {
    if (isContextGroupTool(item.part)) {
      if (start < 0) start = index;
      return;
    }

    flush(index - 1);
    result.push({
      key: `part:${item.messageID}:${item.part.id}`,
      type: 'part',
      ref: {
        messageID: item.messageID,
        partID: item.part.id
      }
    });
  });

  flush(parts.length - 1);
  return result;
}

function isContextGroupTool(part: Part): boolean {
  return part.type === 'tool' && CONTEXT_GROUP_TOOLS.has((part as { tool: string }).tool);
}

// ── renderable: 过滤不可渲染的 part ────────────────────────────

export function renderable(part: Part, showReasoningSummaries = true): boolean {
  if (part.type === 'tool') {
    const toolPart = part as { tool: string; state: { status: string; metadata?: Record<string, unknown> } };
    // 子 Agent 的内部调用只在派发卡片的过程树中展示，不在主时间线重复平铺。
    if (toolPart.state.metadata?.role === 'child') return false;
    if (HIDDEN_TOOLS.has(toolPart.tool)) return false;
    if (toolPart.tool === 'question') {
      return toolPart.state.status !== 'pending' && toolPart.state.status !== 'running';
    }
    return true;
  }
  if (part.type === 'text') {
    return !!(part as { text: string }).text?.trim();
  }
  if (part.type === 'reasoning') {
    return showReasoningSummaries && !!(part as { text: string }).text?.trim();
  }
  // 对齐桌面版：只 compaction 可渲染；step-finish/snapshot/subtask/patch/retry 等不渲染
  return part.type === 'compaction';
}

/**
 * 流式刚开始的思考段：后端已创建 reasoning part（part.updated 的空文本），
 * 但首个 delta 尚未到达。此时也要生成思考行显示“正在思考”，否则模型思考期间
 * 界面没有任何运行中的行，看起来像智能体没在工作。
 * 只放行：消息未完成、思考文本为空、且是该消息最后一个内容 part 的 reasoning。
 */
function isPendingReasoning(
  part: Part,
  message: AssistantMessage,
  messageParts: Part[],
  showReasoning: boolean
): boolean {
  if (!showReasoning || part.type !== 'reasoning') return false;
  if (((part as { text?: string }).text ?? '').trim()) return false;
  if (typeof message.time?.completed === 'number') return false;
  const index = messageParts.indexOf(part);
  if (index < 0) return false;
  for (let i = index + 1; i < messageParts.length; i += 1) {
    if (isContentPart(messageParts[i])) return false;
  }
  return true;
}

/**
 * 是否需要在时间线末尾补一行“正在思考”占位。
 *
 * 引擎按 committed 消息整段下发内容：一步思考/工具结束到下一步思考提交之间，
 * 时间线上最后一行是已完成的工具或思考，没有任何正在运行的行。此时补一行
 * “正在思考”，避免看起来像智能体没在工作。已有运行中的工具行、思考行
 * （含空文本占位）或正文输出时不重复显示。
 */
function needsThinkingRow(
  assistantMessages: AssistantMessage[],
  getMessageParts: (messageID: string) => Part[],
  showReasoning: boolean
): boolean {
  const active = [...assistantMessages].reverse().find(message => typeof message.time?.completed !== 'number');
  if (!active) return true;

  const parts = getMessageParts(active.id);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (part.type === 'tool') {
      // 子 Agent 内部调用 / todowrite 等不渲染的工具不参与判断
      if (!renderable(part, showReasoning)) continue;
      const status = (part as { state?: { status?: string } }).state?.status;
      // 工具运行中：工具行自身已有运行中提示，不再叠加“正在思考”
      return status !== 'running' && status !== 'pending';
    }
    if (part.type === 'reasoning') {
      if (!showReasoning) continue;
      // 最后一段思考已有对应思考行（流式中或空文本占位）→ 行内自带“正在思考”
      return false;
    }
    if (part.type === 'text') {
      if (!((part as { text?: string }).text ?? '').trim()) continue;
      return false;
    }
    if (part.type === 'file' || part.type === 'compaction') {
      if (!renderable(part, showReasoning)) continue;
      return false;
    }
    // step-finish / snapshot / patch / retry 等非过程 part 跳过
  }
  return true;
}

// ── constructMessageRows: 将一个 user message turn 展平为行 ────

/** 该 turn 末尾内联展示的内容（执行计划 / 文件变更） */
export interface TurnInlineOptions {
  /** 执行计划（todos），仅传给最后建立计划的 turn */
  todos?: Todo[];
  /** 文件变更，仅传给最后产生变更的 turn */
  fileChanges?: FileChange[];
}

/**
 * @param userMessage 用户消息
 * @param getMessageParts 根据 messageID 获取 parts 的函数
 * @param assistantMessages 该 user message 对应的 assistant 消息列表
 * @param index 该 user message 在所有 user messages 中的索引
 * @param showReasoning 是否显示 reasoning
 * @param status 当前会话状态类型
 * @param isActive 该 turn 是否为活跃 turn
 * @param inline 内联行选项（执行计划 / 文件变更），未提供则不生成对应行
 */
export function constructMessageRows(
  userMessage: UserMessage,
  getMessageParts: (messageID: string) => Part[],
  assistantMessages: AssistantMessage[],
  index: number,
  showReasoning: boolean,
  status: SessionStatus['type'],
  isActive: boolean,
  inline?: TurnInlineOptions
): TimelineRowType[] {
  const rows: TimelineRowType[] = [];

  const previousUserMessage = index > 0;
  const userParts = getMessageParts(userMessage.id);
  const compaction = userParts.some(p => p.type === 'compaction');
  const interruptedMessageIndex = assistantMessages.findIndex(m => m.error?.name === 'MessageAbortedError');
  const interrupted = interruptedMessageIndex !== -1;
  const error = assistantMessages.find(m => m.error && m.error.name !== 'MessageAbortedError')?.error;

  // 过滤可渲染的 assistant parts
  const assistantPartRefs = assistantMessages.flatMap((message, messageIndex) => {
    const messageParts = getMessageParts(message.id);
    return messageParts
      .filter(part => renderable(part, showReasoning) || isPendingReasoning(part, message, messageParts, showReasoning))
      .map(part => ({ messageID: message.id, messageIndex, part }));
  });

  // 分组 assistant parts，interrupted 时在断点处插入 interrupted divider
  const assistantItems: Array<{ type: 'part'; group: PartGroup } | { type: 'interrupted' }> =
    interrupted && !compaction
      ? [
          ...groupParts(assistantPartRefs.filter(ref => ref.messageIndex <= interruptedMessageIndex)).map(group => ({
            type: 'part' as const,
            group
          })),
          { type: 'interrupted' as const },
          ...groupParts(assistantPartRefs.filter(ref => ref.messageIndex > interruptedMessageIndex)).map(group => ({
            type: 'part' as const,
            group
          }))
        ]
      : groupParts(assistantPartRefs).map(group => ({ type: 'part' as const, group }));

  // ── 按顺序构造行 ──

  if (previousUserMessage) {
    rows.push(TimelineRow.TurnGap(userMessage.id));
  }

  rows.push(TimelineRow.UserMessage(userMessage.id, true));

  if (compaction) {
    rows.push(TimelineRow.TurnDivider(userMessage.id, 'compaction'));
  }

  let assistantGroupIndex = 0;
  assistantItems.forEach(item => {
    if (item.type === 'interrupted') {
      rows.push(TimelineRow.TurnDivider(userMessage.id, 'interrupted'));
      return;
    }

    rows.push(TimelineRow.AssistantPart(userMessage.id, item.group, assistantGroupIndex > 0));
    assistantGroupIndex += 1;
  });

  // Thinking 行：活跃 + busy + 无错误，且当前没有正在运行的过程行
  if (isActive && status === 'busy' && !error && needsThinkingRow(assistantMessages, getMessageParts, showReasoning)) {
    // 仅在还没有任何可见内容时才附带思考标题；等待下一步时不展示旧标题
    const heading =
      assistantPartRefs.length === 0
        ? assistantMessages
            .flatMap(message => getMessageParts(message.id))
            .map(part =>
              part.type === 'reasoning' && (part as { text: string }).text ? reasoningHeading((part as { text: string }).text) : undefined
            )
            .find((value): value is string => !!value)
        : undefined;

    rows.push(TimelineRow.Thinking(userMessage.id, heading));
  }

  // Retry 行：活跃 + retry
  if (isActive && status === 'retry') {
    rows.push(TimelineRow.Retry(userMessage.id));
  }

  // DiffSummary 行：turn 结束时（idle 或非活跃）
  const diffs = (userMessage.summary?.diffs ?? [])
    .reduceRight<SummaryDiff[]>((result, diff) => {
      if (!isSummaryDiff(diff)) return result;
      if (result.some(item => item.file === diff.file)) return result;
      result.push(diff);
      return result;
    }, [])
    .reverse();
  if (diffs.length > 0 && (status === 'idle' || !isActive)) {
    rows.push(TimelineRow.DiffSummary(userMessage.id, diffs));
  }

  // 内联行：执行计划 / 文件变更（内联到该 turn 的对话流中，随消息滚动展示）
  if (inline?.todos && inline.todos.length > 0) {
    rows.push(TimelineRow.Todo(userMessage.id, inline.todos));
  }
  if (inline?.fileChanges && inline.fileChanges.length > 0) {
    rows.push(TimelineRow.FileChange(userMessage.id, inline.fileChanges));
  }

  // Error 行
  if (error) {
    const data = error.data?.message;
    rows.push(
      TimelineRow.Error(
        userMessage.id,
        unwrapErrorMessage(typeof data === 'string' ? data : data === undefined || data === null ? '' : String(data))
      )
    );
  }

  return rows;
}

function isSummaryDiff(value: SnapshotFileDiff): value is SummaryDiff {
  return typeof value.file === 'string';
}

// ── reasoningHeading: 提取 reasoning 首个标题 ──────────────────

export function reasoningHeading(text: string): string | undefined {
  const markdown = text.replace(/\r\n?/g, '\n');

  // HTML 标题
  const html = markdown.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i);
  if (html?.[1]) {
    const value = cleanHeading(html[1].replace(/<[^>]+>/g, ' '));
    if (value) return value;
  }

  // ATX 标题 (# Title)
  const atx = markdown.match(/^\s{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/m);
  if (atx?.[1]) {
    const value = cleanHeading(atx[1]);
    if (value) return value;
  }

  // Setext 标题 (Title\n=====)
  const setext = markdown.match(/^([^\n]+)\n(?:=+|-+)\s*$/m);
  if (setext?.[1]) {
    const value = cleanHeading(setext[1]);
    if (value) return value;
  }

  // Strong 标题 (**Title**)
  const strong = markdown.match(/^\s*(?:\*\*|__)(.+?)(?:\*\*|__)\s*$/m);
  if (strong?.[1]) {
    const value = cleanHeading(strong[1]);
    if (value) return value;
  }

  return undefined;
}

function cleanHeading(value: string): string {
  return value
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(?<![\w*])\*\*(?=\S)([\s\S]*?\S)\*\*(?![\w*])/g, '$1')
    .replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1')
    .replace(/(?<![\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, '$1')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .trim();
}

// ── unwrapErrorMessage: 从 JSON 错误中提取消息 ─────────────────

function unwrapErrorMessage(message: string): string {
  const text = message.replace(/^Error:\s*/, '').trim();

  const parse = (value: string) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  };

  const read = (value: string) => {
    const first = parse(value);
    if (typeof first !== 'string') return first;
    return parse(first.trim());
  };

  let json = read(text);

  if (json === undefined) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) json = read(text.slice(start, end + 1));
  }

  if (!record(json)) return message;

  const err = record(json.error) ? json.error : undefined;
  if (err) {
    const type = typeof err.type === 'string' ? err.type : undefined;
    const msg = typeof err.message === 'string' ? err.message : undefined;
    if (type && msg) return `${type}: ${msg}`;
    if (msg) return msg;
    if (type) return type;
    const code = typeof err.code === 'string' ? err.code : undefined;
    if (code) return code;
  }

  const msg = typeof json.message === 'string' ? json.message : undefined;
  if (msg) return msg;

  const reason = typeof json.error === 'string' ? json.error : undefined;
  if (reason) return reason;

  return message;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// ── reuseTimelineRows: 引用复用优化 ───────────────────────────

export function reuseTimelineRows(previous: TimelineRowType[] | undefined, rows: TimelineRowType[]): TimelineRowType[] {
  if (!previous?.length) return rows;
  const byKey = new Map(previous.map(row => [rowKey(row), row] as const));
  const next = rows.map(row => {
    const existing = byKey.get(rowKey(row));
    if (!existing) return row;
    return rowEquals(existing, row) ? existing : row;
  });
  if (previous.length === next.length && previous.every((row, index) => row === next[index])) {
    return previous;
  }
  return next;
}

// ── assistantMessagesByParent: 按 parentID 分组 assistant 消息 ─

export function assistantMessagesByParent(messages: MessageEntry[]): Map<string, AssistantMessage[]> {
  const result = new Map<string, AssistantMessage[]>();
  messages.forEach(entry => {
    if (entry.info.role !== 'assistant') return;
    const assistantMsg = entry.info as AssistantMessage;
    const parentID = assistantMsg.parentID;
    if (!parentID) return;
    const list = result.get(parentID);
    if (list) {
      list.push(assistantMsg);
    } else {
      result.set(parentID, [assistantMsg]);
    }
  });
  return result;
}

// ── activeMessageID: 找当前活跃 turn 的 user message ID ────────

export function activeMessageID(messages: MessageEntry[], status: SessionStatus['type']): string | undefined {
  // 找最后一个 time.completed 未定义的 assistant 消息
  const lastActiveAssistant = [...messages].reverse().find(entry => {
    if (entry.info.role !== 'assistant') return false;
    const assistantMsg = entry.info as AssistantMessage;
    return typeof assistantMsg.time.completed !== 'number';
  });

  if (lastActiveAssistant) {
    const assistantMsg = lastActiveAssistant.info as AssistantMessage;
    const parentID = assistantMsg.parentID;
    if (parentID) {
      const parentEntry = messages.find(entry => entry.info.id === parentID);
      if (parentEntry?.info.role === 'user') return parentEntry.info.id;
    }
  }

  // idle 时不返回 fallback
  if (status === 'idle') return undefined;

  // 回退到最后一个 user message
  const lastUser = [...messages].reverse().find(entry => entry.info.role === 'user');
  return lastUser?.info.id;
}
