/**
 * 命令模板折叠（injectedCommand）的单测。
 *
 * 覆盖：
 * - write-req / dw-build / dw-verify / ana-analyze：按标签还原 $ARGUMENTS，模板正文不进入气泡；
 * - 老模板（47 行、$ARGUMENTS 被单反引号包裹）与新模板（$ARGUMENTS 独立成段）都能解析；
 * - 结构化诊断上下文 → 抽出 任务名 / 实例 ID / applicationId / 日志行数；
 * - 纯自然语言追问 → 只还原那句话，diagnosis 为 undefined；
 * - 普通用户文本（含 `# 任务` 但无模板指纹 / 无 `现象描述：`）不被误折叠。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { describeDiagnosis, parseDiagnosisArgument, parseInjectedCommandText } from '../src/browser/dataforge/components/ai/injectedCommand';

const DIAGNOSIS_PROMPT = [
  '错误分析请求：请对下面这个调度任务实例做错误分析。',
  '',
  '任务实例上下文：',
  '- 项目：订单域（projectCode=183115978154240）',
  '- 工作流实例：ods_orders_daily（processInstanceId=9527）',
  '- 工作流定义：ods_orders_daily',
  '- 任务实例 ID：147',
  '- 任务名：data_check',
  '- 任务类型：SHELL',
  '- 开始时间：2026-11-20 13:53:11',
  '- 结束时间：2026-11-20 13:53:25',
  '- 耗时：14s',
  '- 重试次数：0',
  '- Worker 组：default',
  '- applicationId：application_1795136812419_0016（来源：日志正文）',
  '- 日志范围：界面当前展示的完整日志，共 163 行',
  '',
  '分析方向：聚焦错误问题：异常与失败原因、错误日志关键行、重试与失败传播。',
  '请按任务智能诊断流程定位根因；证据不足时明确列出缺口，不要臆测。'
].join('\n');

/** 老模板：状态机全文 + 单反引号包裹 $ARGUMENTS */
function oldTemplate(args: string): string {
  return [
    '# 任务',
    '',
    '用户描述了某个数据任务的异常，需要定位原因。',
    '',
    `现象描述：\`${args}\``,
    '',
    '# 执行',
    '',
    '按 `diag-orchestrator` 的完整状态机执行，不要跳步：',
    '',
    '1. **S0**：`diag-resolve-target`。',
    '2. **S1**：`diag-capabilities`。',
    '',
    '# 判断诊断类型的规则',
    '',
    '| 用户说法 | mode |',
    '',
    '# 硬性要求',
    '',
    '- 不要把所有引擎的排查逻辑混在一起。'
  ].join('\n');
}

/** 新模板：只保留三段，$ARGUMENTS 独立成段 */
function newTemplate(args: string): string {
  return [
    '# 任务',
    '',
    '用户描述了某个数据任务的异常，需要定位原因。',
    '',
    '现象描述：',
    '',
    args,
    '',
    '# 执行',
    '',
    '按 `diag-orchestrator` 的完整状态机执行（阶段与硬性要求以该 agent 定义为准），不要跳步。'
  ].join('\n');
}

/** 现行 write-req 模板（3.1.0+）：业务名与需求描述用围栏代码块承载多行载荷，执行段为「写审循环」。 */
function fencedWriteReqTemplate(args: string): string {
  return [
    '# 任务',
    '',
    '基于 dataforge 本体模型清单（`/publish/current` 钉定 modelVersion），结合用户需求编写一份 9 章开发需求文档。',
    '',
    '## 用户输入',
    '',
    '业务名称与需求描述：',
    '',
    '```text',
    args,
    '```',
    '',
    '解析规则：',
    '',
    '- 形如 `--biz <businessName>` 的参数按同名传入 `req-model`。',
    '',
    '## 执行',
    '',
    '按 `doc-orchestrator` 的写审循环执行，不要跳步：',
    '',
    '1. `req-model` 建 run（装载清单、钉 modelVersion）。'
  ].join('\n');
}

