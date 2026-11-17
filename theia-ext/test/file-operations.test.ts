/**
 * 文件浏览器文件操作的单元测试（真实文件系统）。
 *
 * 通过 node:fs 实现 FileOpsAdapter，在系统临时目录里跑真实落盘，
 * 覆盖新建 / 重命名 / 移动 / 删除 / 复制、路径越界、同名冲突与自动改名。
 */
import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    DirUsage,
    FileOpsAdapter,
    checkInsideRoot,
    copyEntries,
    createEntry,
    deleteEntries,
    importFromPath,
    isSameOrInside,
    moveEntries,
    nameOf,
    parentOf,
    renameEntry,
    resolveDropTarget,
    uniqueDest,
    validateEntryName
} from '../src/browser/dataforge/explorer/file-operations';

const exists = async (target: string): Promise<boolean> => {
    try {
        await fs.stat(target);
        return true;
    } catch {
        return false;
    }
};

async function measure(dir: string): Promise<DirUsage> {
    let bytes = 0;
    let files = 0;
    const walk = async (current: string): Promise<void> => {
        const entries = await fs.readdir(current, { withFileTypes: true });
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile()) {
                const stat = await fs.stat(full);
                bytes += stat.size;
                files += 1;
            }
        }
    };
    await walk(dir);
    return { bytes, files, truncated: false };
}

function nodeAdapter(): FileOpsAdapter {
    return {
        exists,
        async stat(target) {
            const stat = await fs.stat(target);
            return { name: path.basename(target), isDirectory: stat.isDirectory(), size: stat.size };
        },
        async writeFile(target, content) {
            await fs.writeFile(target, content);
        },
        async createFolder(target) {
            await fs.mkdir(target);
        },
        async move(from, to, overwrite) {
            if (!overwrite && await exists(to)) {
                throw new Error('EEXIST: 目标已存在');
            }
            await fs.rename(from, to);
        },
        async copy(from, to) {
            await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false });
        },
        async remove(target, recursive) {
            await fs.rm(target, { recursive, force: false });
        },
        measureDir: measure
    };
}

let sandbox: string;
let root: string;
let adapter: FileOpsAdapter;

beforeEach(async () => {
    sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'df-fsops-'));
    root = path.join(sandbox, 'workspace');
    await fs.mkdir(root);
    adapter = nodeAdapter();
});

afterEach(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
});

describe('路径与名称校验', () => {
    test('validateEntryName 拒绝空名、. / ..、斜杠、控制字符与超长名称', () => {
        assert.equal(validateEntryName('  '), '名称不能为空');
        assert.equal(validateEntryName('.'), '名称不能是 . 或 ..');
        assert.equal(validateEntryName('..'), '名称不能是 . 或 ..');
        assert.match(validateEntryName('a/b')!, /不能包含斜杠/);
        assert.match(validateEntryName('a\\b')!, /不能包含斜杠/);
        assert.match(validateEntryName('a\u0001b')!, /控制字符/);
        assert.match(validateEntryName('x'.repeat(201))!, /200/);
        assert.equal(validateEntryName('正常 名称.sql'), undefined);
    });

    test('checkInsideRoot 拒绝项目根之外的路径与空根', () => {
        assert.match(checkInsideRoot(undefined, root)!, /没有打开的项目工作区/);
        assert.match(checkInsideRoot(root, path.join(sandbox, 'outside'))!, /路径不在项目根内/);
        assert.equal(checkInsideRoot(root, root), undefined);
        assert.equal(checkInsideRoot(root, path.join(root, 'sub')), undefined);
    });

    test('路径工具函数与越界判断一致', () => {
        assert.equal(parentOf('/a/b/c.txt'), '/a/b');
        assert.equal(nameOf('/a/b/c.txt'), 'c.txt');
        assert.equal(isSameOrInside('/a/b', '/a'), true);
        assert.equal(isSameOrInside('/ab', '/a'), false);
    });

    test('resolveDropTarget：目录取自身、文件取父目录、空白处取当前目录', () => {
        assert.equal(resolveDropTarget('/repo/src', true, '/repo'), '/repo/src');
        assert.equal(resolveDropTarget('/repo/src/a.py', false, '/repo'), '/repo/src');
        assert.equal(resolveDropTarget(null, false, '/repo/docs'), '/repo/docs');
    });
});

