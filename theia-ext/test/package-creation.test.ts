/**
 * Java / Scala 包创建的单测（真实文件系统）。
 *
 * 覆盖：源码根识别、包前缀拼接、完整包名去重、java/scala 源码根切换、
 * 非源码目录的退化路径、包名校验与真实落盘（含已存在的情况）。
 */
import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    PackageFs,
    createPackage,
    packagePrefixOf,
    parsePackageInput,
    planPackage,
    sourceRootOf,
    switchSourceLanguage,
    validatePackageSegments
} from '../src/browser/dataforge/explorer/package-creation';

const dirFs: PackageFs = {
    async exists(target) {
        try {
            const stat = await fs.stat(target);
            return stat.isDirectory();
        } catch {
            return false;
        }
    },
    async createFolder(target) {
        await fs.mkdir(target, { recursive: true });
    }
};

let tmpRoot: string;
let projectRoot: string;

beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dataforge-package-'));
    projectRoot = path.join(tmpRoot, 'demo-project');
    for (const dir of [
        'spark-app/src/main/java',
        'spark-app/src/main/scala',
        'flink-app/src/main/java',
        'flink-app/src/main/scala',
        'sqls/ods'
    ]) {
        await fs.mkdir(path.join(projectRoot, dir), { recursive: true });
    }
});

afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('源码根识别', () => {
    test('从深层目录向上找到 scala 源码根，并带出应用目录名', () => {
        const anchor = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods');
        assert.deepEqual(sourceRootOf(anchor), {
            path: path.join(projectRoot, 'spark-app/src/main/scala'),
            language: 'scala',
            app: 'spark-app'
        });
    });

    test('不在 src/main 下时没有源码根', () => {
        assert.equal(sourceRootOf(path.join(projectRoot, 'sqls/ods')), undefined);
        assert.equal(sourceRootOf(projectRoot), undefined);
    });

    test('包前缀是目录相对源码根的分段', () => {
        const sourceRoot = path.join(projectRoot, 'spark-app/src/main/java');
        assert.deepEqual(packagePrefixOf(path.join(sourceRoot, 'com/dataforge/ods'), sourceRoot), ['com', 'dataforge', 'ods']);
        assert.deepEqual(packagePrefixOf(sourceRoot, sourceRoot), []);
        assert.deepEqual(packagePrefixOf(path.join(projectRoot, 'sqls'), sourceRoot), []);
    });

    test('java ⇄ scala 源码根切换保持同一应用', () => {
        assert.equal(
            switchSourceLanguage(path.join(projectRoot, 'spark-app/src/main/java'), 'scala'),
            path.join(projectRoot, 'spark-app/src/main/scala')
        );
        assert.equal(
            switchSourceLanguage(path.join(projectRoot, 'flink-app/src/main/scala'), 'java'),
            path.join(projectRoot, 'flink-app/src/main/java')
        );
    });
});

describe('包名解析与校验', () => {
    test('点号与斜杠输入都解析为分段', () => {
        assert.deepEqual(parsePackageInput('com.dataforge.ods.job'), ['com', 'dataforge', 'ods', 'job']);
        assert.deepEqual(parsePackageInput('com/dataforge/ods'), ['com', 'dataforge', 'ods']);
        assert.deepEqual(parsePackageInput('  com.dataforge.ods.  '), ['com', 'dataforge', 'ods']);
    });

    test('非法分段逐条拒绝', () => {
        assert.equal(validatePackageSegments(['com', 'dataforge', 'ods']), undefined);
        assert.match(validatePackageSegments([]) ?? '', /请输入包名/);
        assert.match(validatePackageSegments(['com', '', 'ods']) ?? '', /空段/);
        assert.match(validatePackageSegments(['com', '1ods']) ?? '', /不是合法标识符/);
        assert.match(validatePackageSegments(['com', 'ods-job']) ?? '', /不是合法标识符/);
        assert.match(validatePackageSegments(['com', 'class']) ?? '', /关键字/);
    });
});

