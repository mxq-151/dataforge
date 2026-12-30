/**
 * 数据探索会话目录计算（agent/data-explore-session）单测。
 *
 * 只覆盖纯函数部分：buildDeBaseDir 的路径拼装与缺失参数兜底、默认 SQL 内容常量。
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { DE_DEFAULT_SQL, buildDeBaseDir, createDeSessionService } from '../src/browser/dataforge/agent/data-explore-session';

describe('buildDeBaseDir', () => {
  test('baseWorkspace / username 都存在时拼成 <ws>/<user>/individual', () => {
    assert.equal(buildDeBaseDir('/ws', 'alice'), '/ws/alice/individual');
    assert.equal(buildDeBaseDir('/ws/demo', 'bob'), '/ws/demo/bob/individual');
  });

  test('路径末尾分隔符被归一化（不多出空段）', () => {
    assert.equal(buildDeBaseDir('/ws/', 'alice'), '/ws/alice/individual');
    assert.equal(buildDeBaseDir('/ws///', 'alice'), '/ws/alice/individual');
  });

  test('Windows 反斜杠统一转换为正斜杠', () => {
    assert.equal(buildDeBaseDir('C:\\ws', 'alice'), 'C:/ws/alice/individual');
  });

  test('缺少 baseWorkspace 或 username（含空串）时返回 null', () => {
    assert.equal(buildDeBaseDir(undefined, 'alice'), null);
    assert.equal(buildDeBaseDir('', 'alice'), null);
    assert.equal(buildDeBaseDir('/ws', undefined), null);
    assert.equal(buildDeBaseDir('/ws', ''), null);
    assert.equal(buildDeBaseDir(undefined, undefined), null);
  });

  test('默认 SQL 内容为可直接编辑的注释行', () => {
    assert.equal(DE_DEFAULT_SQL, '-- 输入 SQL 查询语句\n');
  });
});

/**
 * 个人目录自动创建：<home>/.dataforge/<username>/individual 不存在时，
 * 首次 listDirs / createDir 先补建目录，避免 "Unable to resolve nonexistent file"。
 */
describe('数据探索个人目录自动创建', () => {
  const HOME = '/tmp/dataforge-explore-test-home';
  const BASE_DIR = `${HOME}/.dataforge/admin/individual`;
  const dirs = new Set<string>();
  const written: string[] = [];
  const writtenData = new Map<string, string>();
  let calls: { op: string; path: string }[] = [];
  let entries: { name: string; isDirectory: boolean; isFile: boolean }[] = [];
  let readDirCalls = 0;
  let failBaseMkdir = false;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(() => {
    (globalThis as Record<string, unknown>).window = {
      dataforge: {
        homeDir: async () => HOME,
        fs: async (op: string, args: Record<string, unknown>) => {
          const path = String(args.path ?? '');
          if (op === 'exists') {
            return dirs.has(path);
          }
          if (op === 'mkdir') {
            calls.push({ op, path });
            if (failBaseMkdir && path === BASE_DIR) {
              throw new Error('EACCES');
            }
            dirs.add(path);
            return undefined;
          }
          if (op === 'readDir') {
            readDirCalls += 1;
            if (!dirs.has(path)) {
              throw new Error(`Unable to resolve nonexistent file '${path}'`);
            }
            return entries;
          }
          if (op === 'writeFile') {
            written.push(path);
            writtenData.set(path, Buffer.from(String(args.data ?? ''), 'base64').toString('utf8'));
            dirs.add(path);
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
    written.length = 0;
    writtenData.clear();
    calls = [];
    entries = [];
    readDirCalls = 0;
    failBaseMkdir = false;
  });

  test('新建会话目录可写入指定初始 SQL（从执行历史打开复用）', async () => {
    const service = createDeSessionService(BASE_DIR, 'admin');
    const sql = 'SELECT 1 FROM dual;\n';

    const created = await service.createDir(sql);

    assert.ok(created);
    assert.equal(writtenData.get(created!.filePath), sql);
  });

  test('个人目录不存在时 listDirs 先补建再扫描', async () => {
    const service = createDeSessionService(BASE_DIR, 'admin');

    const list = await service.listDirs();

    assert.deepEqual(list, []);
    assert.deepEqual(
      calls.filter(call => call.path === BASE_DIR),
      [{ op: 'mkdir', path: BASE_DIR }]
    );
    assert.equal(readDirCalls, 1);
  });

  test('个人目录已存在时不重复创建，并只返回时间戳会话目录', async () => {
    dirs.add(BASE_DIR);
    dirs.add(`${BASE_DIR}/1700000000000`);
    entries = [
      { name: '1700000000000', isDirectory: true, isFile: false },
      { name: 'not-a-session', isDirectory: true, isFile: false },
      { name: '1700000000001', isDirectory: false, isFile: true }
    ];
    const service = createDeSessionService(BASE_DIR, 'admin');

    const list = await service.listDirs();

    assert.equal(
      calls.filter(call => call.path === BASE_DIR).length,
      0
    );
    assert.deepEqual(
      list.map(item => item.dir),
      [`${BASE_DIR}/1700000000000`]
    );
    assert.equal(list[0].filePath, `${BASE_DIR}/1700000000000/user_admin.sql`);
  });

  test('新建会话目录前同样补齐个人目录并写入默认 SQL', async () => {
    const service = createDeSessionService(BASE_DIR, 'admin');

    const created = await service.createDir();

    assert.ok(created);
    assert.match(created!.dir, /\/\d+$/);
    assert.equal(created!.filePath, `${created!.dir}/user_admin.sql`);
    assert.ok(dirs.has(BASE_DIR));
    assert.ok(dirs.has(created!.dir));
    assert.deepEqual(written, [created!.filePath]);
    assert.equal(writtenData.get(created!.filePath), DE_DEFAULT_SQL);
    assert.equal(
      calls.filter(call => call.path === BASE_DIR).length,
      1
    );
  });

  test('个人目录创建失败时安静返回空列表 / null，不继续读不存在的目录', async () => {
    failBaseMkdir = true;
    const service = createDeSessionService(BASE_DIR, 'admin');
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      assert.deepEqual(await service.listDirs(), []);
      assert.equal(await service.createDir(), null);
    } finally {
      console.warn = warn;
    }
    assert.equal(readDirCalls, 0);
  });

  test('缺少 baseDir 时不访问文件系统', async () => {
    const service = createDeSessionService(null, 'admin');
    assert.deepEqual(await service.listDirs(), []);
    assert.equal(await service.createDir(), null);
    assert.equal(calls.length, 0);
    assert.equal(readDirCalls, 0);
  });
});
