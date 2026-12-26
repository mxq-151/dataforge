/**
 * 术语词典管理页纯逻辑单测：内容构建/签名、结构化 diff、违规 path 归类。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildLexiconPayload,
  cloneLexiconContent,
  diffLexiconContent,
  emptyLexiconContent,
  formatLexiconTime,
  hasErrorViolations,
  lexiconContentSignature,
  parseViolationTarget,
  violationsForIndex
} from '../src/browser/dataforge/views/semantic-management/lexiconModel';
import type { LexiconContent, LexiconViolation } from '../src/browser/dataforge/api/lexicon';

const contentOf = (patch: Partial<LexiconContent> = {}): LexiconContent => ({
  businessDomain: 'common',
  lexiconVersion: 'v2',
  synonyms: [{ name: '商品', terms: ['商品数', '产品'] }],
  fields: [{ concept: '商品', canonicalFields: ['product_id', 'product_name'], auxiliaryFields: ['product_name'] }],
  ...patch
});

describe('lexiconModel 内容构建与签名', () => {
  test('emptyLexiconContent 默认 common / v2 / 空两张表', () => {
    assert.deepEqual(emptyLexiconContent(), {
      businessDomain: 'common',
      lexiconVersion: 'v2',
      synonyms: [],
      fields: []
    });
    assert.equal(emptyLexiconContent('v3').lexiconVersion, 'v3');
  });

  test('cloneLexiconContent 深拷贝，修改副本不影响原对象', () => {
    const source = contentOf();
    const cloned = cloneLexiconContent(source);
    cloned.synonyms[0].terms.push('货品');
    cloned.fields[0].canonicalFields.push('price');
    cloned.fields[0].auxiliaryFields.push('price');
    assert.deepEqual(source.synonyms[0].terms, ['商品数', '产品']);
    assert.deepEqual(source.fields[0].canonicalFields, ['product_id', 'product_name']);
    assert.deepEqual(source.fields[0].auxiliaryFields, ['product_name']);
  });

  test('buildLexiconPayload 仅 trim，保持数组下标与空值占位', () => {
    const payload = buildLexiconPayload(contentOf({
      businessDomain: '  ',
      lexiconVersion: '',
      synonyms: [{ name: ' 商品 ', terms: [' 商品数 ', '  '] }, { name: '', terms: [] }],
      fields: [{ concept: ' 商品 ', canonicalFields: [' id '], auxiliaryFields: [] }]
    }), 'v2');
    assert.deepEqual(payload, {
      businessDomain: 'common',
      lexiconVersion: 'v2',
      synonyms: [
        { name: '商品', terms: ['商品数', ''] },
        { name: '', terms: [] }
      ],
      fields: [{ concept: '商品', canonicalFields: ['id'], auxiliaryFields: [] }]
    });
  });

  test('lexiconContentSignature 忽略首尾空白，但对顺序与字段变化敏感', () => {
    const base = contentOf();
    const padded = {
      businessDomain: ' common ',
      lexiconVersion: ' v2 ',
      synonyms: [{ name: ' 商品 ', terms: [' 商品数 ', '产品 '] }],
      fields: [{ concept: ' 商品 ', canonicalFields: [' product_id', 'product_name '], auxiliaryFields: [' product_name'] }]
    };
    assert.equal(lexiconContentSignature(base), lexiconContentSignature(padded));

    const reordered = contentOf({
      synonyms: [{ name: '商品', terms: ['产品', '商品数'] }]
    });
    assert.notEqual(lexiconContentSignature(base), lexiconContentSignature(reordered));

    assert.equal(lexiconContentSignature(null), '');
  });
});

describe('diffLexiconContent 结构化对比', () => {
  test('识别同义词组新增/删除/修改与未变更', () => {
    const before = contentOf({
      synonyms: [
        { name: '商品', terms: ['商品数', '产品'] },
        { name: '客户', terms: ['买家', '用户'] },
        { name: '订单', terms: ['单量'] }
      ]
    });
    const after = contentOf({
      synonyms: [
        { name: '商品', terms: ['商品数', '货品'] },
        { name: '订单', terms: ['单量'] },
        { name: '门店', terms: ['店铺'] }
      ]
    });
    const diff = diffLexiconContent(before, after);
    const byName = new Map(diff.synonyms.map(item => [item.name, item]));
    assert.equal(byName.get('商品')?.status, 'modified');
    assert.deepEqual(byName.get('商品')?.addedTerms, ['货品']);
    assert.deepEqual(byName.get('商品')?.removedTerms, ['产品']);
    assert.equal(byName.get('订单')?.status, 'unchanged');
    assert.equal(byName.get('客户')?.status, 'removed');
    assert.equal(byName.get('门店')?.status, 'added');
    assert.equal(diff.addedCount, 1);
    assert.equal(diff.removedCount, 1);
    assert.equal(diff.modifiedCount, 1);
    assert.equal(diff.unchangedCount, 2); // 同义词 订单 + 字段映射 商品（未变）
    assert.equal(diff.changed, true);
  });

  test('同义词顺序调整视为修改并提示无词条增减', () => {
    const before = contentOf({ synonyms: [{ name: '商品', terms: ['商品数', '产品'] }] });
    const after = contentOf({ synonyms: [{ name: '商品', terms: ['产品', '商品数'] }] });
    const diff = diffLexiconContent(before, after);
    assert.equal(diff.synonyms[0].status, 'modified');
    assert.deepEqual(diff.synonyms[0].addedTerms, []);
    assert.deepEqual(diff.synonyms[0].removedTerms, []);
  });

  test('字段名映射识别标准字段与辅助字段变化', () => {
    const before = contentOf({
      fields: [
        { concept: '商品', canonicalFields: ['product_id', 'product_name'], auxiliaryFields: ['product_name'] },
        { concept: '客户', canonicalFields: ['customer_id'], auxiliaryFields: [] }
      ]
    });
    const after = contentOf({
      fields: [
        { concept: '商品', canonicalFields: ['product_name', 'product_id', 'price'], auxiliaryFields: ['price'] },
        { concept: '门店', canonicalFields: ['store_id'], auxiliaryFields: [] }
      ]
    });
    const diff = diffLexiconContent(before, after);
    const byConcept = new Map(diff.fields.map(item => [item.concept, item]));
    const product = byConcept.get('商品');
    assert.equal(product?.status, 'modified');
    assert.deepEqual(product?.addedCanonical, ['price']);
    assert.deepEqual(product?.removedCanonical, []);
    assert.deepEqual(product?.addedAuxiliary, ['price']);
    assert.deepEqual(product?.removedAuxiliary, ['product_name']);
    assert.equal(byConcept.get('客户')?.status, 'removed');
    assert.equal(byConcept.get('门店')?.status, 'added');
  });

  test('相同内容无差异', () => {
    const diff = diffLexiconContent(contentOf(), contentOf());
    assert.equal(diff.changed, false);
    assert.equal(diff.modifiedCount, 0);
    assert.equal(diff.addedCount + diff.removedCount, 0);
  });

  test('空内容与内容之间全部视为新增', () => {
    const diff = diffLexiconContent(emptyLexiconContent(), contentOf());
    assert.equal(diff.addedCount, 2);
    assert.equal(diff.synonyms[0].status, 'added');
    assert.equal(diff.fields[0].status, 'added');
  });

  test('同名重复条目按出现次序配对，不误判为新增/删除', () => {
    const before = contentOf({
      synonyms: [{ name: '商品', terms: ['a'] }, { name: '商品', terms: ['b'] }]
    });
    const after = contentOf({
      synonyms: [{ name: '商品', terms: ['a'] }, { name: '商品', terms: ['b', 'c'] }]
    });
    const diff = diffLexiconContent(before, after);
    assert.deepEqual(diff.synonyms.map(item => item.status), ['unchanged', 'modified']);
  });
});

describe('违规 path 解析与归类', () => {
  const violations: LexiconViolation[] = [
    { path: 'synonyms', code: 'E_LEXICON_SYNONYMS_REQUIRED', message: '同义词表不能为空', severity: 'error' },
    { path: 'synonyms[0].name', code: 'E_LEXICON_GROUP_NAME_REQUIRED', message: '名称不能为空', severity: 'error' },
    { path: 'synonyms[0].terms[1]', code: 'E_LEXICON_TERM_BLANK', message: '同义词不能为空', severity: 'error' },
    { path: 'fields[2].concept', code: 'W_LEXICON_CONCEPT_WITHOUT_SYNONYMS', message: '概念未出现在同义词组中', severity: 'warning' },
    { path: 'fields[2].auxiliaryFields[1]', code: 'E_LEXICON_AUXILIARY_NOT_IN_CANONICAL', message: '辅助字段必须属于标准字段', severity: 'error' },
    { path: 'businessDomain', code: 'E_LEXICON_BUSINESS_DOMAIN_NOT_COMMON', message: '业务域必须为 common', severity: 'error' }
  ];

  test('parseViolationTarget 解析分区与下标', () => {
    assert.deepEqual(parseViolationTarget('synonyms[0].terms[1]'), { section: 'synonyms', index: 0 });
    assert.deepEqual(parseViolationTarget('fields[2].concept'), { section: 'fields', index: 2 });
    assert.deepEqual(parseViolationTarget('synonyms'), { section: 'general', index: null });
    assert.deepEqual(parseViolationTarget('businessDomain'), { section: 'general', index: null });
    assert.deepEqual(parseViolationTarget(''), { section: 'general', index: null });
  });

  test('violationsForIndex 只取当前条目下的违规', () => {
    assert.deepEqual(
      violationsForIndex(violations, 'synonyms', 0).map(item => item.code),
      ['E_LEXICON_GROUP_NAME_REQUIRED', 'E_LEXICON_TERM_BLANK']
    );
    assert.deepEqual(
      violationsForIndex(violations, 'fields', 2).map(item => item.code),
      ['W_LEXICON_CONCEPT_WITHOUT_SYNONYMS', 'E_LEXICON_AUXILIARY_NOT_IN_CANONICAL']
    );
    assert.deepEqual(violationsForIndex(violations, 'fields', 0), []);
  });

  test('hasErrorViolations 与时间格式化', () => {
    assert.equal(hasErrorViolations([]), false);
    assert.equal(hasErrorViolations([violations[3]]), false);
    assert.equal(hasErrorViolations([violations[0]]), true);
    assert.equal(formatLexiconTime('2026-12-24T10:20:30.123456'), '2026-12-24 10:20:30');
    assert.equal(formatLexiconTime(null), '—');
  });
});
