import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DESIGN_DOC_SCHEMA_VERSION,
  designDocGrainIssues,
  designDocGrainSupportIssues,
  formatGrain,
  grainTextIssues,
  parseGrain,
  type DesignDocModel,
} from '../src/common/design-doc-model';

const codes = (issues: Array<{ code: string; field?: string }>) => issues.map(issue => issue.field ?? issue.code);

function model(input: {
  indicatorGrain?: string;
  deliveryGrain?: string;
  tableGrain?: string;
} = {}): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: [{
      code: 'olist_m01_gmv',
      proposedId: 'metric:olist_m01_gmv',
      fields: { caliber: 'SUM(x)', grain: input.indicatorGrain ?? '订单商品行', caliberVersion: 'v1', dependsOnCleaning: '-' },
    }],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [{
      code: 'dlv_sales_overview',
      proposedId: 'delivery:olist/dlv_sales_overview',
      fields: { grain: input.deliveryGrain ?? '下单日 × 客户州' },
    }],
    openQuestions: [],
    design: {
      layers: [{ code: 'ads' }],
      tableMappings: [{
        code: 'TM01', deliveryCode: 'dlv_sales_overview', layer: 'ads', table: 'ads_olist_sales_overview_d',
        grain: input.tableGrain ?? '下单日 × 客户州 × 品类', materializes: ['olist_m01_gmv'],
        expression: 'INSERT ...',
      }],
    },
  };
}

describe('粒度书写契约：解析与渲染', () => {
  test('parseGrain 按 × 拆分并 trim；formatGrain 统一渲染', () => {
    assert.deepEqual(parseGrain('下单日×客户州'), ['下单日', '客户州']);
    assert.deepEqual(parseGrain(' 下单日 ×  客户州 '), ['下单日', '客户州']);
    assert.equal(formatGrain(['下单日', '客户州']), '下单日 × 客户州');
    assert.equal(formatGrain([' 订单商品行 ', '']), '订单商品行');
  });
});

describe('粒度书写契约：单值校验', () => {
  test('合规写法无问题（单原子/多原子/字母数字）', () => {
    assert.deepEqual(grainTextIssues('订单商品行'), []);
    assert.deepEqual(grainTextIssues('下单日 × 客户州 × 品类'), []);
    assert.deepEqual(grainTextIssues('order_date × customer_state'), []);
  });

  test('非 × 分隔符报错', () => {
    for (const value of ['下单日,客户州', '下单日、客户州', '下单日/客户州', '下单日|客户州', '下单日;客户州']) {
      assert.ok(grainTextIssues(value).some(issue => issue.code === 'grain-separator'), value);
    }
  });

  test('注解写进 grain 报错（括号/冒号/长度超限）', () => {
    assert.ok(grainTextIssues('订单（评价）').some(issue => issue.code === 'grain-atom-invalid'));
    assert.ok(grainTextIssues('一单一行（order_id 唯一）').some(issue => issue.code === 'grain-atom-invalid'));
    assert.ok(grainTextIssues('客户:customer_id').some(issue => issue.code === 'grain-atom-invalid'));
    assert.ok(grainTextIssues('这是一个非常非常非常非常长的维度原子名称超过二十四个字的限制').some(issue => issue.code === 'grain-atom-invalid'));
  });

  test('空维度与重复维度报错', () => {
    assert.ok(grainTextIssues('下单日 × ').some(issue => issue.code === 'grain-atom-empty'));
    assert.ok(grainTextIssues('下单日 × 下单日').some(issue => issue.code === 'grain-atom-duplicate'));
  });

  test('空粒度报错', () => {
    assert.deepEqual(grainTextIssues('').map(issue => issue.code), ['grain-missing']);
  });
});

describe('粒度书写契约：全模型校验', () => {
  test('指标/交付对象/表映射三处都合规时无 issue', () => {
    assert.deepEqual(designDocGrainIssues(model()), []);
  });

  test('三处分别不合规时都定位到具体条目', () => {
    const issues = designDocGrainIssues(model({
      indicatorGrain: '订单（评价）',
      deliveryGrain: '下单日,客户州',
      tableGrain: '下单日 × 下单日',
    }));
    const refs = issues.map(issue => issue.itemRef);
    assert.ok(refs.includes('olist_m01_gmv'));
    assert.ok(refs.includes('dlv_sales_overview'));
    assert.ok(refs.includes('TM01'));
    assert.ok(issues.every(issue => issue.code === 'E_GRAIN_INVALID'));
  });
});

function supportModel(input: {
  indicatorGrain?: string
  deliveryGrain?: string
  factGrain?: string
  adsGrain?: string
  vocabulary?: DesignDocModel['design'] extends infer D ? (D extends { grainVocabulary?: infer V } ? V : never) : never
} = {}): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    documentHash: 'a'.repeat(64),
    indicators: [{
      code: 'm',
      proposedId: 'metric:m',
      fields: { caliber: 'COUNT(*)', grain: input.indicatorGrain ?? '订单', caliberVersion: 'v1', dependsOnCleaning: '-' },
    }],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [{
      code: 'd',
      proposedId: 'delivery:d',
      fields: { grain: input.deliveryGrain ?? '下单日' },
    }],
    openQuestions: [],
    design: {
      layers: [{ code: 'dwd' }, { code: 'dim' }, { code: 'ads' }],
      tableMappings: [
        {
          code: 'TM_F', layer: 'dwd', table: 'fact_row', grain: input.factGrain ?? '订单商品行',
          materializes: [], expression: 'INSERT ...',
        },
        {
          code: 'TM_O', layer: 'dwd', table: 'fact_order', grain: '订单',
          materializes: [], expression: 'INSERT ...',
        },
        {
          code: 'TM_D', layer: 'dim', table: 'dim_entity', grain: '客户',
          materializes: [], expression: 'INSERT ...',
        },
        {
          code: 'TM_A', deliveryCode: 'd', layer: 'ads', table: 'ads_result',
          grain: input.adsGrain ?? '下单日 × 客户', materializes: ['m'],
          expression: 'INSERT ...', sources: ['fact_row'],
        },
      ],
      ...(input.vocabulary ? { grainVocabulary: input.vocabulary } : {}),
    },
  };
}

