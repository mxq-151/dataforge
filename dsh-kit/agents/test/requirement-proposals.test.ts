import { describe, expect, it } from 'vitest';
import {
  buildRequirementSubmission,
  defaultRulesetCode,
  parseRequirementProposals
} from '../../../theia-ext/src/common/requirement-submission/requirement-proposals';

const DOC = `# 销售域 开发需求

## 1. 文档信息
### 数据质量
| 问题编号 | 问题 | 分类 | 是否阻断 | 影响 | 状态 |
| --- | --- | --- | --- | --- | --- |
| Q-1 | 订单状态枚举未确认 | data-quality | 是 | M-1、C-1 | open |
- Q-2 支付金额口径待确认；影响：M-3；状态：open

## 2. 业务背景与目标
背景

## 3. 数据现状与数据探索
现状

## 4. 业务域与主题划分
销售域

## 5. 指标定义
| 指标编码 | 指标名称 | 业务含义 | 计算口径 | 统计粒度 | 时间维度 | 过滤条件 | 数据来源 | 来源字段 | 单位 | 可加性 | 更新频率 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| M-GMV-001 | 销售额 | 已支付商品金额 | SUM(price) | 天 | order_date | status='paid' | dw.orders | order_id、price | 元 | additive | daily |
| M-CNT-002 | 订单量 | 订单数 | COUNT(order_id) | 天 | order_date | status='paid' | dw.orders | order_id | 单 | additive | daily |

## 6. 数据清洗规则
| 规则编码 | 阶段 | 动作 | 目标表 | 目标字段 | 规则表达式 | 异常处理 | 优先级 | 生效版本 | 范围 | 幂等性 | 物化方式 | rulesetCode |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C-TRIM-001 | normalize | trim | dw.orders | order_id | TRIM(order_id) | 标记 | P0 | v1 | field | idempotent | logical | RS_ORDERS |
| C-FILTER-002 | filter-invalid | filter | dw.orders | amount | amount >= 0 | 隔离 | P0 | v1 | field | idempotent | logical | RS_ORDERS |
| C-TRIM-003 | normalize | trim | dw.payments | payment_id | TRIM(payment_id) | 阻断 | P1 | v1 | field | idempotent | logical |  |
| C-DUP-004 | deduplicate | drop-duplicate | dw.payments | order_id | ROW_NUMBER()=1 | 保留最新 | P0 | v1 | row | idempotent | logical |  |

## 7. 数据质检规则
| 规则编码 | 规则类型 | 目标 | 严重级别 | 规则表达式 | 处理方式 | 触发方式 |
| --- | --- | --- | --- | --- | --- | --- |
| Q-NOTNULL-001 | NOT_NULL | dw.orders.order_id | P0 | order_id IS NOT NULL | 阻断 | on-load |
| Q-RANGE-002 | RANGE | dw.payments.amount | P1 | amount >= 0 | 告警 | periodic |

## 8. 数据模型与数仓分层设计
ODS DWD DWS

## 9. 交付计划与验收标准
验收
`;

