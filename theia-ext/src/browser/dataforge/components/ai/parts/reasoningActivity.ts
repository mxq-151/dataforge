/**
 * 思考分段的运行状态判定。
 *
 * DSH 引擎把一轮对话的所有步骤（多次工具调用、多段思考）都放在同一条
 * assistant 消息里，消息的 time.completed 只有整轮结束才写入；只看它会让
 * 运行中的每一步思考都显示“正在思考”。
 *
 * 实际的分段边界由后续 part 的出现决定：工具调用、正文或下一段思考开始时，
 * 上一段思考即已结束。因此按消息内 parts 的顺序判断——之后还有内容 part 的
 * 思考段视为已完成，只有最后一段正在生成时才算运行中。
 */

import type { Part } from '../../../types/agent-backend';

/** 标志步骤已推进到下一步的 part 类型；step-finish 等元信息 part 不算。 */
const CONTENT_PART_TYPES = new Set(['text', 'reasoning', 'tool', 'file', 'compaction']);

/**
 * part 是否标志着步骤已推进到下一步。
 * 正文的空壳 part（part.updated 已建、首个 delta 尚未到达）不算推进证据，
 * 否则上一段思考会在正文真正输出前被提前标成完成。
 */
export function isContentPart(part: Part): boolean {
  if (!CONTENT_PART_TYPES.has(part.type)) return false;
  if (part.type === 'text') {
    const text = (part as { text?: string }).text ?? '';
    return text.trim().length > 0;
  }
  return true;
}

export function isReasoningStreaming(
  partId: string,
  messageId: string,
  turnParts: Part[] | undefined,
  messageCompleted: boolean
): boolean {
  if (messageCompleted) return false;
  // 拿不到同轮 parts 时沿用消息级判断（整条消息未完成即视为运行中）
  if (!turnParts?.length) return true;

  const siblings = turnParts.filter(part => part.messageID === messageId);
  const index = siblings.findIndex(part => part.id === partId);
  if (index < 0) return true;

  for (let i = index + 1; i < siblings.length; i += 1) {
    if (isContentPart(siblings[i])) return false;
  }
  return true;
}
