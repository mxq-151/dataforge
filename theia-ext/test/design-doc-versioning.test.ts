import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  designDocChangeWarnings,
  type DesignDocModel,
} from '@dataforge/contracts';

function modell(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    indicators: [{
      code: 'olist_m01_gmv',
      name: 'GMV',
      fields: {
        definition: '平台成交金额与运费之和',
        unit: '元',
        metricGrain: '订单商品行',
        sourceTable: 'olist_dwd.dwd_olist_order_item_fact_d',
        targetTable: 'olist_dws.dws_olist_order_d',
        additivity: 'additive',
        direction: 'higher_better',
        rounding: '2',
        owner: '数据组',
        remark: 'GMV 备注',
      },
    }],
    cleaningRules: [{
      code: 'cln_city_normalize',
      name: '城市标准化',
      fields: {
        meaning: '城市名称去空白并统一大小写',
        exception: '异常入质检清单',
        owner: '数据组',
        remark: '城市标准化备注',
      },
    }],
    qualityRules: [{
      code: 'q01_order_pk',
      name: '订单主键唯一',
      fields: {
        meaning: '检查 order_id 唯一',
        severity: 'P0',
        handling: 'reject',
        trigger: 'periodic',
        acceptance: 'abnormal_cnt <= 0',
        owner: '数据组',
        remark: '订单主键唯一',
      },
    }],
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
    design: {
      layers: [{ code: 'dwd' }, { code: 'dws' }],
      tableMappings: [
        {
          code: 'TM_DWD_ORDER', layer: 'dwd', database: 'olist_dwd', table: 'dwd_olist_order_fact_d',
          materializes: ['olist_m01_gmv'],
        },
        {
          code: 'TM_DWS_ORDER', layer: 'dws', database: 'olist_dws', table: 'dws_olist_order_d',
          materializes: ['olist_m01_gmv'],
        },
      ],
      cleaningMappings: [{
        ruleCode: 'cln_city_normalize',
        sourceTable: 'olist_dwd.dwd_olist_order_fact_d',
        targetTable: 'dwd_olist_order_fact_d',
      }],
      qualityMappings: [{
        ruleCode: 'q01_order_pk',
        ruleType: 'PRIMARY_KEY_UNIQUE',
        targetTable: 'dwd_olist_order_fact_d',
        targetField: 'order_id',
      }],
      metricDrills: [{
        metricCode: 'olist_m01_gmv',
        sliceableBy: ['table:hive/olist_dim/dim_olist_customer/customer_state'],
      }],
    },
  };
}

describe('模型级变更告警：无变更不告警', () => {
  test('前后模型完全一致 → 无 warning', () => {
    assert.deepEqual(designDocChangeWarnings(modell(), modell()), []);
  });

  test('仅名称变化 → 不告警（展示名不改变口径）', () => {
    const current = modell();
    current.indicators[0]!.name = '交易总额（GMV）';
    current.cleaningRules[0]!.name = '城市标准化（新）';
    current.qualityRules[0]!.name = '订单主键唯一（新）';
    assert.deepEqual(designDocChangeWarnings(modell(), current), []);
  });

  test('仅存在于一侧的 code 不告警（新增/删除由 delta 处理）', () => {
    const current = modell();
    current.indicators = [{
      code: 'olist_m99_new',
      name: '新指标',
      fields: { definition: '新增指标定义', unit: '元' },
    }];
    current.cleaningRules = [];
    current.qualityRules = [...current.qualityRules, {
      code: 'q99_new', name: '新规则', fields: { meaning: '新规则含义' },
    }];
    assert.deepEqual(designDocChangeWarnings(modell(), current), []);
  });
});