describe('requirement record item parsing', () => {
  it('输出扁平 cleaningRules，并保留来源表 rulesetCode/version 与稳定编码', () => {
    const parsed = parseRequirementProposals(DOC);
    expect(parsed.errors).toEqual([]);
    expect(parsed.counts).toMatchObject({ metrics: 2, cleaningRules: 4, qualityRules: 2, openQuestions: 2 });
    expect(parsed.proposals).toEqual({
      indicators: expect.any(Array),
      cleaningRules: expect.any(Array),
      qualityRules: expect.any(Array),
      acceptanceItems: null,
      deliveryObjects: null
    });
    expect('metric' in parsed.proposals).toBe(false);
    expect('cleaning' in parsed.proposals).toBe(false);
    expect('governance' in parsed.proposals).toBe(false);

    const rules = parsed.proposals.cleaningRules;
    const orders = rules.filter(rule => rule.sourceTable === 'dw.orders');
    const payments = rules.filter(rule => rule.sourceTable === 'dw.payments');
    expect(orders).toHaveLength(2);
    expect(payments).toHaveLength(2);
    expect(new Set(rules.map(rule => rule.rulesetCode))).toEqual(new Set(['RS_ORDERS', defaultRulesetCode('dw.payments')]));
    expect(new Set(rules.map(rule => rule.cleaningVersion))).toEqual(new Set(['v1']));
    expect(orders[0].params).toMatchObject({ rulesetCode: 'RS_ORDERS', cleaningVersion: 'v1' });
    expect(payments[0].params).toMatchObject({
      rulesetCode: defaultRulesetCode('dw.payments'), cleaningVersion: 'v1'
    });
    expect(orders.map(rule => rule.ruleCode)).toEqual(['C-TRIM-001', 'C-FILTER-002']);
    expect(payments.map(rule => rule.ruleCode)).toEqual(['C-TRIM-003', 'C-DUP-004']);
    expect(new Set(orders.map(rule => (rule.target as { table: string }).table)).size).toBe(1);
    expect(defaultRulesetCode('dw.payments')).toBe(defaultRulesetCode('dw.payments'));
  });

  it('同一来源表写不同目标表时仍共用来源表 ruleset，target 保留各自目标', () => {
    const chapter = [
      '## 6. 数据清洗规则',
      '| 规则编码 | 阶段 | 动作 | 来源表 | 目标表 | 目标字段 | 规则表达式 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      '| C-001 | dwd | filter | ods.orders | dwd.orders | order_id | order_id IS NOT NULL |',
      '| C-002 | dwd | trim | ods.orders | dwd.payments | payment_id | TRIM(payment_id) |',
      '',
    ].join('\n')
    const parsed = parseRequirementProposals(chapter)
    expect(parsed.errors).toEqual([])
    expect(parsed.proposals.cleaningRules).toHaveLength(2)
    expect(parsed.proposals.cleaningRules.map(rule => rule.sourceTable)).toEqual(['ods.orders', 'ods.orders'])
    expect(parsed.proposals.cleaningRules.map(rule => (rule.target as { table: string }).table)).toEqual([
      'dwd.orders',
      'dwd.payments',
    ])
    expect(new Set(parsed.proposals.cleaningRules.map(rule => rule.rulesetCode)).size).toBe(1)
    expect(new Set(parsed.proposals.cleaningRules.map(rule => (rule.params as { rulesetCode: string }).rulesetCode)).size).toBe(1)

    // 旧版 DOC 只有“目标表”列，仍按该表兼容分组，不强制新增来源表列。
    expect(parseRequirementProposals(DOC).proposals.cleaningRules).toHaveLength(4)
  })

  it.each(['来源', '数据来源'])('%s 列作为来源表分组，目标表独立保留', (alias) => {
    const chapter = [
      '## 6. 数据清洗规则',
      `| 规则编码 | 阶段 | 动作 | ${alias} | 目标表 | 目标字段 |`,
      '| --- | --- | --- | --- | --- | --- |',
      '| C-001 | dwd | filter | ods.orders | dwd.orders | order_id |',
      '| C-002 | dwd | trim | ods.orders | dwd.payments | payment_id |',
      '',
    ].join('\n')
    const rules = parseRequirementProposals(chapter).proposals.cleaningRules
    expect(rules).toHaveLength(2)
    expect(rules[0].sourceTable).toBe('ods.orders')
    expect(rules.map(rule => (rule.target as { table: string }).table)).toEqual([
      'dwd.orders',
      'dwd.payments',
    ])
  })

  it('组级 rulesetCode 确定后统一应用到组内所有规则，包括首行', () => {
    const document = DOC.replace('| RS_ORDERS |', '|  |').replace(
      '| C-FILTER-002 | filter-invalid | filter | dw.orders | amount | amount >= 0 | 隔离 | P0 | v1 | field | idempotent | logical | RS_ORDERS |',
      '| C-FILTER-002 | filter-invalid | filter | dw.orders | amount | amount >= 0 | 隔离 | P0 | v1 | field | idempotent | logical | RS_LATE |',
    )
    const rules = parseRequirementProposals(document).proposals.cleaningRules
    const orders = rules.filter(rule => rule.sourceTable === 'dw.orders')
    expect(new Set(orders.map(rule => rule.rulesetCode))).toEqual(new Set(['RS_LATE']))
    expect(orders.every(rule => (rule.params as { rulesetCode: string }).rulesetCode === 'RS_LATE')).toBe(true)
  })

  it('indicators/qualityRules 使用记录条目字段；问题只保留计数，不进入旧 governance 信封', () => {
    const { proposals, counts } = parseRequirementProposals(DOC);
    expect(proposals.indicators[0]).toMatchObject({
      docRef: 'M-GMV-001',
      code: 'M-GMV-001',
      name: '销售额',
      caliber: 'SUM(price)',
      unit: '元',
      additivity: 'additive',
      refresh: 'daily',
      sourceOfTruth: 'req-doc@dsh'
    });
    expect(proposals.indicators[0].source).toMatchObject({ table: 'dw.orders', fields: ['order_id', 'price'] });
    expect(proposals.qualityRules[0]).toMatchObject({
      docRef: 'Q-NOTNULL-001',
      ruleType: 'NOT_NULL',
      severity: 'P0',
      expression: 'order_id IS NOT NULL',
      remediation: '阻断',
      trigger: 'on-load'
    });
    expect(proposals.acceptanceItems).toBeNull();
    expect(proposals.deliveryObjects).toBeNull();
    expect(counts.openQuestions).toBe(2);
  });

  it('旧版 M-1 编号保留为 docRef，资产/提议 ID 中的稳定 metric code 原样复用', () => {
    const legacy = `## 1. 文档信息\n无问题\n## 5. 指标定义\n| 编号 | 指标 | 资产/提议 ID | 口径 | 来源表 | 来源列 |\n| --- | --- | --- | --- | --- | --- |\n| M-1 | 订单量 | \`metric:dw/order_count\`（拟新增） | COUNT(order_id) | dw.orders | order_id |`;
    const parsed = parseRequirementProposals(legacy);
    expect(parsed.errors).toEqual([]);
    expect(parsed.proposals.indicators[0]).toMatchObject({
      docRef: 'M-1', code: 'order_count', proposedId: 'metric:dw/order_count', status: 'proposed'
    });
  });

  it('无法识别的清洗行、非法 params 与空文档拒绝构造；缺字段只警告不虚构', () => {
    const invalid = DOC.replace('| normalize | trim | dw.orders | order_id |', '|  |  | dw.orders | order_id |');
    expect(parseRequirementProposals(invalid).errors.join('；')).toContain('C-TRIM-001');
    const missingCode = DOC.replace('| C-TRIM-001 | normalize |', '|  | normalize |');
    expect(parseRequirementProposals(missingCode).errors.join('；')).toContain('缺少有效稳定编码');
    expect(parseRequirementProposals('').errors[0]).toContain('为空');

    const prepared = buildRequirementSubmission({ title: '需求', document: DOC });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.payload.reqContent).toBe(DOC);
    expect(prepared.payload.filePath).toBe('');
    expect(prepared.payload.indicators).toHaveLength(2);
  });

  it('双路径生成相同五段式 DTO，且不泄漏 title/document/source/proposals 旧字段', () => {
    const input = {
      title: '销售域开发需求',
      document: DOC,
      filePath: 'requirements/sales.md'
    };
    const agent = buildRequirementSubmission(input);
    const host = buildRequirementSubmission(input);
    expect(agent.ok && host.ok).toBe(true);
    if (!agent.ok || !host.ok) return;
    expect(agent.payload).toEqual(host.payload);
    expect(agent.payload).toMatchObject({
      filePath: 'requirements/sales.md',
      reqContent: DOC,
      indicators: expect.any(Array),
      cleaningRules: expect.any(Array),
      qualityRules: expect.any(Array),
      acceptanceItems: null,
      deliveryObjects: null
    });
    for (const key of ['proposals', 'title', 'document', 'source', 'projectName', 'docName', 'docVersion', 'docHash', 'specHash']) {
      expect(key in agent.payload, key).toBe(false);
    }
  });

  it('共享模块没有 Node 专用 import', async () => {
    const fs = await import('node:fs');
    const source = fs.readFileSync(
      new URL('../../../theia-ext/src/common/requirement-submission/requirement-proposals.ts', import.meta.url),
      'utf8'
    );
    expect(source).not.toMatch(/from\s+['"](?:node:)?(?:crypto|fs|path)['"]/);
    expect(source).not.toMatch(/from\s+['"][^'"]*dsh-kit[^'"]*['"]/);
  });
});
