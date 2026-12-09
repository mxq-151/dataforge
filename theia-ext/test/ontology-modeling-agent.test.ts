/**
 * 本体建模 2.4.3 结果提取：旧版 format=json_schema 已移除，
 * 现在从最终 assistant 文本或工具输出中读取 ModelSpec JSON。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractModelResult, runOntologyModeling } from '../src/browser/dataforge/services/ontologyModelingAgent.js';

const model = { specVersion: 'model-spec/v1', entities: [], relations: [] };

test('extractModelResult：直接 JSON 与代码围栏', () => {
  assert.deepEqual(extractModelResult([{ role: 'assistant', parts: [{ type: 'text', text: JSON.stringify(model) }] }]), model);
  assert.deepEqual(
    extractModelResult([{ role: 'assistant', parts: [{ type: 'text', text: `结果：\n\`\`\`json\n${JSON.stringify(model)}\n\`\`\`` }] }]),
    model
  );
});

test('extractModelResult：兼容 structured、ok/model 信封与工具输出', () => {
  assert.deepEqual(
    extractModelResult([{ role: 'assistant', parts: [{ type: 'text', text: JSON.stringify({ structured: model }) }] }]),
    model
  );
  assert.deepEqual(
    extractModelResult([{ role: 'assistant', parts: [{ type: 'tool', output: JSON.stringify({ ok: true, model }) }] }]),
    model
  );
  assert.deepEqual(
    extractModelResult([{ role: 'assistant', parts: [{ type: 'tool', output: JSON.stringify(model) }] }]),
    model
  );
  assert.equal(
    extractModelResult([{ role: 'assistant', parts: [{ type: 'tool', output: JSON.stringify({ ok: false, model }) }] }]),
    null
  );
});

test('extractModelResult：忽略用户消息、中间非模型对象与无效 JSON', () => {
  assert.equal(extractModelResult([{ role: 'user', parts: [{ type: 'text', text: JSON.stringify(model) }] }]), null);
  assert.equal(
    extractModelResult([{ role: 'assistant', parts: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }]),
    null
  );
  assert.equal(extractModelResult([{ role: 'assistant', parts: [{ type: 'text', text: 'not json' }] }]), null);
});

test('runOntologyModeling：专用自动建模不可用时在创建会话前明确拒绝', async () => {
  await assert.rejects(
    runOntologyModeling({
      modelKey: 'model-test',
      ddlDigest: 'digest-test',
      stage: 'entities'
    }),
    /专用自动建模尚未接入，可使用从表生成初稿或手工编辑。/
  );
});
