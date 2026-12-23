/**
 * 时间线投影：引擎按 committed 消息下发内容，一步结束到下一步思考提交之间没有任何
 * 正在运行的行。此时应在末尾补“正在思考”占位（避免看起来没在工作）；
 * 但已有运行中的工具行 / 思考行时不能重复显示。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { constructMessageRows } from '../src/browser/dataforge/components/ai/timeline/projection';
import type { Part, UserMessage, AssistantMessage } from '../src/browser/dataforge/types/agent-view';

const USER = {
  id: 'user-1',
  sessionID: 'ses-1',
  role: 'user',
  time: { created: 1 }
} as unknown as UserMessage;

function assistantMessage(completed?: number): AssistantMessage {
  return {
    id: 'msg-1',
    sessionID: 'ses-1',
    role: 'assistant',
    parentID: 'user-1',
    time: { created: 2, completed }
  } as unknown as AssistantMessage;
}

function reasoningPart(id: string, text: string): Part {
  return { id, sessionID: 'ses-1', messageID: 'msg-1', type: 'reasoning', text } as unknown as Part;
}

function toolPart(id: string, status: 'pending' | 'running' | 'completed' | 'error', tool = 'run_sql'): Part {
  return {
    id,
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'tool',
    tool,
    state: { status, input: {} }
  } as unknown as Part;
}

function hasThinkingRow(rows: ReturnType<typeof constructMessageRows>): boolean {
  return rows.some(row => row._tag === 'Thinking');
}

describe('constructMessageRows：等待下一步时的「正在思考」占位', () => {
  const partsOf = (parts: Part[]) => (messageID: string) => (messageID === 'msg-1' ? parts : []);

  test('工具已完成、下一步思考尚未提交时补“正在思考”行', () => {
    const rows = constructMessageRows(
      USER,
      partsOf([reasoningPart('r1', '第一步思考'), toolPart('t1', 'completed')]),
      [assistantMessage()],
      0,
      true,
      'busy',
      true
    );
    assert.equal(hasThinkingRow(rows), true);
    const thinking = rows.find(row => row._tag === 'Thinking');
    assert.equal(thinking?.reasoningHeading, undefined);
  });

  test('工具运行中时不重复显示“正在思考”', () => {
    const rows = constructMessageRows(
      USER,
      partsOf([reasoningPart('r1', '第一步思考'), toolPart('t1', 'running')]),
      [assistantMessage()],
      0,
      true,
      'busy',
      true
    );
    assert.equal(hasThinkingRow(rows), false);
  });

  test('最后一段是思考（行内自带“正在思考”）时不重复显示', () => {
    const rows = constructMessageRows(
      USER,
      partsOf([reasoningPart('r1', '第一步思考'), toolPart('t1', 'completed'), reasoningPart('r2', '第二步思考')]),
      [assistantMessage()],
      0,
      true,
      'busy',
      true
    );
    assert.equal(hasThinkingRow(rows), false);
  });

  test('空文本思考占位行在时，不重复显示“正在思考”', () => {
    const rows = constructMessageRows(
      USER,
      partsOf([toolPart('t1', 'completed'), reasoningPart('r2', '')]),
      [assistantMessage()],
      0,
      true,
      'busy',
      true
    );
    assert.equal(hasThinkingRow(rows), false);
  });

  test('尚无任何内容时显示“正在思考”并沿用首个思考标题', () => {
    const rows = constructMessageRows(USER, partsOf([]), [assistantMessage()], 0, true, 'busy', true);
    assert.equal(hasThinkingRow(rows), true);
  });

  test('关闭思考显示时，等待下一步仍显示“正在思考”，工具运行中不显示', () => {
    const waiting = constructMessageRows(
      USER,
      partsOf([reasoningPart('r1', '第一步思考'), toolPart('t1', 'completed')]),
      [assistantMessage()],
      0,
      false,
      'busy',
      true
    );
    assert.equal(hasThinkingRow(waiting), true);

    const running = constructMessageRows(
      USER,
      partsOf([reasoningPart('r1', '第一步思考'), toolPart('t1', 'running')]),
      [assistantMessage()],
      0,
      false,
      'busy',
      true
    );
    assert.equal(hasThinkingRow(running), false);
  });

  test('非活跃 turn / 会话空闲时不显示“正在思考”', () => {
    const idle = constructMessageRows(
      USER,
      partsOf([reasoningPart('r1', '思考'), toolPart('t1', 'completed')]),
      [assistantMessage()],
      0,
      true,
      'idle',
      false
    );
    assert.equal(hasThinkingRow(idle), false);
  });

  test('隐藏工具（todowrite）运行中不阻塞“正在思考”判断', () => {
    const rows = constructMessageRows(
      USER,
      partsOf([reasoningPart('r1', '思考'), toolPart('t1', 'completed'), toolPart('t2', 'running', 'todowrite')]),
      [assistantMessage()],
      0,
      true,
      'busy',
      true
    );
    // todowrite 不渲染：最后仍是“已完成的工具”→ 需要补“正在思考”占位
    assert.equal(hasThinkingRow(rows), true);
  });
});