describe('粒度支撑关系：通用机制（不含业务词）', () => {
  const fields = {
    fact_row: ['order_id', 'order_item_id', '客户'],
    fact_order: ['order_id'],
    dim_entity: ['客户', 'state'],
    ads_result: ['下单日'],
  };

  test('事实表行类型与指标行类型一致 → 通过', () => {
    const issues = designDocGrainSupportIssues(supportModel({ indicatorGrain: '订单商品行' }), { tableFields: fields });
    assert.deepEqual(issues.map(issue => issue.code), []);
  });

  test('行类型不一致且词典未声明上卷 → 报错并提示声明方式', () => {
    const issues = designDocGrainSupportIssues(supportModel({ indicatorGrain: '订单' }), { tableFields: fields });
    assert.deepEqual(issues.map(issue => issue.code), ['E_GRAIN_UNSUPPORTED_INDICATOR']);
    assert.match(issues[0].message, /grainVocabulary\.rollups/);
  });

  test('词典声明上卷后通过（键列存在）', () => {
    const issues = designDocGrainSupportIssues(
      supportModel({
        indicatorGrain: '订单',
        vocabulary: { rollups: [{ from: '订单商品行', to: '订单', keyColumns: ['order_id'] }] },
      }),
      { tableFields: fields },
    );
    assert.deepEqual(issues.map(issue => issue.code), []);
  });

  test('声明了上卷但事实表缺键列 → 仍然报错', () => {
    const issues = designDocGrainSupportIssues(
      supportModel({
        indicatorGrain: '订单',
        vocabulary: { rollups: [{ from: '订单商品行', to: '订单', keyColumns: ['missing_key'] }] },
      }),
      { tableFields: fields },
    );
    assert.deepEqual(issues.map(issue => issue.code), ['E_GRAIN_UNSUPPORTED_INDICATOR']);
    assert.match(issues[0].message, /缺少所需关联列/);
  });

  test('实体原子的列由 dim 表自动推导，缺失时报错', () => {
    const ok = designDocGrainSupportIssues(supportModel({ indicatorGrain: '客户' }), { tableFields: fields });
    assert.deepEqual(ok.map(issue => issue.code), []);

    const bad = designDocGrainSupportIssues(supportModel({ indicatorGrain: '客户' }), {
      tableFields: { ...fields, fact_row: ['order_id'] },
    });
    assert.deepEqual(bad.map(issue => issue.code), ['E_GRAIN_UNSUPPORTED_INDICATOR']);
  });

  test('交付粒度缺维度 → 报错；表更细 → 通过', () => {
    const missing = designDocGrainSupportIssues(supportModel({ indicatorGrain: '订单商品行', deliveryGrain: '下单日 × 客户州' }), { tableFields: fields });
    assert.deepEqual(missing.map(issue => issue.code), ['E_GRAIN_UNSUPPORTED_DELIVERY']);

    const covered = designDocGrainSupportIssues(supportModel({ indicatorGrain: '订单商品行', deliveryGrain: '下单日' }), { tableFields: fields });
    assert.deepEqual(covered.map(issue => issue.code), []);
  });

  test('时间方向反了 → 报错（表是月、交付是日）', () => {
    const issues = designDocGrainSupportIssues(
      supportModel({ indicatorGrain: '订单商品行', deliveryGrain: '下单日', adsGrain: '下单月 × 客户' }),
      { tableFields: fields },
    );
    assert.deepEqual(issues.map(issue => issue.code), ['E_GRAIN_TIME_DIRECTION']);
  });

  test('换业务域：交易/交易明细/账户 全自动生效，不改代码', () => {
    const model = supportModel({
      indicatorGrain: '交易',
      deliveryGrain: '交易日',
      vocabulary: { rollups: [{ from: '交易明细', to: '交易', keyColumns: ['trade_id'] }] },
    });
    model.design!.tableMappings[1].grain = '交易'; // 更粗的事实表
    model.design!.tableMappings[2].grain = '账户';
    model.indicators[0].fields.grain = '交易';
    model.design!.tableMappings[0].grain = '交易明细';
    model.design!.tableMappings[3].grain = '交易日 × 账户';
    const issues = designDocGrainSupportIssues(model, {
      tableFields: {
        fact_row: ['trade_id', 'account_id'], fact_order: ['trade_id'],
        dim_entity: ['account_id'], ads_result: ['trade_date'],
      },
      ...(model.design?.grainVocabulary ? { vocabulary: model.design.grainVocabulary } : {}),
    });
    assert.deepEqual(issues.map(issue => issue.code), []);
  });
});
