/**
 * 模型 context 窗口解析（hooks/opencode/modelContextLimit）单测。
 *
 * 覆盖：硬编码表按模型族取值（OpenAI / Anthropic / DeepSeek V4 家族 / 老 DeepSeek /
 * 通义 / Gemini / 未知兜底）、大小写无关，以及 resolveContextLimit 与 API 值的合并策略。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DEEPSEEK_V4_CONTEXT_LIMIT,
  DEFAULT_CONTEXT_LIMIT,
  getHardcodedContextLimit,
  resolveContextLimit
} from '../src/browser/dataforge/hooks/opencode/modelContextLimit';

describe('getHardcodedContextLimit', () => {
  test('常量口径：未知兜底 128k，DeepSeek V4 家族 1M', () => {
    assert.equal(DEFAULT_CONTEXT_LIMIT, 128_000);
    assert.equal(DEEPSEEK_V4_CONTEXT_LIMIT, 1_000_000);
    assert.equal(getHardcodedContextLimit('unknown-model'), DEFAULT_CONTEXT_LIMIT);
  });

  test('OpenAI：gpt-4o / 4-turbo / 4.1 为 128k，gpt-4 为 8192，gpt-3.5 为 16385', () => {
    assert.equal(getHardcodedContextLimit('gpt-4o'), 128_000);
    assert.equal(getHardcodedContextLimit('gpt-4o-mini'), 128_000);
    assert.equal(getHardcodedContextLimit('gpt-4-turbo-preview'), 128_000);
    assert.equal(getHardcodedContextLimit('gpt-4.1-mini'), 128_000);
    assert.equal(getHardcodedContextLimit('gpt-4'), 8_192);
    assert.equal(getHardcodedContextLimit('gpt-3.5-turbo'), 16_385);
  });

  test('Anthropic claude 为 200k', () => {
    assert.equal(getHardcodedContextLimit('claude-3-5-sonnet'), 200_000);
    assert.equal(getHardcodedContextLimit('anthropic/claude-opus-4'), 200_000);
  });

  test('DeepSeek V4 家族（含 deepseek-flash）为 1M，且大小写无关', () => {
    assert.equal(getHardcodedContextLimit('deepseek-v4'), 1_000_000);
    assert.equal(getHardcodedContextLimit('deepseek-v4.1'), 1_000_000);
    assert.equal(getHardcodedContextLimit('deepseek-flash'), 1_000_000);
    assert.equal(getHardcodedContextLimit('DeepSeek-V4.1-Flash'), 1_000_000);
    assert.equal(getHardcodedContextLimit('deepseek/deepseek-flash'), 1_000_000);
  });

  test('老 DeepSeek（v3 / r1 / chat / reasoner）为 128k', () => {
    assert.equal(getHardcodedContextLimit('deepseek-v3'), 128_000);
    assert.equal(getHardcodedContextLimit('deepseek-r1'), 128_000);
    assert.equal(getHardcodedContextLimit('deepseek-chat'), 128_000);
    assert.equal(getHardcodedContextLimit('deepseek-reasoner'), 128_000);
  });

  test('通义 qwen 为 32k', () => {
    assert.equal(getHardcodedContextLimit('qwen-max'), 32_000);
    assert.equal(getHardcodedContextLimit('qwen2.5-coder'), 32_000);
  });

  test('Gemini：1.5-pro / 2 系为 1M，其余 gemini 为 32k', () => {
    assert.equal(getHardcodedContextLimit('gemini-1.5-pro'), 1_000_000);
    assert.equal(getHardcodedContextLimit('gemini-2.0-flash'), 1_000_000);
    assert.equal(getHardcodedContextLimit('gemini-pro'), 32_000);
  });

  test('空串 / undefined 走兜底值', () => {
    assert.equal(getHardcodedContextLimit(''), DEFAULT_CONTEXT_LIMIT);
    assert.equal(getHardcodedContextLimit(undefined as unknown as string), DEFAULT_CONTEXT_LIMIT);
  });
});

describe('resolveContextLimit', () => {
  test('API 缺失 / 非法值（null、undefined、NaN、0、负数）时用硬编码值', () => {
    assert.equal(resolveContextLimit(null, 'deepseek-flash'), 1_000_000);
    assert.equal(resolveContextLimit(undefined, 'gpt-4o'), 128_000);
    assert.equal(resolveContextLimit(NaN, 'gpt-4'), 8_192);
    assert.equal(resolveContextLimit(0, 'qwen-max'), 32_000);
    assert.equal(resolveContextLimit(-1, 'claude-3'), 200_000);
    assert.equal(resolveContextLimit(Infinity, 'unknown-model'), DEFAULT_CONTEXT_LIMIT);
  });

  test('API 值更大时采用 API 值', () => {
    assert.equal(resolveContextLimit(2_000_000, 'gpt-4o'), 2_000_000);
    assert.equal(resolveContextLimit(64_000, 'qwen-max'), 64_000);
  });

  test('API 值被低估时用硬编码值兜底（避免进度条误报超限）', () => {
    assert.equal(resolveContextLimit(128_000, 'deepseek-flash'), 1_000_000);
    assert.equal(resolveContextLimit(32_000, 'claude-3-5-sonnet'), 200_000);
  });

  test('API 与硬编码相等时返回该值', () => {
    assert.equal(resolveContextLimit(128_000, 'gpt-4o'), 128_000);
  });
});
