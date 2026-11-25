/**
 * 规范词表面板纯函数：v1.5 的抽象父类不能混进「实体类」列表与计数口径。
 *
 * 回归背景：清洗契约 v1.5 在 entityClasses 里加入 abstract:true 的 Rule / RuleContainer，
 * 后端 entityClassCount 只数具体类（32），面板若平铺会显示 34 条并出现无实例的父类。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { splitEntityClasses, formatRelationDomains } from '../src/browser/dataforge/views/knowledge-base/vocabulary-view';

describe('splitEntityClasses', () => {
  test('抽象父类单独成组，不混入具体类', () => {
    const split = splitEntityClasses([
      { name: 'CleaningVersion', label: '清洗版本' },
      { name: 'Rule', label: '规则（抽象父类）', abstract: true },
      { name: 'RuleSet', label: '规则集' },
      { name: 'RuleContainer', label: '规则容器（抽象父类）', abstract: true }
    ]);
    assert.deepEqual(split.concrete.map(cls => cls.name), ['CleaningVersion', 'RuleSet']);
    assert.deepEqual(split.abstract.map(cls => cls.name), ['Rule', 'RuleContainer']);
  });

  test('保持词表原顺序；无抽象类时抽象组为空', () => {
    const split = splitEntityClasses([{ name: 'Metric' }, { name: 'Dimension' }]);
    assert.deepEqual(split.concrete.map(cls => cls.name), ['Metric', 'Dimension']);
    assert.equal(split.abstract.length, 0);
  });

  test('空词表不抛错', () => {
    const split = splitEntityClasses([]);
    assert.equal(split.concrete.length, 0);
    assert.equal(split.abstract.length, 0);
  });
});

describe('formatRelationDomains', () => {
  test('domains[]（v1.5 双容器）用 ∪ 连接', () => {
    assert.equal(
      formatRelationDomains({ name: 'hasRule', domains: ['CleaningVersion', 'RuleSet'] }),
      'CleaningVersion ∪ RuleSet'
    );
  });

  test('单值 domain 兼容 v1.3 形态', () => {
    assert.equal(formatRelationDomains({ name: 'supports', domain: 'AnalyticScene' }), 'AnalyticScene');
  });

  test('domains 优先于 domain；都缺省返回空串交给调用方占位', () => {
    assert.equal(
      formatRelationDomains({ name: 'hasRule', domain: 'CleaningVersion', domains: ['RuleSet'] }),
      'RuleSet'
    );
    assert.equal(formatRelationDomains({ name: 'unknown' }), '');
  });
});
