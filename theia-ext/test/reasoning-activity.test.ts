/**
 * 思考分段的运行状态判定：一轮任务未结束时，只有最后一段思考显示“正在思考”，
 * 被后续工具调用/正文/下一段思考推进过的分段应显示“思考”（已完成）。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { isReasoningStreaming } from '../src/browser/dataforge/components/ai/parts/reasoningActivity';
import type { Part } from '../src/browser/dataforge/types/agent-backend';

const MSG = 'msg-1';

function part(id: string, type: string, messageID = MSG): Part {
  return {
    id,
    type,
    messageID,
    sessionID: 'ses-1',
    text: '',
    tool: 'tool',
    state: { status: 'completed', input: {} }
  } as unknown as Part;
}

describe('isReasoningStreaming', () => {
  test('整条消息已完成时视为完成', () => {
    assert.equal(isReasoningStreaming('r1', MSG, [part('r1', 'reasoning')], true), false);
  });

  test('消息未完成且思考是最后一段时仍在运行', () => {
    assert.equal(isReasoningStreaming('r1', MSG, [part('r1', 'reasoning')], false), true);
  });

  test('思考之后出现工具调用即视为完成', () => {
    const parts = [part('r1', 'reasoning'), part('t1', 'tool')];
    assert.equal(isReasoningStreaming('r1', MSG, parts, false), false);
  });

  test('思考之后出现正文即视为完成', () => {
    const parts = [part('r1', 'reasoning'), { ...part('x1', 'text'), text: '回答正文' }];
    assert.equal(isReasoningStreaming('r1', MSG, parts, false), false);
  });

  test('正文空壳 part（首个 delta 未到）不算推进', () => {
    const parts = [part('r1', 'reasoning'), part('x1', 'text')];
    assert.equal(isReasoningStreaming('r1', MSG, parts, false), true);
  });

  test('后续的新一段思考让上一段结束，仅最后一段运行中', () => {
    const parts = [part('r1', 'reasoning'), part('t1', 'tool'), part('r2', 'reasoning')];
    assert.equal(isReasoningStreaming('r1', MSG, parts, false), false);
    assert.equal(isReasoningStreaming('r2', MSG, parts, false), true);
  });

  test('step-finish 元信息 part 不算下一步', () => {
    const parts = [part('r1', 'reasoning'), part('s1', 'step-finish')];
    assert.equal(isReasoningStreaming('r1', MSG, parts, false), true);
  });

  test('只看同一条消息内的 part', () => {
    const parts = [part('r1', 'reasoning'), part('x1', 'text', 'msg-2')];
    assert.equal(isReasoningStreaming('r1', MSG, parts, false), true);
  });

  test('拿不到同轮 parts 时退回消息级判断', () => {
    assert.equal(isReasoningStreaming('r1', MSG, undefined, false), true);
    assert.equal(isReasoningStreaming('r1', MSG, [], false), true);
  });

  test('在 parts 中找不到该思考 part 时按未完成处理', () => {
    assert.equal(isReasoningStreaming('missing', MSG, [part('t1', 'tool')], false), true);
  });
});
