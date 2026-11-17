/**
 * SPARK 节点 / JAR 资源路径 / 血缘参数的单测（纯逻辑）。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    applyCompiledJar,
    applySparkAppName,
    buildResourceDir,
    buildResourceFullName,
    buildUploadFileName,
    dirPathOf,
    extractSourcePackage,
    isCompilableFile,
    sparkProgramType
} from '../src/browser/dataforge/schedule/spark-jar';
import {
    applyLineageToOthers,
    buildOpenLineageArgs,
    extractLineageParams,
    shouldInjectLineage
} from '../src/browser/dataforge/schedule/lineage';
import { buildTaskNode } from '../src/browser/dataforge/schedule/task-node';

describe('哪些文件需要编译上传 JAR', () => {
    test('SPARK 任务只编译 java/scala；SQL/PYTHON/SHELL 不编译', () => {
        assert.equal(isCompilableFile('a.scala', 'SPARK'), true);
        assert.equal(isCompilableFile('A.Java', 'SPARK'), true);
        assert.equal(isCompilableFile('a.sql', 'SPARK'), false);
        assert.equal(isCompilableFile('a.py', 'SPARK'), false);
        assert.equal(isCompilableFile('a.scala', 'SQL'), false);
        assert.equal(isCompilableFile('a.java', 'SHELL'), false);
        assert.equal(isCompilableFile('a.scala', undefined), false);
    });

    test('源码 package 提取（Java 分号与 Scala 无分号均支持）', () => {
        assert.equal(extractSourcePackage('package a.b.c;\npublic class X {}'), 'a.b.c');
        assert.equal(extractSourcePackage('package a.b\nobject X'), 'a.b');
        assert.equal(extractSourcePackage('public class X {}'), '');
    });
});

describe('资源中心目录 / 文件名 / mainJar 路径', () => {
    test('目录层级与上传文件名与原项目一致', () => {
        assert.equal(dirPathOf('/repo/test_project/olist/code/ods/SimulateTest.scala', '/repo'), 'test_project/olist/code/ods');
        assert.equal(dirPathOf('/repo/A.java', '/repo'), '');
        const date = new Date(2026, 10, 17, 9, 8, 7);
        assert.equal(buildUploadFileName('SimulateTest.scala', date), 'SimulateTest_20261117090807.jar');
        assert.equal(buildUploadFileName('noext', date), 'noext_20261117090807.jar');
    });

    test('mainJar 回填为 {baseDir}/{项目}/{目录}/{文件}', () => {
        const base = '/tmp/dolphinscheduler/default/resources';
        assert.equal(buildResourceDir('olist', 'test_project/olist/code/ods'), '/olist/test_project/olist/code/ods');
        assert.equal(buildResourceDir(undefined, 'a/b'), '/a/b');
        assert.equal(
            buildResourceFullName(base, 'olist', 'test_project/olist/code/ods', 'SimulateTest_1.jar'),
            '/tmp/dolphinscheduler/default/resources/olist/test_project/olist/code/ods/SimulateTest_1.jar'
        );
        assert.equal(buildResourceFullName('/base/', undefined, '', 'a.jar'), '/base/a.jar');
    });

    test('扩展名 → 程序类型', () => {
        assert.equal(sparkProgramType('java'), 'JAVA');
        assert.equal(sparkProgramType('scala'), 'SCALA');
        assert.equal(sparkProgramType('py'), 'PYTHON');
        assert.equal(sparkProgramType('sql'), 'SQL');
    });
});

describe('SPARK 节点参数回填', () => {
    test('buildTaskNode 生成 SPARK 节点：rawScript、programType、client 模式', () => {
        const node = buildTaskNode({
            path: '/repo/test_project/olist/code/ods/SimulateTest.scala',
            relativePath: 'test_project/olist/code/ods/SimulateTest.scala',
            name: 'SimulateTest.scala',
            ext: 'scala',
            size: 100,
            taskType: 'SPARK'
        }, '/*\n * @引擎: SPARK\n */\nobject SimulateTest {}\n', 0, {
            workerGroup: 'default',
            environmentCode: -1,
            description: 'd'
        });
        const params = JSON.parse(node.taskParams);
        assert.equal(node.taskType, 'SPARK');
        assert.equal(params.programType, 'SCALA');
        assert.equal(params.deployMode, 'client');
        assert.equal(params.master, '');
        assert.equal(params.namespace, undefined);
        assert.equal(params.yarnQueue, 'default');
        assert.equal(params.driverMemory, '512M');
        assert.match(params.rawScript, /object SimulateTest/);
        assert.ok(!params.rawScript.includes('@引擎'), '代码头不应进入脚本正文');
    });

    test('applyCompiledJar 写入 mainJar / mainClass / programType', () => {
        const json = applyCompiledJar(JSON.stringify({ rawScript: 'x' }), {
            resourcePath: '/tmp/dolphinscheduler/default/resources/olist/a/Hi_1.jar',
            ext: 'java',
            mainClass: 'demo.Hi'
        });
        const params = JSON.parse(json);
        assert.equal(params.mainJar, '/tmp/dolphinscheduler/default/resources/olist/a/Hi_1.jar');
        assert.equal(params.mainClass, 'demo.Hi');
        assert.equal(params.programType, 'JAVA');
        assert.equal(params.rawScript, 'x');
    });

    test('appName = 开发项目编码.最终工作流名.任务名', () => {
        const json = applySparkAppName(JSON.stringify({ mainJar: '/x.jar' }), {
            projectCode: 'test_project',
            workflowName: 'olist_code_ods_test',
            taskName: 'SimulateTest'
        });
        assert.equal(JSON.parse(json).appName, 'test_project.olist_code_ods_test.SimulateTest');
    });

    test('非法 taskParams 字符串回退为空对象后仍能回填', () => {
        const parsed = JSON.parse(applySparkAppName('not-json', { workflowName: 'w', taskName: 't' }));
        assert.equal(parsed.appName, 'w.t');
    });
});