describe('模型级变更告警：指标静默改口径', () => {
  const metricKeys = [
    'definition', 'unit', 'metricGrain', 'sourceTable', 'sourceSpec', 'targetTable',
    'additivity', 'direction', 'rounding', 'derivation', 'windowSpec', 'drillPaths',
  ] as const;

  test('2.2 各投影字段变化均输出 warning', () => {
    for (const key of metricKeys) {
      const current = modell();
      current.indicators[0]!.fields[key] = `变更后的${key}`;
      const issues = designDocChangeWarnings(modell(), current);
      assert.equal(issues.length, 1, key);
      assert.equal(issues[0]!.code, 'caliber-silent-change', key);
      assert.equal(issues[0]!.severity, 'warning', key);
      assert.equal(issues[0]!.collection, 'indicators', key);
      assert.equal(issues[0]!.itemRef, 'olist_m01_gmv', key);
      assert.equal(issues[0]!.field, key, key);
      assert.match(issues[0]!.message, /已变更但无版本声明/, key);
    }
  });

  test('design.metricDrills[code].sliceableBy 变化输出 warning', () => {
    const current = modell();
    current.design!.metricDrills = [{
      metricCode: 'olist_m01_gmv',
      sliceableBy: [
        'table:hive/olist_dim/dim_olist_customer/customer_state',
        'table:hive/olist_dim/dim_olist_customer/customer_city',
      ],
    }];
    const issues = designDocChangeWarnings(modell(), current);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.severity, 'warning');
    assert.equal(issues[0]!.collection, 'indicators');
    assert.equal(issues[0]!.field, 'metricDrills.sliceableBy');
  });

  test('同一条目多个字段变化合并为一条 warning，message 列出变更键', () => {
    const current = modell();
    current.indicators[0]!.fields.definition = '新定义';
    current.indicators[0]!.fields.unit = '万元';
    const issues = designDocChangeWarnings(modell(), current);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.field, undefined);
    assert.match(issues[0]!.message, /definition/);
    assert.match(issues[0]!.message, /unit/);
  });
});

describe('模型级变更告警：清洗/质检元数据静默变更', () => {
  test('2.3 字段变化输出 warning', () => {
    for (const key of ['meaning', 'exception', 'owner', 'remark'] as const) {
      const current = modell();
      current.cleaningRules[0]!.fields[key] = `变更后的${key}`;
      const issues = designDocChangeWarnings(modell(), current);
      assert.equal(issues.length, 1, key);
      assert.equal(issues[0]!.severity, 'warning', key);
      assert.equal(issues[0]!.collection, 'cleaningRules', key);
      assert.equal(issues[0]!.itemRef, 'cln_city_normalize', key);
      assert.equal(issues[0]!.field, key, key);
    }
  });

  test('2.8.1 清洗物理映射 sourceTable/targetTable 变化输出 warning', () => {
    for (const key of ['sourceTable', 'targetTable'] as const) {
      const current = modell();
      current.design!.cleaningMappings![0]![key] = 'changed_table';
      const issues = designDocChangeWarnings(modell(), current);
      assert.equal(issues.length, 1, key);
      assert.equal(issues[0]!.collection, 'cleaningRules', key);
      assert.equal(issues[0]!.field, `cleaningMapping.${key}`, key);
    }
  });

  test('2.4 字段变化输出 warning', () => {
    for (const key of ['meaning', 'severity', 'handling', 'trigger', 'acceptance', 'metricRef', 'owner', 'remark'] as const) {
      const current = modell();
      current.qualityRules[0]!.fields[key] = `变更后的${key}`;
      const issues = designDocChangeWarnings(modell(), current);
      assert.equal(issues.length, 1, key);
      assert.equal(issues[0]!.severity, 'warning', key);
      assert.equal(issues[0]!.collection, 'qualityRules', key);
      assert.equal(issues[0]!.itemRef, 'q01_order_pk', key);
      assert.equal(issues[0]!.field, key, key);
    }
  });

  test('2.8.2 质检物理映射 ruleType/targetTable/targetField 变化输出 warning', () => {
    for (const key of ['ruleType', 'targetTable', 'targetField'] as const) {
      const current = modell();
      current.design!.qualityMappings![0]![key] = 'changed_value';
      const issues = designDocChangeWarnings(modell(), current);
      assert.equal(issues.length, 1, key);
      assert.equal(issues[0]!.collection, 'qualityRules', key);
      assert.equal(issues[0]!.field, `qualityMapping.${key}`, key);
    }
  });
});
