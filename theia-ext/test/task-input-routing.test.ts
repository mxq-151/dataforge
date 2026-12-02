/**
 * 任务输入路由单测：什么该发命令模板，什么该按普通对话发。
 *
 * 回归的是这个事故：用户在「需求编写」里问「你是谁」，整句被塞进
 * `业务名称：$ARGUMENTS`，模型只好把它当业务名称，在 S0 停下来说「业务名称疑似无效」。
 */
import assert from 'node:assert';
import { describe, test } from 'node:test';
import { AGENTKIT_TASKS, AGENTKIT_TASK_IDS, validateAgentKitTaskInput } from '../src/browser/dataforge/hooks/opencode/agentKitTasks';
import { isMetaChat, routeTaskInput } from '../src/browser/dataforge/hooks/opencode/taskInputRouting';

const REQ_DOC = AGENTKIT_TASKS[AGENTKIT_TASK_IDS.REQ_DOC];
const DW_DEV = AGENTKIT_TASKS[AGENTKIT_TASK_IDS.DW_DEV];
const DIAG = AGENTKIT_TASKS[AGENTKIT_TASK_IDS.DIAG];
const ANALYSIS = AGENTKIT_TASKS[AGENTKIT_TASK_IDS.ANALYSIS];
const QA = AGENTKIT_TASKS[AGENTKIT_TASK_IDS.QA];

describe('routeTaskInput：业务名任务（需求编写 / 数仓开发）', () => {
  test('提问与寒暄改走对话', () => {
    for (const text of [
      '你是谁',
      '你是谁？',
      '你能做什么',
      '介绍一下你自己',
      '你好',
      '谢谢',
      '怎么用',
      '如何提升复购率'
    ]) {
      const route = routeTaskInput(REQ_DOC, text);
      assert.equal(route.command, false, `应改走对话：${text}`);
      assert.ok(route.reason, `应给出原因：${text}`);
    }
  });

  test('明确写作意图即使缺业务名也直接进入 S0', () => {
    for (const text of [
      '帮我写个需求文档',
      '根据 test_db 中的 25 张表编写数据开发需求文档',
      '生成一份会员运营需求'
    ]) {
      assert.equal(routeTaskInput(REQ_DOC, text).command, true, `应发命令：${text}`);
    }
  });

  test('明确的业务专名照旧发命令模板', () => {
    for (const text of ['订单域', '`订单域`', '「会员运营」', '供应链-采购']) {
      assert.equal(routeTaskInput(REQ_DOC, text).command, true, `应发命令：${text}`);
    }
    // 「会员」没有业务后缀，按新规则默认先 probe，不猜。
    assert.equal(routeTaskInput(REQ_DOC, '会员').command, false);
  });

  test('裸库名与探索句改走对话，真实业务名仍发命令', () => {
    for (const text of [
      'test_db',
      'test_db 里有哪些表',
      '看下 test_db 里有哪些表',
      '先看一眼 test_db 里这 25 张表的业务主题',
      '查一下订单相关表结构'
    ]) {
      const route = routeTaskInput(REQ_DOC, text);
      assert.equal(route.command, false, `应改走对话：${text}`);
      assert.ok(route.reason, `应给出原因：${text}`);
    }
    for (const text of ['跨境订单履约时效分析', '订单域', '会员运营', '供应链-采购']) {
      assert.equal(routeTaskInput(REQ_DOC, text).command, true, `应发命令：${text}`);
    }
  });

  test('首行业务名 + 多行需求描述不再被判为闲聊', () => {
    const inputs = [
      '订单域\n我想看履约时效和退款率，重点关注超时订单。',
      '`订单域`\n需求：提升复购率？顺便看下退款。',
      '业务名称：订单域\n需求描述：\n关注超时订单与退款率',
      '业务名：会员\n按季度看复购变化'
    ];
    for (const text of inputs) {
      assert.equal(routeTaskInput(REQ_DOC, text).command, true, `应发命令：${text}`);
    }
  });

  test('没有合法业务名时仍改走对话', () => {
    for (const text of [
      '我想看履约时效和退款率',
      '订单域：我想看履约时效',
      '你好\n订单域',
      '你是谁？\n订单域'
    ]) {
      assert.equal(routeTaskInput(REQ_DOC, text).command, false, `应改走对话：${text}`);
    }
  });

  test('结构化参数与需求文档路径不下沉为对话', () => {
    assert.equal(routeTaskInput(DW_DEV, '--req docs/订单域_开发需求.md').command, true);
    assert.equal(routeTaskInput(DW_DEV, 'docs/订单域_开发需求.md').command, true);
    assert.equal(routeTaskInput(DW_DEV, '订单域', { requirementDomains: ['订单域'] }).command, true);
  });

  test('空输入维持原有行为（交给命令模板自己提示）', () => {
    assert.equal(routeTaskInput(REQ_DOC, '   ').command, true);
  });
});