describe('包目录规划', () => {
    test('在 scala 包目录下输入子包：追加到当前包前缀', () => {
        const anchor = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods');
        const planned = planPackage({ rootPath: projectRoot, anchorDir: anchor, language: 'scala', input: 'job' });
        assert.ok(planned.ok);
        assert.equal(planned.plan.packageName, 'com.dataforge.ods.job');
        assert.equal(planned.plan.dirPath, path.join(anchor, 'job'));
        assert.equal(planned.plan.sourceRoot, path.join(projectRoot, 'spark-app/src/main/scala'));
    });

    test('直接输入完整包名时不重复拼接前缀', () => {
        const anchor = path.join(projectRoot, 'spark-app/src/main/java/com/dataforge/ods');
        const planned = planPackage({
            rootPath: projectRoot,
            anchorDir: anchor,
            language: 'java',
            input: 'com.dataforge.ods.job'
        });
        assert.ok(planned.ok);
        assert.equal(planned.plan.packageName, 'com.dataforge.ods.job');
        assert.equal(planned.plan.dirPath, path.join(projectRoot, 'spark-app/src/main/java/com/dataforge/ods/job'));
    });

    test('子包输入按当前包追加；与当前包同根的完整包名按绝对路径落盘', () => {
        const anchor = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods');

        const child = planPackage({ rootPath: projectRoot, anchorDir: anchor, language: 'scala', input: 'dwd.job' });
        assert.ok(child.ok);
        assert.equal(child.plan.packageName, 'com.dataforge.ods.dwd.job');
        assert.equal(child.plan.dirPath, path.join(anchor, 'dwd/job'));

        const sibling = planPackage({
            rootPath: projectRoot,
            anchorDir: anchor,
            language: 'scala',
            input: 'com.dataforge.dwd.job'
        });
        assert.ok(sibling.ok);
        assert.equal(sibling.plan.packageName, 'com.dataforge.dwd.job');
        assert.equal(
            sibling.plan.dirPath,
            path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/dwd/job')
        );

        // 大小写沿用在盘上已有的目录，不在大小写敏感的文件系统上建出重复包
        const casing = planPackage({ rootPath: projectRoot, anchorDir: anchor, language: 'scala', input: 'COM.DataForge.Ods.job' });
        assert.ok(casing.ok);
        assert.equal(casing.plan.dirPath, path.join(anchor, 'job'));
    });

    test('在 java 目录里新建 Scala 包：落到同级 scala 源码根，包前缀不变', () => {        const anchor = path.join(projectRoot, 'spark-app/src/main/java/com/dataforge/ods');
        const planned = planPackage({ rootPath: projectRoot, anchorDir: anchor, language: 'scala', input: 'job' });
        assert.ok(planned.ok);
        assert.equal(
            planned.plan.dirPath,
            path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods/job')
        );
        assert.equal(planned.plan.packageName, 'com.dataforge.ods.job');
    });

    test('右键目录不在源码根下：退化到所在应用的 src/main/<语言>', () => {
        const anchor = path.join(projectRoot, 'flink-app');
        const planned = planPackage({ rootPath: projectRoot, anchorDir: anchor, language: 'java', input: 'com.demo.etl' });
        assert.ok(planned.ok);
        assert.equal(
            planned.plan.dirPath,
            path.join(projectRoot, 'flink-app/src/main/java/com/demo/etl')
        );
    });

    test('完全在代码区外：退化到项目默认的 spark-app 源码根', () => {
        const anchor = path.join(projectRoot, 'sqls/ods');
        const planned = planPackage({ rootPath: projectRoot, anchorDir: anchor, language: 'scala', input: 'com.demo.job' });
        assert.ok(planned.ok);
        assert.equal(
            planned.plan.dirPath,
            path.join(projectRoot, 'spark-app/src/main/scala/com/demo/job')
        );
    });

    test('当前包下不输入子包、或包名非法时给出原因', () => {
        const anchor = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods');
        const empty = planPackage({ rootPath: projectRoot, anchorDir: anchor, language: 'scala', input: 'com.dataforge.ods' });
        assert.equal(empty.ok, false);
        assert.match((empty as { error: string }).error, /子包名/);

        const invalid = planPackage({ rootPath: projectRoot, anchorDir: anchor, language: 'scala', input: '9bad' });
        assert.equal(invalid.ok, false);
        assert.match((invalid as { error: string }).error, /不是合法标识符/);

        const noRoot = planPackage({ rootPath: '', anchorDir: anchor, language: 'scala', input: 'job' });
        assert.equal(noRoot.ok, false);
    });
});

describe('创建包目录', () => {
    test('逐级落盘并返回完整包名', async () => {
        const anchor = path.join(projectRoot, 'spark-app/src/main/scala/com/dataforge/ods');
        const result = await createPackage(dirFs, {
            rootPath: projectRoot,
            anchorDir: anchor,
            language: 'scala',
            input: 'night.job'
        });
        assert.ok(result.ok, result.error);
        assert.equal(result.packageName, 'com.dataforge.ods.night.job');
        assert.equal(result.existed, undefined);
        const stat = await fs.stat(path.join(anchor, 'night/job'));
        assert.ok(stat.isDirectory());
    });

    test('包目录已存在时按成功返回并标记 existed', async () => {
        const anchor = path.join(projectRoot, 'spark-app/src/main/java');
        const options = { rootPath: projectRoot, anchorDir: anchor, language: 'java' as const, input: 'com.demo.etl' };
        const first = await createPackage(dirFs, options);
        assert.ok(first.ok);
        const second = await createPackage(dirFs, options);
        assert.ok(second.ok);
        assert.equal(second.existed, true);
        assert.equal(second.path, first.path);
    });

    test('包名非法时不落盘', async () => {
        const anchor = path.join(projectRoot, 'spark-app/src/main/java');
        const result = await createPackage(dirFs, {
            rootPath: projectRoot,
            anchorDir: anchor,
            language: 'java',
            input: 'com..demo'
        });
        assert.equal(result.ok, false);
        assert.equal(await dirFs.exists(path.join(anchor, 'com')), false);
    });
});