describe('OpenLineage 血缘注入', () => {
    test('仅生产环境注入（硬闸门）', () => {
        assert.equal(shouldInjectLineage('prod'), true);
        assert.equal(shouldInjectLineage('gray'), false);
        assert.equal(shouldInjectLineage('test'), false);
        assert.deepEqual(buildOpenLineageArgs({ env: 'test', projectCode: 'p' }), []);
        assert.deepEqual(buildOpenLineageArgs({ env: 'gray', projectCode: 'p' }), []);
    });

    test('生产环境参数包含 listener / transport / namespace', () => {
        const args = buildOpenLineageArgs({
            env: 'prod',
            projectCode: 'test_project',
            globalTransportUrl: 'http://marquez:5000'
        });
        assert.ok(args.includes('--conf spark.extraListeners=io.openlineage.spark.agent.OpenLineageSparkListener'));
        assert.ok(args.includes('--conf spark.openlineage.transport.type=http'));
        assert.ok(args.includes('--conf spark.openlineage.transport.url=http://marquez:5000'));
        assert.ok(args.includes('--conf spark.openlineage.namespace=test_project'));
    });

    test('文件级关闭 / 非 SPARK 任务不注入', () => {
        assert.deepEqual(buildOpenLineageArgs({
            env: 'prod',
            projectCode: 'p',
            fileLineage: { 'lineage.enabled': 'false' }
        }), []);
        assert.deepEqual(buildOpenLineageArgs({
            env: 'prod',
            projectCode: 'p',
            taskTypeSupportsLineage: false
        }), []);
    });

    test('文件级 transport/namespace 覆盖全局值', () => {
        const params = extractLineageParams([
            { key: 'lineage.transportUrl', value: 'http://file:5000' },
            { key: 'lineage.namespace', value: 'file-ns' },
            { key: 'other', value: 'x' }
        ]);
        const args = buildOpenLineageArgs({
            env: 'prod',
            projectCode: 'proj',
            globalTransportUrl: 'http://global:5000',
            fileLineage: params
        });
        assert.ok(args.includes('--conf spark.openlineage.transport.url=http://file:5000'));
        assert.ok(args.includes('--conf spark.openlineage.namespace=file-ns'));
    });

    test('others 追加不覆盖已有内容；空参数不改写', () => {
        const appended = JSON.parse(applyLineageToOthers(
            JSON.stringify({ others: '--jars /a.jar' }),
            ['--conf a=1', '--conf b=2']
        ));
        assert.equal(appended.others, '--jars /a.jar --conf a=1 --conf b=2');

        const untouched = JSON.parse(applyLineageToOthers(JSON.stringify({ others: '' }), []));
        assert.equal(untouched.others, '');
    });
});