describe('routeTaskInput：数仓开发按真实域目录判定', () => {
  const DOMAINS = ['销售渠道', '订单域'];

  test('显式路径、结构化参数与显式前缀直接发命令', () => {
    for (const text of [
      'requirement-docs/销售渠道',
      './requirement-docs/销售渠道',
      '按 requirement-docs/销售渠道 开发',
      '--req requirement-docs/销售渠道',
      '业务名称：销售渠道'
    ]) {
      assert.equal(
        routeTaskInput(DW_DEV, text, { requirementDomains: DOMAINS }).command,
        true,
        `应发命令：${text}`
      );
    }
  });

  test('裸域名只有真实存在于 requirement-docs 下才认', () => {
    assert.equal(routeTaskInput(DW_DEV, '销售渠道', { requirementDomains: DOMAINS }).command, true);
    assert.equal(routeTaskInput(DW_DEV, '销售渠道', { requirementDomains: [] }).command, false);
    assert.equal(routeTaskInput(DW_DEV, '不存在的域', { requirementDomains: DOMAINS }).command, false);
  });

  test('明确的开发意图进流程，问句仍走对话', () => {
    assert.equal(routeTaskInput(DW_DEV, '帮我建个数仓').command, true);
    assert.equal(routeTaskInput(DW_DEV, '数仓开发流程是什么？').command, false);
    assert.equal(routeTaskInput(DW_DEV, '帮我看看订单表').command, false);
  });

  test('改走对话时不再复用需求编写的 probe 文案', () => {
    const route = routeTaskInput(DW_DEV, '随便聊聊');
    assert.equal(route.command, false);
    assert.ok(route.reason && !route.reason.includes('probe'), route.reason);
  });
});

describe('routeTaskInput：自然语言任务（诊断 / 分析 / 问数）', () => {
  test('问数任务定义接入 qa 套件且为 freeform', () => {
    assert.equal(QA.label, '问数');
    assert.equal(QA.command, 'qa-ask');
    assert.equal(QA.agent, 'qa-orchestrator');
    assert.equal(QA.inputKind, 'freeform');
  });

  test('现象与分析问题即使带问号也照旧发命令', () => {
    for (const text of [
      '订单同步任务今天比平时慢 3 倍',
      '你好，订单任务报错了',
      '你能帮我看看订单表吗',
      '订单表最近 7 天分区是否完整',
      '为什么昨天产出延迟了'
    ]) {
      assert.equal(routeTaskInput(DIAG, text).command, true, `诊断应发命令：${text}`);
      assert.equal(routeTaskInput(ANALYSIS, text).command, true, `分析应发命令：${text}`);
    }
  });

  test('问数问题即使带问号也发命令（freeform）', () => {
    for (const text of [
      'bs-9 最近 30 天各区域销售额',
      '华东的订单数是多少？',
      '为什么昨天 GMV 环比下降了',
      '你好，帮我看下会员复购率'
    ]) {
      assert.equal(routeTaskInput(QA, text).command, true, `问数应发命令：${text}`);
    }
  });

  test('问数发送前校验：空输入拒绝，非空原样下发', async () => {
    const empty = await validateAgentKitTaskInput(QA, '   ', undefined);
    assert.equal(empty.ok, false);
    const ok = await validateAgentKitTaskInput(QA, ' bs-9 最近 30 天各区域销售额 ', undefined);
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.args, 'bs-9 最近 30 天各区域销售额');
  });

  test('纯寒暄与元问题改走对话', () => {
    for (const text of ['你是谁', '你好', '在吗？', '你能做什么', '这个怎么用']) {
      assert.equal(routeTaskInput(DIAG, text).command, false, `诊断应改对话：${text}`);
      assert.equal(routeTaskInput(ANALYSIS, text).command, false, `分析应改对话：${text}`);
      assert.equal(routeTaskInput(QA, text).command, false, `问数应改对话：${text}`);
    }
  });
});

describe('isMetaChat：必须整句匹配', () => {
  test('整句是寒暄/元问题', () => {
    for (const text of ['你是谁', '你是谁？', '你好', '你好！', '你能做什么', '在吗', '谢谢', '你好呀']) {
      assert.equal(isMetaChat(text), true, text);
    }
  });

  test('带真实内容的句子不算寒暄', () => {
    for (const text of ['你好，订单任务报错了', '你可能要看一下上游', '我是订单域的负责人', '谢谢，顺便问下分区']) {
      assert.equal(isMetaChat(text), false, text);
    }
  });
});