describe('新建文件 / 文件夹', () => {
    test('新建文件真实落盘且内容为空', async () => {
        const result = await createEntry(adapter, {
            root, parentDir: path.join(root, 'src'), name: 'new.sql', kind: 'file'
        });
        // 父目录不存在时先拒绝
        assert.equal(result.ok, false);
        assert.match(result.error!, /父目录不存在/);

        await fs.mkdir(path.join(root, 'src'));
        const created = await createEntry(adapter, {
            root, parentDir: path.join(root, 'src'), name: 'new.sql', kind: 'file'
        });
        assert.equal(created.ok, true);
        assert.equal(created.path, path.join(root, 'src', 'new.sql'));
        assert.equal((await fs.stat(created.path!)).isFile(), true);
        assert.equal(await fs.readFile(created.path!, 'utf8'), '');
    });

    test('新建文件夹真实创建目录', async () => {
        const result = await createEntry(adapter, { root, parentDir: root, name: 'docs', kind: 'folder' });
        assert.equal(result.ok, true);
        assert.equal((await fs.stat(path.join(root, 'docs'))).isDirectory(), true);
    });

    test('同名已存在时拒绝且不覆盖原文件内容', async () => {
        await fs.writeFile(path.join(root, 'a.txt'), 'keep');
        const result = await createEntry(adapter, { root, parentDir: root, name: 'a.txt', kind: 'file' });
        assert.equal(result.ok, false);
        assert.match(result.error!, /已存在/);
        assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'keep');
    });

    test('项目根之外的父目录被拒绝', async () => {
        const outside = path.join(sandbox, 'outside');
        await fs.mkdir(outside);
        const result = await createEntry(adapter, { root, parentDir: outside, name: 'x.txt', kind: 'file' });
        assert.equal(result.ok, false);
        assert.match(result.error!, /路径不在项目根内/);
        assert.equal(await exists(path.join(outside, 'x.txt')), false);
    });

    test('非法名称被拒绝且不落盘', async () => {
        const result = await createEntry(adapter, { root, parentDir: root, name: 'a/b.txt', kind: 'file' });
        assert.equal(result.ok, false);
        assert.match(result.error!, /不能包含斜杠/);
        assert.equal(await exists(path.join(root, 'a')), false);
    });
});

describe('重命名', () => {
    test('重命名真实移动文件，旧路径消失、新路径可读', async () => {
        const file = path.join(root, 'old.sql');
        await fs.writeFile(file, 'select 1');
        const result = await renameEntry(adapter, { root, path: file, newName: 'new.sql' });
        assert.equal(result.ok, true);
        assert.equal(result.path, path.join(root, 'new.sql'));
        assert.equal(await exists(file), false);
        assert.equal(await fs.readFile(path.join(root, 'new.sql'), 'utf8'), 'select 1');
    });

    test('目标同名时拒绝，源文件保持原样', async () => {
        await fs.writeFile(path.join(root, 'a.txt'), 'a');
        await fs.writeFile(path.join(root, 'b.txt'), 'b');
        const result = await renameEntry(adapter, { root, path: path.join(root, 'a.txt'), newName: 'b.txt' });
        assert.equal(result.ok, false);
        assert.match(result.error!, /不会覆盖/);
        assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'a');
        assert.equal(await fs.readFile(path.join(root, 'b.txt'), 'utf8'), 'b');
    });

    test('名称未变化 / 项目根重命名 / 越界重命名均被拒绝', async () => {
        await fs.writeFile(path.join(root, 'a.txt'), 'a');
        const unchanged = await renameEntry(adapter, { root, path: path.join(root, 'a.txt'), newName: 'a.txt' });
        assert.equal(unchanged.ok, false);
        assert.match(unchanged.error!, /名称没有变化/);

        const rootRename = await renameEntry(adapter, { root, path: root, newName: 'renamed' });
        assert.equal(rootRename.ok, false);
        assert.match(rootRename.error!, /项目根目录不能重命名/);

        const outside = path.join(sandbox, 'outside.txt');
        await fs.writeFile(outside, 'x');
        const escaped = await renameEntry(adapter, { root, path: outside, newName: 'y.txt' });
        assert.equal(escaped.ok, false);
        assert.match(escaped.error!, /路径不在项目根内/);
    });
});

