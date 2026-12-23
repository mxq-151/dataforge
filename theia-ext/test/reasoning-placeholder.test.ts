/**
 * 时间线投影：流式刚开始、思考文本尚未到达（首个 delta 之前）时，
 * 也要为当前思考段生成思考行（显示“正在思考”），不能让界面看起来没有在工作。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { constructMessageRows } from '../src/browser/dataforge/components/ai/timeline/projection';
import type { AssistantPartRow } from '../src/browser/dataforge/components/ai/timeline/rows';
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

const toolPart = {
  id: 't1',
  sessionID: 'ses-1',
  messageID: 'msg-1',
  type: 'tool',
  tool: 'run_sql',
  state: { status: 'running', input: {} }
} as unknown as Part;

function partRows(rows: ReturnType<typeof constructMessageRows>): AssistantPartRow[] {
  return rows.filter((row): row is AssistantPartRow => row._tag === 'AssistantPart');
}

describe('constructMessageRows：流式思考占位行', () => {
  const partsOf = (parts: Part[]) => (messageID: string) => (messageID === 'msg-1' ? parts : []);

  test('流式中的空文本思考段也生成思考行，并取代 Thinking 占位行', () => {
    const rows = constructMessageRows(USER, partsOf([reasoningPart('r1', '')]), [assistantMessage()], 0, true, 'busy', true);
    const rowsOfParts = partRows(rows);
    assert.equal(rowsOfParts.length, 1);
    assert.deepEqual(rowsOfParts[0].group, {
      key: 'part:msg-1:r1',
      type: 'part',
      ref: { messageID: 'msg-1', partID: 'r1' }
    });
    assert.equal(rows.some(row => row._tag === 'Thinking'), false);
  });

  test('消息完成后空文本思考段不再占位', () => {
    const rows = constructMessageRows(USER, partsOf([reasoningPart('r1', '')]), [assistantMessage(3)], 0, true, 'idle', false);
    assert.equal(partRows(rows).length, 0);
  });

  test('关闭思考显示时不生成占位行', () => {
    const rows = constructMessageRows(USER, partsOf([reasoningPart('r1', '')]), [assistantMessage()], 0, false, 'busy', true);
    assert.equal(partRows(rows).length, 0);
  });

  test('思考后已有工具调用时，空文本思考段不再占位', () => {
    const rows = constructMessageRows(
      USER,
      partsOf([reasoningPart('r1', ''), toolPart]),
      [assistantMessage()],
      0,
      true,
      'busy',
      true
    );
    const hasReasoningRow = partRows(rows).some(row => row.group.type === 'part' && row.group.ref.partID === 'r1');
    assert.equal(hasReasoningRow, false);
  });

  test('有非空文本的思考段按常规渲染', () => {
    const rows = constructMessageRows(USER, partsOf([reasoningPart('r1', 'Let me check')]), [assistantMessage()], 0, true, 'busy', true);
    assert.equal(partRows(rows).length, 1);
  });
});
