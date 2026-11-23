/**
 * 「需求编写」两段式输入的单测：
 * - 首行业务名 + 其余需求描述；
 * - 显式「业务名称：」/「业务名：」前缀；
 * - 业务名去包裹符号；
 * - 发送前校验把载荷规范成命令模板可解析的格式。
 */
import assert from 'node:assert';
import { describe, test } from 'node:test';
import { AGENTKIT_TASKS, AGENTKIT_TASK_IDS, validateAgentKitTaskInput } from '../src/browser/dataforge/hooks/opencode/agentKitTasks';
import { parseRequirementInput, serializeRequirementInput } from '../src/browser/dataforge/hooks/opencode/requirementInput';

const REQ_DOC = AGENTKIT_TASKS[AGENTKIT_TASK_IDS.REQ_DOC];

describe('parseRequirementInput：首行业务名 + 其余需求描述', () => {
  test('单行业务名不产生需求描述', () => {
    assert.deepEqual(parseRequirementInput('订单域'), {
      businessName: '订单域',
      requestText: '',
      explicitPrefix: false
    });
  });

  test('多行载荷按首行拆分，需求描述保留标点与换行', () => {
    const parsed = parseRequirementInput('订单域\n我想看履约时效和退款率。\n重点关注超时订单。');
    assert.equal(parsed.businessName, '订单域');
    assert.equal(parsed.requestText, '我想看履约时效和退款率。\n重点关注超时订单。');
    assert.equal(parsed.explicitPrefix, false);
  });

  test('显式「业务名称：」前缀优先于首行约定', () => {
    const parsed = parseRequirementInput('业务名称：`订单域`\n需求描述：\n关注退款');
    assert.equal(parsed.businessName, '订单域');
    assert.equal(parsed.requestText, '关注退款');
    assert.equal(parsed.explicitPrefix, true);
  });

  test('「业务名：」前缀同样兼容', () => {
    const parsed = parseRequirementInput('业务名：「会员运营」\n按季度看复购');
    assert.equal(parsed.businessName, '会员运营');
    assert.equal(parsed.requestText, '按季度看复购');
  });

  test('空输入返回空业务名', () => {
    assert.deepEqual(parseRequirementInput('   '), {
      businessName: '',
      requestText: '',
      explicitPrefix: false
    });
  });
});

describe('serializeRequirementInput：规范载荷可被命令模板再次解析', () => {
  test('有需求描述时输出两段式', () => {
    const args = serializeRequirementInput({ businessName: '订单域', requestText: '关注超时订单' });
    assert.equal(args, '业务名称：订单域\n需求描述：\n关注超时订单');
    assert.deepEqual(parseRequirementInput(args), {
      businessName: '订单域',
      requestText: '关注超时订单',
      explicitPrefix: true
    });
  });

  test('无需求描述时退化为单行业务名', () => {
    assert.equal(serializeRequirementInput({ businessName: '订单域', requestText: '  ' }), '业务名称：订单域');
  });
});

describe('validateAgentKitTaskInput：需求编写接受多行载荷', () => {
  test('多行输入被规范成「业务名称 + 需求描述」', async () => {
    const result = await validateAgentKitTaskInput(REQ_DOC, '订单域\n关注超时订单与退款率', undefined);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.args, '业务名称：订单域\n需求描述：\n关注超时订单与退款率');
    }
  });

  test('带产物后缀时只从业务名部分剥离', async () => {
    const result = await validateAgentKitTaskInput(REQ_DOC, '订单域_开发需求.md\n关注退款', undefined);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.ok(result.args.startsWith('业务名称：订单域\n'));
    }
  });

  test('业务名为空但仍有需求描述时允许进入 S0，由工具生成占位名', async () => {
    const result = await validateAgentKitTaskInput(REQ_DOC, '业务名称：\n关注退款', undefined);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.args, '业务名称：\n需求描述：\n关注退款');
    }
  });

  test('整句写作指令没有业务名时按需求描述下发', async () => {
    const result = await validateAgentKitTaskInput(
      REQ_DOC,
      '根据 test_db 中的 25 张表编写数据开发需求文档',
      undefined
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.ok(result.args.startsWith('业务名称：\n需求描述：\n根据 test_db'));
    }
  });
});
