import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  createDocumentFromDesignDocModel,
  projectDesignDocModel,
  type DesignDocModel,
} from '../src/common/design-doc-model';

/** 一个指标（M01）由两张 ads 表物化：2.2 曾按「指标 × 表」展开成重复行。 */
function model(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: [
      { code: 'M01', name: '交易总额（GMV）', fields: { grain: '订单商品行', unit: 'BRL' } },
      { code: 'M02', name: '商品销售额', fields: { grain: '订单商品行', unit: 'BRL' } },
      { code: 'M03', name: '运费收入', fields: { grain: '订单商品行', unit: 'BRL' } },
    ],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [{ code: 'D01', name: '销售总览看板', fields: { grain: '下单日' } }],
    openQuestions: [],
    design: {
      layers: [{ code: 'ads', purpose: '应用层' }],
      tableMappings: [
        {
          code: 'TM01', deliveryCode: 'D01', layer: 'ads', table: 'ads_sales_overview_day', engine: 'hive',
          grain: '下单日', materializes: ['M01', 'M02'], expression: 'SELECT ... FROM dws_trade_day',
          sources: ['hive/olist_dws/dws_trade_day'],
        },
        {
          code: 'TM02', deliveryCode: 'D01', layer: 'ads', table: 'ads_category_month', engine: 'hive',
          grain: '下单月', materializes: ['M01'], expression: 'SELECT ... FROM dws_trade_day GROUP BY month',
          sources: ['hive/olist_dws/dws_trade_day'],
        },
      ],
    },
  };
}

function section(doc: string, no: string): string {
  const start = doc.indexOf(`### ${no} `);
  const next = doc.indexOf('\n### ', start + 1);
  return doc.slice(start, next >= 0 ? next : undefined);
}

function metricCodes(rows: string[]): string[] {
  return rows
    .filter(line => /^\| [A-Za-z]/.test(line))
    .map(line => line.split('|')[1].trim());
}

describe('设计文档 2.2 指标定义投影', () => {
  test('一个指标多表物化时只出一行，指标编码唯一', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const body = section(doc, '2.2');
    const rows = body.split('\n');
    const codes = metricCodes(rows);
    assert.deepEqual(codes, ['M01', 'M02', 'M03'], `2.2 指标编码应按指标唯一：${codes.join(',')}`);
    assert.equal(new Set(codes).size, codes.length);
  });

  test('多表物化的物理表并列，物化表达式按表各渲染一次', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const m01 = section(doc, '2.2')
      .split('\n')
      .find(line => line.startsWith('| M01 |'))!;
    assert.ok(m01.includes('ads.ads_sales_overview_day、ads.ads_category_month'), m01);
    assert.ok(m01.includes('【ads.ads_sales_overview_day】SELECT ... FROM dws_trade_day'), m01);
    assert.ok(m01.includes('【ads.ads_category_month】'), m01);
    // 粒度/引擎去重后并列，不重复
    assert.ok(m01.includes('hive |'), m01);
    assert.ok(m01.includes('下单日、下单月'), m01);
  });

  test('未物化指标保留占位行，不因去重被丢弃', () => {
    const doc = projectDesignDocModel(model(), createDocumentFromDesignDocModel(model(), 'DW'));
    const m03 = section(doc, '2.2')
      .split('\n')
      .find(line => line.startsWith('| M03 |'))!;
    assert.ok(m03.includes('未物化（待设计轮补充）'), m03);
  });
});

describe('设计文档 2.5 中间层物理表投影', () => {
  test('无交付对象的 ods/dim/dwd/dws 表单独成表，按层序排列', () => {
    const withIntermediate = model();
    withIntermediate.design!.tableMappings.push(
      {
        code: 'TM03', layer: 'dwd', table: 'dwd_order_item_fact', engine: 'hive',
        grain: '一单一行商品', materializes: [], sources: ['hive/olist_ods/olist_order_items'],
      },
      {
        code: 'TM04', layer: 'dim', table: 'dim_product', engine: 'hive',
        grain: '一商品一行', materializes: [], sources: ['hive/olist_ods/olist_products'],
      },
    );
    const doc = projectDesignDocModel(withIntermediate, createDocumentFromDesignDocModel(withIntermediate, 'DW'));
    const body = section(doc, '2.5');
    assert.ok(body.includes('#### 中间层物理表（非交付对象）'), body);
    assert.ok(body.includes('| dwd | dwd.dwd_order_item_fact | 一单一行商品 | hive/olist_ods/olist_order_items | — |'), body);
    // 交付对象表里不混入中间层表
    const deliveryPart = body.split('#### 中间层物理表')[0];
    assert.ok(!deliveryPart.includes('dwd_order_item_fact'), deliveryPart);
    // 层序：dwd 在 dim 之前
    assert.ok(body.indexOf('dwd.dwd_order_item_fact') < body.indexOf('dim.dim_product'), body);
  });
});