describe('parseInjectedCommandText：模板识别与参数还原', () => {
  test('write-req 现行模板：提取用户输入并清理空标签占位行（2026-11-27 修复指纹失配）', () => {
    const match = parseInjectedCommandText(
      fencedWriteReqTemplate('业务名称：\n需求描述：\n帮我编写客户行为分析和客户画像需求文档')
    );
    assert.ok(match, '现行模板应命中指纹（3.1.0 改版后曾因指纹未同步失配、整段原文渲染）');
    assert.equal(match.command, 'write-req');
    assert.equal(match.argument, '帮我编写客户行为分析和客户画像需求文档');
    assert.equal(match.diagnosis, undefined);
    assert.ok(match.raw.startsWith('# 任务'));
  });

  test('write-req 用户填了业务名：有值标签行保留、空标签行清理', () => {
    const match = parseInjectedCommandText(
      fencedWriteReqTemplate('业务名称：门店零售\n需求描述：\n我想看履约时效和退款率。\n关注 `超时` 订单。')
    );
    assert.ok(match);
    assert.equal(match.argument, '业务名称：门店零售\n我想看履约时效和退款率。\n关注 `超时` 订单。');
  });

  test('write-req：围栏里的反引号不会被单反引号截断', () => {
    const match = parseInjectedCommandText(fencedWriteReqTemplate('业务名称：订单域\n需求描述：\n字段 `timeout` 的含义'));
    assert.ok(match);
    assert.equal(match.argument, '业务名称：订单域\n字段 `timeout` 的含义');
  });

  test('write-req 旧形态（业务名单反引号 + S0→S1→S2→S3 指纹）：随 3.1.0 改版不再命中', () => {
    const legacy = [
      '# 任务',
      '',
      '为用户提交的业务编写一份开发需求文档。',
      '',
      '业务名称：`根据 test_db 中的 25 张表编写数据开发需求文档`',
      '',
      '# 执行流程',
      '',
      '按 `doc-orchestrator` 的 S0→S1→S2→S3 执行，不要跳步：'
    ].join('\n');
    assert.equal(parseInjectedCommandText(legacy), null);
  });

  test('dw-build / dw-verify / ana-analyze：按各自标签还原参数', () => {
    const cases = [
      {
        command: 'dw-build',
        label: '用户输入：',
        signature: '严格按 `dw-orchestrator` 状态机，不跳 Gate',
        arg: '--req docs/订单域_开发需求.md'
      },
      {
        command: 'dw-verify',
        label: '用户输入：',
        signature: '只做校验，不生成任何产物',
        arg: '--run-id 20260101_001'
      },
      {
        command: 'ana-analyze',
        label: '问题描述：',
        signature: '按 `ana-orchestrator` 的状态机执行，不要跳步',
        arg: '订单表最近 7 天分区是否完整'
      },
      {
        command: 'qa-ask',
        label: '用户提出了一个数据/指标问题：',
        signature: '按问数链路依次调用工具，不要跳步、不要手写 SQL',
        arg: 'bs-9 最近 30 天各区域销售额'
      }
    ] as const;

    for (const item of cases) {
      const text = ['# 任务', '', `${item.label}\`${item.arg}\``, '', '# 执行', '', item.signature].join('\n');
      const match = parseInjectedCommandText(text);
      assert.ok(match, `${item.command} 应被识别`);
      assert.equal(match.command, item.command);
      assert.equal(match.argument, item.arg);
    }
  });

  test('老模板：还原结构化诊断上下文并抽出关键字段', () => {
    const match = parseInjectedCommandText(oldTemplate(DIAGNOSIS_PROMPT));
    assert.ok(match);
    assert.equal(match.command, 'diag-task');
    assert.equal(match.argument, DIAGNOSIS_PROMPT);
    assert.deepEqual(match.diagnosis, {
      modeLabel: '错误分析',
      taskName: 'data_check',
      taskInstanceId: '147',
      applicationId: 'application_1795136812419_0016',
      logLineCount: '163'
    });
    // 原文完整保留，供「查看完整提示词」展开
    assert.ok(match.raw.startsWith('# 任务'));
    assert.ok(match.raw.includes('S0'));
  });

  test('新模板：$ARGUMENTS 无包裹时解析结果一致', () => {
    const match = parseInjectedCommandText(newTemplate(DIAGNOSIS_PROMPT));
    assert.ok(match);
    assert.equal(match.argument, DIAGNOSIS_PROMPT);
    assert.equal(match.diagnosis?.taskName, 'data_check');
    assert.equal(match.diagnosis?.logLineCount, '163');
  });

  test('纯自然语言追问：只还原那句话，不产生诊断摘要', () => {
    const question = '你是怎么定位到produce_orders的';
    const match = parseInjectedCommandText(oldTemplate(question));
    assert.ok(match);
    assert.equal(match.argument, question);
    assert.equal(match.diagnosis, undefined);
  });

  test('普通用户文本不被误折叠：含「# 任务」但无模板指纹', () => {
    const text = '# 任务\n\n帮我看下这个 DAG 为什么没跑。\n\n现象描述：手工粘贴一段';
    assert.equal(parseInjectedCommandText(text), null);
  });

  test('普通用户文本不被误折叠：形似 write-req 但缺模板指纹', () => {
    const text = '# 任务\n\n业务名称：`订单域`\n\n请帮我写一份需求文档。';
    assert.equal(parseInjectedCommandText(text), null);
  });

  test('缺少「现象描述：」段落时不做处理', () => {
    const text = '# 任务\n\n随便写点。\n\n按 `diag-orchestrator` 的完整状态机执行。';
    assert.equal(parseInjectedCommandText(text), null);
  });

  test('空值与空白输入返回 null', () => {
    assert.equal(parseInjectedCommandText(null), null);
    assert.equal(parseInjectedCommandText('   '), null);
  });
});

describe('parseDiagnosisArgument：非诊断结构', () => {
  test('applicationId 未取到时不产出该字段', () => {
    const summary = parseDiagnosisArgument(
      ['性能分析请求：请对下面这个调度任务实例做性能分析。', '- 任务名：sync_orders', '- applicationId：未提供（将使用 DS 任务实例日志作为调度侧证据）'].join('\n')
    );
    assert.ok(summary);
    assert.equal(summary.modeLabel, '性能分析');
    assert.equal(summary.applicationId, undefined);
    assert.equal(summary.taskInstanceId, undefined);
    assert.equal(summary.logLineCount, undefined);
  });

  test('普通句子不解析成诊断摘要', () => {
    assert.equal(parseDiagnosisArgument('你是怎么定位到produce_orders的'), undefined);
  });
});

describe('describeDiagnosis：摘要两行', () => {
  test('标题拼接方向 / 任务名 / 实例 ID，副标题拼 applicationId 与日志行数', () => {
    const lines = describeDiagnosis({
      modeLabel: '错误分析',
      taskName: 'data_check',
      taskInstanceId: '147',
      applicationId: 'application_1795136812419_0016',
      logLineCount: '163'
    });
    assert.equal(lines.title, '错误分析 · data_check · #147');
    assert.equal(lines.detail, 'application_1795136812419_0016 · 163 行日志');
  });

  test('字段缺失时只保留可用部分，全缺失时无副标题', () => {
    const lines = describeDiagnosis({ modeLabel: '性能分析' });
    assert.equal(lines.title, '性能分析');
    assert.equal(lines.detail, undefined);
  });
});