describe('删除', () => {
    test('删除文件与递归删除非空目录', async () => {
        const file = path.join(root, 'a.txt');
        await fs.writeFile(file, 'a');
        const dir = path.join(root, 'nested');
        await fs.mkdir(path.join(dir, 'deep'), { recursive: true });
        await fs.writeFile(path.join(dir, 'deep', 'x.txt'), 'x');

        const result = await deleteEntries(adapter, { root, paths: [file, dir] });
        assert.equal(result.ok, true);
        assert.equal(await exists(file), false);
        assert.equal(await exists(dir), false);
    });

    test('拒绝删除项目根，且不删除任何内容', async () => {
        const file = path.join(root, 'a.txt');
        await fs.writeFile(file, 'a');
        const result = await deleteEntries(adapter, { root, paths: [root] });
        assert.equal(result.ok, false);
        assert.match(result.error!, /不能删除项目根目录/);
        assert.equal(await exists(file), true);
    });

    test('部分删除失败时返回失败明细，成功的项已删除', async () => {
        const file = path.join(root, 'a.txt');
        await fs.writeFile(file, 'a');
        const missing = path.join(root, 'missing.txt');
        const result = await deleteEntries(adapter, { root, paths: [file, missing] });
        assert.equal(result.ok, false);
        assert.match(result.error!, /部分删除失败/);
        assert.match(result.error!, /missing\.txt/);
        assert.equal(await exists(file), false);
    });

    test('空选择被拒绝', async () => {
        const result = await deleteEntries(adapter, { root, paths: [] });
        assert.equal(result.ok, false);
        assert.match(result.error!, /没有选中/);
    });
});

describe('移动', () => {
    test('批量移动到目标目录，磁盘结构一致', async () => {
        const target = path.join(root, 'target');
        await fs.mkdir(target);
        await fs.writeFile(path.join(root, 'a.txt'), 'a');
        await fs.writeFile(path.join(root, 'b.sql'), 'b');
        const result = await moveEntries(adapter, {
            root,
            paths: [path.join(root, 'a.txt'), path.join(root, 'b.sql')],
            targetDir: target
        });
        assert.equal(result.ok, true);
        assert.equal(result.moves?.length, 2);
        assert.equal(await exists(path.join(root, 'a.txt')), false);
        assert.equal(await exists(path.join(root, 'b.sql')), false);
        assert.equal(await fs.readFile(path.join(target, 'a.txt'), 'utf8'), 'a');
        assert.equal(await fs.readFile(path.join(target, 'b.sql'), 'utf8'), 'b');
    });

    test('目标存在同名项时整体不执行（原子预检）', async () => {
        const target = path.join(root, 'target');
        await fs.mkdir(target);
        await fs.writeFile(path.join(root, 'a.txt'), 'a');
        await fs.writeFile(path.join(root, 'b.txt'), 'b');
        await fs.writeFile(path.join(target, 'b.txt'), 'existing');
        const result = await moveEntries(adapter, {
            root,
            paths: [path.join(root, 'a.txt'), path.join(root, 'b.txt')],
            targetDir: target
        });
        assert.equal(result.ok, false);
        assert.match(result.error!, /移动未执行/);
        assert.equal(await exists(path.join(root, 'a.txt')), true);
        assert.equal(await exists(path.join(target, 'a.txt')), false);
        assert.equal(await fs.readFile(path.join(target, 'b.txt'), 'utf8'), 'existing');
    });

    test('不能把目录移动到自身或子目录，不能移动项目根', async () => {
        const dir = path.join(root, 'dir');
        await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
        const inside = await moveEntries(adapter, { root, paths: [dir], targetDir: path.join(dir, 'sub') });
        assert.equal(inside.ok, false);
        assert.match(inside.error!, /自身或其子目录/);

        const rootMove = await moveEntries(adapter, { root, paths: [root], targetDir: dir });
        assert.equal(rootMove.ok, false);
        assert.match(rootMove.error!, /不能移动项目根目录/);
    });

    test('已位于目标目录时提示且不产生移动', async () => {
        const file = path.join(root, 'a.txt');
        await fs.writeFile(file, 'a');
        const result = await moveEntries(adapter, { root, paths: [file], targetDir: root });
        assert.equal(result.ok, false);
        assert.match(result.error!, /已位于目标目录/);
        assert.equal(await exists(file), true);
    });

    test('目标目录不存在时拒绝', async () => {
        await fs.writeFile(path.join(root, 'a.txt'), 'a');
        const result = await moveEntries(adapter, {
            root, paths: [path.join(root, 'a.txt')], targetDir: path.join(root, 'nope')
        });
        assert.equal(result.ok, false);
        assert.match(result.error!, /目标目录不存在/);
    });
});

