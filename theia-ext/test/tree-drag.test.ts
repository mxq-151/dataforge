/**
 * 文件树内部拖拽的单测（纯逻辑）。
 *
 * 覆盖：移动 / 复制判定、拖到自身与自身子目录被拒、原地拖放被拒、载荷编解码容错。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  TREE_DRAG_MIME,
  decodeTreeDragPayload,
  encodeTreeDragPayload,
  isTreeDragDataTransfer,
  planTreeDrop
} from '../src/browser/dataforge/explorer/tree-drag';

describe('拖放动作判定', () => {
  test('拖到另一个目录 = 移动，按住修饰键 = 复制', () => {
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a/x.sql'], targetDir: '/p/b' }), { action: 'move' });
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a/x.sql'], targetDir: '/p/b', copy: true }), { action: 'copy' });
    // 目录也能整体移动
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a/sub'], targetDir: '/p/b' }), { action: 'move' });
  });

  test('拖到自身：目录行 / 同名目录都拒绝', () => {
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a'], targetDir: '/p/a' }), { action: 'none', reject: 'self' });
    // 尾部分隔符不影响判定
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a/'], targetDir: '/p/a' }), { action: 'none', reject: 'self' });
  });

  test('拖进自己的子目录被拒绝', () => {
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a'], targetDir: '/p/a/b' }), { action: 'none', reject: 'inside-self' });
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a'], targetDir: '/p/a/b/c' }), {
      action: 'none',
      reject: 'inside-self'
    });
  });

  test('原地拖回父目录视为无变化', () => {
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a/x.sql'], targetDir: '/p/a' }), {
      action: 'none',
      reject: 'same-parent'
    });
  });

  test('前缀相同但不是子目录（/p/abc 与 /p/a）仍可移动', () => {
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a'], targetDir: '/p/abc' }), { action: 'move' });
  });

  test('空拖拽 / 空落点都拒绝', () => {
    assert.deepEqual(planTreeDrop({ dragPaths: [], targetDir: '/p/a' }), { action: 'none', reject: 'empty' });
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a'], targetDir: '  ' }), { action: 'none', reject: 'empty' });
  });

  test('多选拖拽里只要有一项非法就整体拒绝', () => {
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a/x.sql', '/p/a'], targetDir: '/p/a' }), {
      action: 'none',
      reject: 'self'
    });
    assert.deepEqual(planTreeDrop({ dragPaths: ['/p/a/x.sql', '/p/b/y.sql'], targetDir: '/p/c' }), { action: 'move' });
  });
});

describe('拖拽载荷编解码', () => {
  test('往返一致，并去掉尾部分隔符', () => {
    const raw = encodeTreeDragPayload(['/p/a/', '/p/b/c.sql']);
    assert.deepEqual(decodeTreeDragPayload(raw), ['/p/a', '/p/b/c.sql']);
  });

  test('异常输入返回空数组，不抛错', () => {
    assert.deepEqual(decodeTreeDragPayload(''), []);
    assert.deepEqual(decodeTreeDragPayload(null), []);
    assert.deepEqual(decodeTreeDragPayload('not-json'), []);
    assert.deepEqual(decodeTreeDragPayload('{"a":1}'), []);
    assert.deepEqual(decodeTreeDragPayload('[1,null,"/p/a"]'), ['/p/a']);
  });
});

describe('内部拖拽识别', () => {
  test('只有带私有 MIME 的拖拽才算内部拖动', () => {
    assert.equal(isTreeDragDataTransfer([TREE_DRAG_MIME, 'text/plain']), true);
    assert.equal(isTreeDragDataTransfer(['text/plain', 'Files']), false);
    assert.equal(isTreeDragDataTransfer([]), false);
    assert.equal(isTreeDragDataTransfer(undefined), false);
  });
});
