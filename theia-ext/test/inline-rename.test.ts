/**
 * 原地重命名纯逻辑的单测。
 *
 * 覆盖：进入编辑时选中哪一段（扩展名不选中）、放弃提交的判定、字段级校验。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { renameFieldError, renameSelectionOf, renameValueOf } from '../src/browser/dataforge/explorer/inline-rename';

describe('进入编辑时的选中区间', () => {
  test('文件只选中扩展名之前的主文件名', () => {
    assert.deepEqual(renameSelectionOf('Foo.java', false), { start: 0, end: 3 });
    assert.deepEqual(renameSelectionOf('OdwTradeDetail.scala', false), { start: 0, end: 14 });
    assert.deepEqual(renameSelectionOf('Foo.bar.java', false), { start: 0, end: 7 });
  });

  test('没有扩展名或以点开头的文件整名选中', () => {
    assert.deepEqual(renameSelectionOf('Makefile', false), { start: 0, end: 8 });
    assert.deepEqual(renameSelectionOf('.gitignore', false), { start: 0, end: 10 });
    assert.deepEqual(renameSelectionOf('.env.local', false), { start: 0, end: 4 });
  });

  test('文件夹整名选中', () => {
    assert.deepEqual(renameSelectionOf('com', true), { start: 0, end: 3 });
    assert.deepEqual(renameSelectionOf('a.b', true), { start: 0, end: 3 });
  });
});

describe('提交值归一', () => {
  test('去掉首尾空白后返回新名字', () => {
    assert.equal(renameValueOf('  Foo.java  ', 'Bar.java'), 'Foo.java');
    assert.equal(renameValueOf('ods', 'dwd'), 'ods');
  });

  test('空输入与同名输入视为放弃', () => {
    assert.equal(renameValueOf('', 'Foo.java'), undefined);
    assert.equal(renameValueOf('   ', 'Foo.java'), undefined);
    assert.equal(renameValueOf('Foo.java', 'Foo.java'), undefined);
    assert.equal(renameValueOf('  Foo.java ', 'Foo.java'), undefined);
  });
});

describe('字段级校验', () => {
  test('放弃操作不报错', () => {
    assert.equal(renameFieldError('', 'Foo.java'), undefined);
    assert.equal(renameFieldError('Foo.java', 'Foo.java'), undefined);
  });

  test('真正要改的名字才校验', () => {
    assert.equal(renameFieldError('Bar.java', 'Foo.java'), undefined);
    assert.match(renameFieldError('a/b.java', 'Foo.java') ?? '', /斜杠/);
    assert.equal(renameFieldError('..', 'Foo.java'), '名称不能是 . 或 ..');
    assert.match(renameFieldError('x'.repeat(201), 'Foo.java') ?? '', /200/);
  });
});
