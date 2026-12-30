/**
 * 数据探索命名 Notebook 服务（data-explore-session）单测。
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  createNotebookService,
  normalizeNotebookName,
  validateNotebookName
} from '../src/browser/dataforge/agent/data-explore-session';

describe('Notebook 名称规范化与校验', () => {
  test('去掉首尾空白与末尾 .sql 后缀', () => {
    assert.equal(normalizeNotebookName('  orders.sql  '), 'orders');
    assert.equal(normalizeNotebookName('orders'), 'orders');
  });

  test('空名称与非法字符被拒绝', () => {
    assert.ok(validateNotebookName(''));
    assert.ok(validateNotebookName('   '));
    assert.ok(validateNotebookName('a/b'));
    assert.ok(validateNotebookName('a:b'));
    assert.equal(validateNotebookName('订单分析'), undefined);
    assert.equal(validateNotebookName('orders.sql'), undefined);
  });
});

describe('NotebookService', () => {
  const HOME = '/tmp/dataforge-notebook-test-home';
  const BASE_DIR = `${HOME}/.dataforge/admin/individual`;
  const dirs = new Set<string>();
  const files = new Map<string, string>();
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(() => {
    (globalThis as Record<string, unknown>).window = {
      dataforge: {
        homeDir: async () => HOME,
        fs: async (op: string, args: Record<string, unknown>) => {
          const path = String(args.path ?? '');
          if (op === 'exists') {
            return dirs.has(path) || files.has(path);
          }
          if (op === 'mkdir') {
            dirs.add(path);
            return undefined;
          }
          if (op === 'readDir') {
            if (!dirs.has(path)) {
              throw new Error(`Unable to resolve nonexistent file '${path}'`);
            }
            const entries: { name: string; isDirectory: boolean; isFile: boolean }[] = [];
            for (const dir of dirs) {
              if (dir.startsWith(path + '/') && !dir.slice(path.length + 1).includes('/')) {
                entries.push({ name: dir.slice(path.length + 1), isDirectory: true, isFile: false });
              }
            }
            for (const file of files.keys()) {
              if (file.startsWith(path + '/') && !file.slice(path.length + 1).includes('/')) {
                entries.push({ name: file.slice(path.length + 1), isDirectory: false, isFile: true });
              }
            }
            return entries;
          }
          if (op === 'writeFile') {
            files.set(path, Buffer.from(String(args.data ?? ''), 'base64').toString('utf8'));
            return undefined;
          }
          throw new Error(`unexpected fs op: ${op}`);
        }
      }
    };
  });

  after(() => {
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  beforeEach(() => {
    dirs.clear();
    files.clear();
  });

  test('create 写入 individual/<name>.sql，list 仅返回 .sql 文件并忽略目录与其它文件', async () => {
    const service = createNotebookService(BASE_DIR);
    const created = await service.create(' 订单分析.sql ', 'SELECT 1;');
    assert.deepEqual(created, {
      ok: true,
      notebook: { name: '订单分析', filePath: `${BASE_DIR}/订单分析.sql` }
    });
    await service.create('alpha', 'SELECT 2;');

    dirs.add(`${BASE_DIR}/1700000000000`);
    files.set(`${BASE_DIR}/notes.txt`, 'x');

    const list = await service.list();
    assert.deepEqual(
      list.map(item => item.name).sort(),
      ['alpha', '订单分析'].sort()
    );
    assert.equal(files.get(`${BASE_DIR}/订单分析.sql`), 'SELECT 1;');
  });

  test('同名 Notebook 已存在时 create 失败，update 覆盖保存', async () => {
    const service = createNotebookService(BASE_DIR);
    assert.equal((await service.create('dup', 'v1')).ok, true);
    const second = await service.create('dup', 'v2');
    assert.equal(second.ok, false);
    assert.match((second as { error: string }).error, /已存在同名/);

    const updated = await service.update(`${BASE_DIR}/dup.sql`, 'v2');
    assert.deepEqual(updated, { ok: true });
    assert.equal(files.get(`${BASE_DIR}/dup.sql`), 'v2');
  });

  test('缺少 baseDir 时安全返回空列表与失败结果', async () => {
    const service = createNotebookService(null);
    assert.deepEqual(await service.list(), []);
    const created = await service.create('x', 'sql');
    assert.equal(created.ok, false);
  });
});
