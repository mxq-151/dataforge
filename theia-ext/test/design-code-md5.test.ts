/**
 * 提交调度前的设计文档/代码 MD5 变更检测单测：
 * MD5 计算与 Node crypto 一致、快照对比（无基线 / 未变更 / 仅设计文档 / 设计+代码 / 仅代码）与提示文案。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildDesignCodeSnapshot,
  compareDesignCodeSnapshot,
  designCodeChangeMessage,
  md5Hex
} from '../src/browser/dataforge/schedule/design-code-md5';

const nodeMd5 = (text: string): string => createHash('md5').update(text, 'utf8').digest('hex');

describe('md5Hex', () => {
  test('空串 / ASCII / 中文 / 长文本与 Node crypto 一致', () => {
    for (const sample of ['', 'abc', '设计文档：平均签收偏差天数', 'x'.repeat(1000), '订单量\n| 指标编码 |']) {
      assert.equal(md5Hex(sample), nodeMd5(sample));
    }
  });
});

describe('设计文档与代码 MD5 对比', () => {
  const base = buildDesignCodeSnapshot(
    { 'docs/olist/olist_数仓设计.md': 'design-v1' },
    { 'sql/postgresql/a.sql': 'code-v1' },
    '2026-01-01T00:00:00.000Z'
  );

  test('无基线时不提示', () => {
    const result = compareDesignCodeSnapshot(undefined, base);
    assert.deepEqual(result, { hasBaseline: false, designChanged: false, codeChanged: false, changedDesignDocs: [] });
    assert.equal(designCodeChangeMessage(result), undefined);
  });

  test('设计文档与代码均未变：不提示', () => {
    const current = buildDesignCodeSnapshot(
      { 'docs/olist/olist_数仓设计.md': 'design-v1' },
      { 'sql/postgresql/a.sql': 'code-v1' }
    );
    const result = compareDesignCodeSnapshot(base, current);
    assert.equal(result.designChanged, false);
    assert.equal(result.codeChanged, false);
    assert.equal(designCodeChangeMessage(result), undefined);
  });

  test('仅设计文档变更：提示校验代码是否需要同步', () => {
    const current = buildDesignCodeSnapshot(
      { 'docs/olist/olist_数仓设计.md': 'design-v2' },
      { 'sql/postgresql/a.sql': 'code-v1' }
    );
    const result = compareDesignCodeSnapshot(base, current);
    assert.equal(result.designChanged, true);
    assert.equal(result.codeChanged, false);
    assert.deepEqual(result.changedDesignDocs, ['docs/olist/olist_数仓设计.md']);
    assert.match(designCodeChangeMessage(result) ?? '', /设计文档已变更.*代码尚未变更.*校验 ETL SQL/);
  });

  test('设计文档与代码均变更：提示确认代码已按最新设计同步', () => {
    const current = buildDesignCodeSnapshot(
      { 'docs/olist/olist_数仓设计.md': 'design-v2' },
      { 'sql/postgresql/a.sql': 'code-v2' }
    );
    const result = compareDesignCodeSnapshot(base, current);
    assert.equal(result.designChanged, true);
    assert.equal(result.codeChanged, true);
    assert.match(designCodeChangeMessage(result) ?? '', /设计文档与代码均已变更/);
  });

  test('仅代码变更：不提示设计文档变更', () => {
    const current = buildDesignCodeSnapshot(
      { 'docs/olist/olist_数仓设计.md': 'design-v1' },
      { 'sql/postgresql/a.sql': 'code-v2' }
    );
    const result = compareDesignCodeSnapshot(base, current);
    assert.equal(result.designChanged, false);
    assert.equal(result.codeChanged, true);
    assert.equal(designCodeChangeMessage(result), undefined);
  });
});