describe('复制与自动改名', () => {
    test('同名复制自动追加序号并保留扩展名', async () => {
        const target = path.join(root, 'target');
        await fs.mkdir(target);
        await fs.writeFile(path.join(root, 'a.sql'), 'select 1');
        await fs.writeFile(path.join(target, 'a.sql'), 'existing');
        const result = await copyEntries(adapter, {
            root, paths: [path.join(root, 'a.sql')], targetDir: target
        });
        assert.equal(result.ok, true);
        assert.match(result.message!, /自动改名/);
        assert.equal(await fs.readFile(path.join(target, 'a.sql'), 'utf8'), 'existing');
        assert.equal(await fs.readFile(path.join(target, 'a (1).sql'), 'utf8'), 'select 1');
    });

    test('复制目录递归落盘，目录名冲突时整体追加序号', async () => {
        const src = path.join(root, 'pkg');
        await fs.mkdir(path.join(src, 'inner'), { recursive: true });
        await fs.writeFile(path.join(src, 'inner', 'x.py'), 'print(1)');
        const target = path.join(root, 'target');
        await fs.mkdir(target);

        const first = await copyEntries(adapter, { root, paths: [src], targetDir: target });
        assert.equal(first.ok, true);
        assert.equal(await fs.readFile(path.join(target, 'pkg', 'inner', 'x.py'), 'utf8'), 'print(1)');

        const second = await copyEntries(adapter, { root, paths: [src], targetDir: target });
        assert.equal(second.ok, true);
        assert.equal(await exists(path.join(target, 'pkg (1)', 'inner', 'x.py')), true);
    });

    test('复制到自身或子目录被拒绝', async () => {
        const dir = path.join(root, 'dir');
        await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
        const result = await copyEntries(adapter, { root, paths: [dir], targetDir: path.join(dir, 'sub') });
        assert.equal(result.ok, false);
        assert.match(result.error!, /自身或其子目录/);
    });

    test('uniqueDest 依次生成 name (1)、name (2)', async () => {
        await fs.writeFile(path.join(root, 'a.txt'), '');
        await fs.writeFile(path.join(root, 'a (1).txt'), '');
        const next = await uniqueDest(adapter, root, 'a.txt', false);
        assert.equal(next, path.join(root, 'a (2).txt'));
    });
});

