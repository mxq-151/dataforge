/**
 * 实体关系抽取模型层单测：提示词、JSON Schema 契约与 agent 输出归一化。
 * 不依赖浏览器/opencode，纯函数验证。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildEntityExtractionPrompt,
  normalizeEntityExtraction,
  validateExtractionForSubmit
} from '../src/browser/dataforge/services/entityExtractionModel';

const TABLE_ID = 'table:dw/dim/dim_customer';

describe('实体关系抽取提示词', () => {
  test('带上库表、字段、主键、外键与注释，不预设业务结论', () => {
    const prompt = buildEntityExtractionPrompt({
      tableAssetId: TABLE_ID,
      tableName: 'dim_customer',
      db: 'dw',
      runId: 'ex_1',
      workspace: '~/localhost_8082/张三/extract/ex_1/',
      fields: [
        {
          assetId: `${TABLE_ID}/customer_id`,
          name: 'customer_id',
          type: 'bigint',
          primaryKey: true,
          comment: '客户ID'
        },
        {
          assetId: `${TABLE_ID}/region_id`,
          name: 'region_id',
          type: 'bigint',
          foreignKey: { table: 'dim_region', column: 'region_id' }
        }
      ],
      domains: ['customer_domain'],
      relatedTables: [{ name: 'dim_region', domains: ['region_domain'] }],
      foreignKeys: [{ fields: ['region_id'], refFields: ['region_id'] }]
    });

    assert.match(prompt, /dw\.dim_customer/);
    assert.match(prompt, new RegExp(TABLE_ID));
    assert.match(prompt, /- customer_id bigint \[主键\] # 客户ID/);
    assert.match(prompt, /- region_id bigint \[外键 → dim_region\.region_id\]/);
    assert.match(prompt, /extract\/ex_1\//);
    assert.match(prompt, /本表业务域：customer_domain/);
    assert.match(prompt, /dim_region → region_domain/);
    assert.match(prompt, /\(region_id\) → \(region_id\)/);
    assert.match(prompt, /master \/ event \/ reference \/ relationship/);
    assert.doesNotMatch(prompt, /客户实体|订单/);
  });

  test('没有字段时明确要求返回空数组，禁止猜测', () => {
    const prompt = buildEntityExtractionPrompt({
      tableAssetId: TABLE_ID,
      tableName: 'dim_customer',
      fields: [],
      runId: 'ex_2',
      workspace: '~/localhost_8082/张三/extract/ex_2/'
    });
    assert.match(prompt, /未提供/);
    assert.match(prompt, /返回空数组/);
  });
});

describe('agent 输出归一化', () => {
  test('丢弃非法条目、去重并补默认值', () => {
    const result = normalizeEntityExtraction({
      entities: [
        {
          entityCode: 'dim_customer',
          name: '客户',
          naturalKey: ['customer_code'],
          provisional: false,
          entityKind: 'master',
          domainCodes: ['customer_domain', 'domain:shared'],
          attributes: [
            { attributeCode: 'customer_id', name: '客户ID', sourceFieldName: 'customer_id', required: true },
            { name: '缺字段名' }
          ]
        },
        { entityCode: 'dim_customer', name: '重复' },
        { entityCode: 'bad_kind', name: '非法种类', entityKind: 'dimension' },
        { name: '缺编码' }
      ],
      relations: [
        {
          relationCode: 'rel_customer_region',
          name: '客户归属区域',
          fromEntity: 'dim_customer',
          toEntity: 'dim_region',
          cardinality: 'N:1',
          evidence: [{ fromColumns: ['region_id'], toColumns: ['region_id'] }]
        },
        { relationCode: 'bad', fromEntity: 'dim_customer' }
      ]
    });

    assert.equal(result.entities.length, 2);
    assert.equal(result.entities[0].entityCode, 'dim_customer');
    assert.equal(result.entities[0].entityKind, 'master');
    assert.deepEqual(result.entities[0].domainCodes, ['customer_domain', 'shared']);
    assert.equal(result.entities[0].attributes.length, 1);
    assert.equal(result.entities[0].attributes[0].sourceFieldName, 'customer_id');
    assert.equal(result.entities[1].entityKind, undefined);
    assert.equal(result.relations.length, 1);
    assert.equal(result.relations[0].relationCode, 'rel_customer_region');
    assert.equal(result.relations[0].optional, true);
    assert.equal(result.relations[0].evidence.length, 1);
  });

  test('非对象输入返回空结果，不抛异常', () => {
    assert.deepEqual(normalizeEntityExtraction(null), { entities: [], relations: [] });
    assert.deepEqual(normalizeEntityExtraction('oops'), { entities: [], relations: [] });
  });

  test('关系编码缺省时按两端实体生成，避免重复', () => {
    const result = normalizeEntityExtraction({
      entities: [],
      relations: [
        { fromEntity: 'a', toEntity: 'b', evidence: [] },
        { fromEntity: 'a', toEntity: 'b', evidence: [] }
      ]
    });
    assert.equal(result.relations.length, 1);
    assert.equal(result.relations[0].relationCode, 'rel_a_b');
    assert.equal(result.relations[0].cardinality, 'N:1');
    assert.deepEqual(result.relations[0].domainCodes, []);
  });
});

describe('提交前契约校验', () => {
  const base = {
    tableAssetId: TABLE_ID,
    foreignKeys: [{ fields: ['region_id'], refFields: ['region_id'] }]
  };

  test('占位实体不能挂本次抽取表，且不能带属性', () => {
    const issues = validateExtractionForSubmit({
      ...base,
      entities: [
        {
          entityCode: 'dim_region',
          entityKind: 'reference',
          provisional: true,
          tableAssetId: TABLE_ID,
          attributes: [{ sourceFieldName: 'region_id' }]
        }
      ],
      relations: []
    });
    assert.ok(issues.some(issue => issue.includes('不能以本次抽取表作为承载表')));
    assert.ok(issues.some(issue => issue.includes('不能携带字段属性')));
  });

  test('entityKind 缺失或非法时拦截', () => {
    const issues = validateExtractionForSubmit({
      ...base,
      entities: [
        { entityCode: 'dim_customer', provisional: false, tableAssetId: TABLE_ID, attributes: [] }
      ],
      relations: []
    });
    assert.ok(issues.some(issue => issue.includes('entityKind')));
  });

  test('证据列对必须与物理外键逐列一致（顺序/列名），大小写不敏感', () => {
    const ok = validateExtractionForSubmit({
      ...base,
      entities: [],
      relations: [
        {
          relationCode: 'rel_ok',
          fromEntity: 'dim_customer',
          toEntity: 'dim_region',
          evidence: [{ tableAssetId: TABLE_ID, fromColumns: ['REGION_ID'], toColumns: ['region_id'] }]
        }
      ]
    });
    assert.deepEqual(ok, []);

    const bad = validateExtractionForSubmit({
      ...base,
      entities: [],
      relations: [
        {
          relationCode: 'rel_bad',
          fromEntity: 'dim_customer',
          toEntity: 'dim_region',
          evidence: [{ tableAssetId: TABLE_ID, fromColumns: ['region_id', 'customer_id'], toColumns: ['region_id'] }]
        }
      ]
    });
    assert.ok(bad.some(issue => issue.includes('证据列对与物理外键不一致')));
  });

  test('关系缺少证据时拦截', () => {
    const issues = validateExtractionForSubmit({
      ...base,
      entities: [],
      relations: [
        { relationCode: 'rel_empty', fromEntity: 'a', toEntity: 'b', evidence: [] }
      ]
    });
    assert.ok(issues.some(issue => issue.includes('缺少物理外键证据')));
  });
});
