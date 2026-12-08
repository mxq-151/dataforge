import { describe, expect, it } from 'vitest';
import {
  buildRequirementSubmission,
  defaultRulesetCode,
  inspectRequirementOutcome,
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

describe('requirement proposals', () => {
  it('多来源表分组、同表 rulesetCode 共用且稳定编码原样保留', () => {
    const parsed = parseRequirementProposals(DOC);
    expect(parsed.errors).toEqual([]);
    expect(parsed.counts).toMatchObject({ metrics: 2, cleaningRules: 4, qualityRules: 2, openQuestions: 2 });
    const groups = parsed.proposals.cleaning?.cleaningVersions ?? [];
    expect(groups).toHaveLength(2);
    const orders = groups.find(group => group.sourceTable === 'dw.orders')!;
    const payments = groups.find(group => group.sourceTable === 'dw.payments')!;
    expect(orders.rulesetCode).toBe('RS_ORDERS');
    expect(payments.rulesetCode).toBe(defaultRulesetCode('dw.payments'));
    expect(orders.cleaningVersion).toBe('v1');
    expect(payments.cleaningVersion).toBe('v1');
    expect((orders.rules[0].params as Record<string, unknown>).rulesetCode).toBe('RS_ORDERS');
    expect((payments.rules[0].params as Record<string, unknown>).cleaningVersion).toBe('v1');
    expect(orders.rules.map(rule => rule.ruleCode)).toEqual(['C-TRIM-001', 'C-FILTER-002']);
    expect(payments.rules.map(rule => rule.ruleCode)).toEqual(['C-TRIM-003', 'C-DUP-004']);
    expect(new Set(orders.rules.map(rule => (rule.target as { table: string }).table)).size).toBe(1);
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
    const groups = parsed.proposals.cleaning?.cleaningVersions ?? []
    expect(groups).toHaveLength(1)
    expect(groups[0].sourceTable).toBe('ods.orders')
    expect(groups[0].rules).toHaveLength(2)
    expect(groups[0].rules.map(rule => (rule.target as { table: string }).table)).toEqual([
      'dwd.orders',
      'dwd.payments',
    ])
    expect(new Set(groups[0].rules.map(rule => (rule.params as { rulesetCode: string }).rulesetCode)).size).toBe(1)

    // 旧版 DOC 只有“目标表”列，仍按该表兼容分组，不强制新增来源表列。
    const fallback = parseRequirementProposals(DOC).proposals.cleaning?.cleaningVersions ?? []
    expect(fallback).toHaveLength(2)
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
    const groups = parseRequirementProposals(chapter).proposals.cleaning?.cleaningVersions ?? []
    expect(groups).toHaveLength(1)
    expect(groups[0].sourceTable).toBe('ods.orders')
    expect(groups[0].rules.map(rule => (rule.target as { table: string }).table)).toEqual([
      'dwd.orders',
      'dwd.payments',
    ])
  })

  it('组级 rulesetCode 确定后统一应用到组内所有规则，包括首行', () => {
    const document = DOC.replace('| RS_ORDERS |', '|  |').replace('C-FILTER-002', 'C-FILTER-002').replace(
      '| C-FILTER-002 | filter-invalid | filter | dw.orders | amount | amount >= 0 | 隔离 | P0 | v1 | field | idempotent | logical | RS_ORDERS |',
      '| C-FILTER-002 | filter-invalid | filter | dw.orders | amount | amount >= 0 | 隔离 | P0 | v1 | field | idempotent | logical | RS_LATE |',
    )
    const groups = parseRequirementProposals(document).proposals.cleaning?.cleaningVersions ?? []
    const orders = groups.find(group => group.sourceTable === 'dw.orders')!
    expect(orders.rulesetCode).toBe('RS_LATE')
    expect(orders.rules.every(rule => (rule.params as { rulesetCode: string }).rulesetCode === 'RS_LATE')).toBe(true)
  })

  it('metric/governance 使用旧 req-push 字段并保留完整语义', () => {
    const { proposals } = parseRequirementProposals(DOC);
    const metrics = proposals.metric?.metrics ?? [];
    expect(metrics[0]).toMatchObject({
      docRef: 'M-GMV-001',
      code: 'M-GMV-001',
      name: '销售额',
      caliber: 'SUM(price)',
      unit: '元',
      additivity: 'additive',
      refresh: 'daily',
      sourceOfTruth: 'req-doc@dsh'
    });
    expect(metrics[0].source).toMatchObject({ table: 'dw.orders', fields: ['order_id', 'price'] });
    expect(proposals.governance?.qualityRules[0]).toMatchObject({
      docRef: 'Q-NOTNULL-001',
      ruleType: 'NOT_NULL',
      severity: 'P0',
      expression: 'order_id IS NOT NULL',
      remediation: '阻断',
      trigger: 'on-load'
    });
    expect(proposals.governance?.openQuestions).toHaveLength(2);
    expect(proposals.governance?.openQuestions.find(item => item.docRef === 'Q-1')).toMatchObject({
      category: 'data-quality',
      blocking: true,
      affects: ['M-1', 'C-1'],
      status: 'open'
    });
  });

  it('旧版 M-1 编号保留为 docRef，资产/提议 ID 中的稳定 metric code 原样复用', () => {
    const legacy = `## 1. 文档信息\n无问题\n## 5. 指标定义\n| 编号 | 指标 | 资产/提议 ID | 口径 | 来源表 | 来源列 |\n| --- | --- | --- | --- | --- | --- |\n| M-1 | 订单量 | \`metric:dw/order_count\`（拟新增） | COUNT(order_id) | dw.orders | order_id |`;
    const parsed = parseRequirementProposals(legacy);
    expect(parsed.errors).toEqual([]);
    expect(parsed.proposals.metric?.metrics[0]).toMatchObject({ docRef: 'M-1', code: 'order_count' });
  });

  it('无法识别的清洗行、非法 params 与空文档拒绝构造；缺元数据只警告不虚构', () => {
    const invalid = DOC.replace('| normalize | trim | dw.orders | order_id |', '|  |  | dw.orders | order_id |');
    expect(parseRequirementProposals(invalid).errors.join('；')).toContain('C-TRIM-001');
    const missingCode = DOC.replace('| C-TRIM-001 | normalize |', '|  | normalize |');
    expect(parseRequirementProposals(missingCode).errors.join('；')).toContain('缺少有效稳定编码');
    expect(parseRequirementProposals('').errors[0]).toContain('为空');

    const prepared = buildRequirementSubmission({ title: '需求', document: DOC });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.payload.source).toBe('req-doc@dsh');
    expect(prepared.payload.docName).toBeUndefined();
    expect(prepared.payload.projectName).toBeUndefined();
    expect(prepared.payload.docVersion).toBeUndefined();
    expect(prepared.warnings.join('；')).toContain('projectName、docName、docVersion');
  });

  it('双路径可复用同一请求体语义，approval-pending/rejected/warnings 不冒充 published', () => {
    const agent = buildRequirementSubmission({
      title: '销售域开发需求',
      document: DOC,
      docName: '销售域_开发需求',
      projectName: '销售项目',
      docVersion: 'v7',
      docHash: 'a'.repeat(64)
    });
    const host = buildRequirementSubmission({
      title: '销售域开发需求',
      document: DOC,
      docName: '销售域_开发需求',
      projectName: '销售项目',
      docVersion: 'v7',
      docHash: 'a'.repeat(64)
    });
    expect(agent.ok && host.ok).toBe(true);
    if (!agent.ok || !host.ok) return;
    expect(agent.payload.proposals).toEqual(host.payload.proposals);
    expect(agent.payload.document).toBe(DOC);
    expect(host.payload).toMatchObject({
      source: 'req-doc@dsh',
      projectName: '销售项目',
      docName: '销售域_开发需求',
      docVersion: 'v7',
      docHash: `sha256:${'a'.repeat(64)}`
    });
    expect(agent.payload.proposals).toBeDefined();
    const pending = inspectRequirementOutcome({
      id: 101,
      status: 'generating',
      artifactApprovals: [11],
      directOutcome: { rejected: ['governance'], warnings: ['阈值待确认'] }
    });
    expect(pending.approvalPending).toBe(true);
    expect(pending.published).toBe(false);
    expect(pending.rejected).toEqual(['governance']);
    expect(pending.warnings).toContain('阈值待确认');
    expect(pending.message).toContain('尚未发布');
    expect(inspectRequirementOutcome({ status: 'published' }).published).toBe(true);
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