describe('从系统拖入（真实路径）', () => {
    test('外部文件复制进工作空间，内容一致', async () => {
        const outside = path.join(sandbox, 'outside');
        await fs.mkdir(outside);
        const source = path.join(outside, 'data.csv');
        await fs.writeFile(source, 'id,name\n1,a\n');
        const result = await importFromPath(adapter, { root, sourcePath: source, targetDir: root });
        assert.equal(result.ok, true);
        assert.equal(result.path, path.join(root, 'data.csv'));
        assert.equal(await fs.readFile(path.join(root, 'data.csv'), 'utf8'), 'id,name\n1,a\n');
        // 源文件保持不动（导入是复制，不是剪切）
        assert.equal(await exists(source), true);
    });

    test('同名文件自动改名并回报 renamedTo', async () => {
        const outside = path.join(sandbox, 'outside');
        await fs.mkdir(outside);
        const source = path.join(outside, 'data.csv');
        await fs.writeFile(source, 'new');
        await fs.writeFile(path.join(root, 'data.csv'), 'old');
        const result = await importFromPath(adapter, { root, sourcePath: source, targetDir: root });
        assert.equal(result.ok, true);
        assert.equal(result.renamedTo, 'data (1).csv');
        assert.equal(await fs.readFile(path.join(root, 'data (1).csv'), 'utf8'), 'new');
        assert.equal(await fs.readFile(path.join(root, 'data.csv'), 'utf8'), 'old');
    });

    test('外部目录递归导入，保留嵌套结构', async () => {
        const outside = path.join(sandbox, 'outside', 'pkg');
        await fs.mkdir(path.join(outside, 'sub'), { recursive: true });
        await fs.writeFile(path.join(outside, 'sub', 'x.sql'), 'select 1');
        const result = await importFromPath(adapter, { root, sourcePath: outside, targetDir: root });
        assert.equal(result.ok, true);
        assert.equal(result.path, path.join(root, 'pkg'));
        assert.equal(await fs.readFile(path.join(root, 'pkg', 'sub', 'x.sql'), 'utf8'), 'select 1');
    });

    test('目录拖入自身/子目录被拒绝', async () => {
        const dir = path.join(root, 'pkg');
        await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
        const intoSelf = await importFromPath(adapter, { root, sourcePath: dir, targetDir: dir });
        assert.equal(intoSelf.ok, false);
        assert.match(intoSelf.error!, /不能把文件夹导入到它自己/);
        const intoChild = await importFromPath(adapter, { root, sourcePath: dir, targetDir: path.join(dir, 'sub') });
        assert.equal(intoChild.ok, false);
        assert.match(intoChild.error!, /不能把文件夹导入到它自己/);
    });

    test('单文件超过大小上限时拒绝且不落盘', async () => {
        const outside = path.join(sandbox, 'outside');
        await fs.mkdir(outside);
        const source = path.join(outside, 'big.bin');
        await fs.writeFile(source, '0123456789');
        const result = await importFromPath(adapter, {
            root,
            sourcePath: source,
            targetDir: root,
            limits: { maxFileBytes: 5, maxTotalBytes: 100, maxEntries: 10 }
        });
        assert.equal(result.ok, false);
        assert.match(result.error!, /文件大小超过/);
        assert.equal(await exists(path.join(root, 'big.bin')), false);
    });

    test('目录总量 / 条目数超过上限时拒绝', async () => {
        const outside = path.join(sandbox, 'outside');
        await fs.mkdir(outside);
        await fs.writeFile(path.join(outside, 'a.txt'), '1234567890');
        await fs.writeFile(path.join(outside, 'b.txt'), '1234567890');

        const tooBig = await importFromPath(adapter, {
            root,
            sourcePath: outside,
            targetDir: root,
            limits: { maxFileBytes: 1024, maxTotalBytes: 5, maxEntries: 10 }
        });
        assert.equal(tooBig.ok, false);
        assert.match(tooBig.error!, /目录大小超过/);

        const tooMany = await importFromPath(adapter, {
            root,
            sourcePath: outside,
            targetDir: root,
            limits: { maxFileBytes: 1024, maxTotalBytes: 1024, maxEntries: 1 }
        });
        assert.equal(tooMany.ok, false);
        assert.match(tooMany.error!, /文件数超过/);
    });

    test('目标目录不存在 / 不在项目根 / 源路径不存在时给出可见错误', async () => {
        const outside = path.join(sandbox, 'outside');
        await fs.mkdir(outside);
        const source = path.join(outside, 'a.txt');
        await fs.writeFile(source, 'a');

        const noTarget = await importFromPath(adapter, { root, sourcePath: source, targetDir: path.join(root, 'nope') });
        assert.equal(noTarget.ok, false);
        assert.match(noTarget.error!, /目标目录不存在/);

        const escaped = await importFromPath(adapter, { root, sourcePath: source, targetDir: outside });
        assert.equal(escaped.ok, false);
        assert.match(escaped.error!, /路径不在项目根内/);

        const missing = await importFromPath(adapter, {
            root, sourcePath: path.join(outside, 'missing.txt'), targetDir: root
        });
        assert.equal(missing.ok, false);
        assert.match(missing.error!, /无法读取拖入项/);
    });
});
