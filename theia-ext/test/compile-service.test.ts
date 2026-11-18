/**
 * Maven 编译链单测：
 * - 项目内依赖解析（显式 import / 同包 / 通配 / 资源 / 缺失项）
 * - 真实 `mvn package` 产出薄 jar，并断言 jar 内容（含入口/依赖类与资源，不含 Spark 等第三方类）
 * - 缺失依赖时返回真实 Maven 错误与缺失清单
 */
import { after, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { compileJavaScala, extractClassName, extractPackageName } from '../src/node/compile-service';
import { resolveSourceClosure } from '../src/node/source-dependency-resolver';
import { buildPomXml, parsePomDependencies, resolveMavenBinary } from '../src/node/maven-build';

const roots: string[] = [];

async function tempRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-maven-test-'));
  roots.push(dir);
  return dir;
}

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

/** 造一个跨包依赖的项目（依赖包不是 utils） */
async function createProject(): Promise<{ root: string; entry: string }> {
  const root = path.join(await tempRoot(), 'src');
  const entry = path.join(root, 'demo', 'app', 'Main.java');
  await write(
    entry,
    [
      'package demo.app;',
      '',
      'import demo.lib.Util;',
      'import demo.util.*;',
      '',
      'public class Main {',
      '    public static void main(String[] args) {',
      '        System.out.println(Util.greet() + new Helper().id() + new Used().name());',
      '        System.out.println("config/app.properties");',
      '    }',
      '}'
    ].join('\n')
  );
  // 同包、无 import 的引用
  await write(
    path.join(root, 'demo', 'app', 'Helper.java'),
    ['package demo.app;', '', 'public class Helper {', '    public String id() { return "helper"; }', '}'].join('\n')
  );
  // 显式 import 的跨包依赖
  await write(
    path.join(root, 'demo', 'lib', 'Util.java'),
    ['package demo.lib;', '', 'public class Util {', '    public static String greet() { return "hello-util"; }', '}'].join('\n')
  );
  // 通配 import 命中的类
  await write(
    path.join(root, 'demo', 'util', 'Used.java'),
    ['package demo.util;', '', 'public class Used {', '    public String name() { return "used"; }', '}'].join('\n')
  );
  // 通配目录里未被引用的类，不应被拷贝
  await write(
    path.join(root, 'demo', 'util', 'Unused.java'),
    ['package demo.util;', '', 'public class Unused {', '    public String nope() { return "unused"; }', '}'].join('\n')
  );
  await write(path.join(root, 'config', 'app.properties'), 'mode=test\n');
  return { root, entry };
}

after(async () => {
  await Promise.all(roots.map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe('源码解析基础', () => {
  test('package / class 解析', () => {
    assert.equal(extractPackageName('package a.b.c;\npublic class X {}'), 'a.b.c');
    assert.equal(extractClassName('public final class JavaApp {}', 'java'), 'JavaApp');
    assert.equal(extractClassName('object ScalaApp {}', 'scala'), 'ScalaApp');
  });
});

describe('项目内依赖解析', () => {
  test('递归收集显式 import / 同包 / 通配命中类与资源，跳过未引用类', async () => {
    const { root, entry } = await createProject();
    const resolved = await resolveSourceClosure({ entryPath: entry, projectRoot: root });
    const names = resolved.files.map(file => path.relative(root, file)).sort();
    assert.deepEqual(names, ['demo/app/Helper.java', 'demo/app/Main.java', 'demo/lib/Util.java', 'demo/util/Used.java']);
    assert.ok(!resolved.files.some(file => file.endsWith('Unused.java')), '未被引用的类不应拷贝');
    assert.deepEqual(resolved.missing, []);
    assert.ok(resolved.resources.some(file => file.endsWith(path.join('config', 'app.properties'))));
    assert.deepEqual(resolved.wildcardPackages, ['demo.util']);
  });

  test('解析不到的 import 进入 missing，不静默忽略', async () => {
    const { root, entry } = await createProject();
    const broken = path.join(root, 'demo', 'app', 'Broken.java');
    await write(broken, 'package demo.app;\nimport demo.notexist.Nope;\npublic class Broken { Nope n; }\n');
    const resolved = await resolveSourceClosure({ entryPath: broken, projectRoot: root });
    assert.deepEqual(resolved.missing, ['import demo.notexist.Nope']);
  });

  test('外部依赖前缀（Spark/JDK）不算缺失', async () => {
    const root = path.join(await tempRoot(), 'src');
    const entry = path.join(root, 'demo', 'Ext.java');
    await write(
      entry,
      'package demo;\nimport org.apache.spark.sql.SparkSession;\nimport java.util.List;\npublic class Ext { List<String> l; SparkSession s; }\n'
    );
    const resolved = await resolveSourceClosure({ entryPath: entry, projectRoot: root });
    assert.deepEqual(resolved.missing, []);
  });
});

describe('pom 生成（薄 jar 语义）', () => {
  test('Spark 依赖为 provided，且不引入 shade/assembly', () => {
    const pom = buildPomXml({
      artifactId: 'demo',
      mainClass: 'demo.app.Main',
      codeType: 'java',
      framework: 'spark'
    });
    assert.match(pom, /<artifactId>spark-core_2\.12<\/artifactId>[\s\S]*?<scope>provided<\/scope>/);
    assert.match(pom, /<artifactId>spark-sql_2\.12<\/artifactId>[\s\S]*?<scope>provided<\/scope>/);
    assert.ok(!/shade|assembly/i.test(pom), '不应出现 shade/assembly');
    assert.match(pom, /<mainClass>demo\.app\.Main<\/mainClass>/);
    assert.match(pom, /<release>17<\/release>/);
  });

  test('fat jar：引入 shade，把 app pom 的第三方依赖打进 jar，框架依赖仍 provided', () => {
    const pom = buildPomXml({
      artifactId: 'demo',
      mainClass: 'demo.app.Main',
      codeType: 'java',
      frameworks: ['spark'],
      packageType: 'fat',
      extraDependencies: [{ groupId: 'com.acme', artifactId: 'acme-lib', version: '1.2.3', scope: 'compile' }]
    });
    assert.match(pom, /<artifactId>maven-shade-plugin<\/artifactId>/);
    assert.match(pom, /<artifactId>acme-lib<\/artifactId>[\s\S]*?<version>1\.2\.3<\/version>/);
    // Spark 本体不打进 fat jar
    assert.match(pom, /<artifactId>spark-core_2\.12<\/artifactId>[\s\S]*?<scope>provided<\/scope>/);
    assert.match(pom, /<transformer implementation="org\.apache\.maven\.plugins\.shade\.resource\.ManifestResourceTransformer">/);
  });

  test('app pom 解析：跳过 dependencyManagement / provided / test / 属性版本', () => {
    const deps = parsePomDependencies(`<project>
      <dependencyManagement><dependencies>
        <dependency><groupId>managed</groupId><artifactId>only-version</artifactId><version>9</version></dependency>
      </dependencies></dependencyManagement>
      <dependencies>
        <dependency><groupId>com.acme</groupId><artifactId>keep</artifactId><version>1.0</version></dependency>
        <dependency><groupId>com.acme</groupId><artifactId>provided-lib</artifactId><version>1.0</version><scope>provided</scope></dependency>
        <dependency><groupId>com.acme</groupId><artifactId>test-lib</artifactId><version>1.0</version><scope>test</scope></dependency>
        <dependency><groupId>com.acme</groupId><artifactId>prop-lib</artifactId><version>\${acme.version}</version></dependency>
      </dependencies>
    </project>`);
    assert.deepEqual(deps, [{ groupId: 'com.acme', artifactId: 'keep', version: '1.0', scope: 'compile' }]);
  });

  test('app pom 解析：${...} 属性展开（artifactId 与 version 都支持）', () => {
    const deps = parsePomDependencies(`<project>
      <properties>
        <spark.version>3.5.9</spark.version>
        <scala.binary.version>2.12</scala.binary.version>
      </properties>
      <dependencies>
        <dependency><groupId>org.apache.spark</groupId><artifactId>spark-core_\${scala.binary.version}</artifactId><version>\${spark.version}</version><scope>provided</scope></dependency>
        <dependency><groupId>org.apache.spark</groupId><artifactId>spark-sql-kafka-0-10_\${scala.binary.version}</artifactId><version>\${spark.version}</version></dependency>
        <dependency><groupId>org.apache.kafka</groupId><artifactId>kafka-clients</artifactId><version>\${kafka.version}</version></dependency>
      </dependencies>
    </project>`);
    // provided 的 spark-core 跳过；kafka-clients 的 ${kafka.version} 未定义 → 跳过
    assert.deepEqual(deps, [
      { groupId: 'org.apache.spark', artifactId: 'spark-sql-kafka-0-10_2.12', version: '3.5.9', scope: 'compile' }
    ]);
  });

  test('非 Spark 项目不声明 Spark 依赖', () => {
    const pom = buildPomXml({ artifactId: 'demo', mainClass: 'demo.Main', codeType: 'java' });
    assert.ok(!pom.includes('spark-core'), '不应无端引入 Spark 依赖');
  });

  test('flink-app 使用 Flink provided 依赖，同样不打进 jar', () => {
    const pom = buildPomXml({ artifactId: 'demo', mainClass: 'com.dataforge.ods.Main', codeType: 'java', framework: 'flink' });
    assert.match(pom, /<artifactId>flink-streaming-java<\/artifactId>[\s\S]*?<scope>provided<\/scope>/);
    assert.match(pom, /<artifactId>flink-clients<\/artifactId>[\s\S]*?<scope>provided<\/scope>/);
    assert.ok(!pom.includes('spark-core'), 'Flink 工程不应引入 Spark 依赖');
    assert.ok(!/shade|assembly/i.test(pom), '不应出现 shade/assembly');
  });

  test('Maven 工具链可定位', () => {
    const found = resolveMavenBinary();
    assert.equal(found.error, undefined, found.error);
    assert.ok(found.command.includes('mvn'));
  });
});

describe('真实 Maven 编译与薄 jar', () => {
  test('跨包项目编译成功，jar 含入口/依赖类与资源，不含第三方类', async () => {
    const { root, entry } = await createProject();
    const mainCode = await fs.readFile(entry, 'utf8');
    const result = await compileJavaScala({
      codeContent: mainCode,
      codeType: 'java',
      fileName: 'Main.java',
      projectCode: 'demo',
      entryPath: entry,
      projectRoot: root,
      buildRoot: await tempRoot()
    });
    assert.equal(result.success, true, result.error);
    assert.equal(result.mainClass, 'demo.app.Main');
    assert.deepEqual(result.missing, []);
    assert.equal((await fs.stat(result.jarPath)).isFile(), true);

    const entries = execFileSync('jar', ['tf', result.jarPath], { encoding: 'utf8' }).split('\n');
    assert.ok(entries.includes('demo/app/Main.class'), 'jar 应包含入口类');
    assert.ok(entries.includes('demo/lib/Util.class'), 'jar 应包含跨包依赖类');
    assert.ok(entries.includes('demo/app/Helper.class'), 'jar 应包含同包依赖类');
    assert.ok(entries.includes('demo/util/Used.class'), 'jar 应包含通配 import 命中的类');
    assert.ok(!entries.some(e => e.startsWith('demo/util/Unused')), '未引用类不应进入 jar');
    assert.ok(entries.includes('config/app.properties'), '资源文件应进入 jar');
    assert.ok(!entries.some(e => e.startsWith('org/apache/spark/')), '第三方 Spark 类不应进入 jar');
    assert.ok(!entries.some(e => e.startsWith('scala/')), 'Scala 运行时不应进入 jar');
  });

  test('缺失依赖时失败，并列出缺失项与 Maven ERROR', async () => {
    const root = path.join(await tempRoot(), 'src');
    const entry = path.join(root, 'demo', 'Missing.java');
    const code = 'package demo;\nimport demo.notexist.Nope;\npublic class Missing { Nope n = new Nope(); }\n';
    await write(entry, code);
    const result = await compileJavaScala({
      codeContent: code,
      codeType: 'java',
      fileName: 'Missing.java',
      entryPath: entry,
      projectRoot: root,
      buildRoot: await tempRoot()
    });
    assert.equal(result.success, false);
    assert.deepEqual(result.missing, ['import demo.notexist.Nope']);
    assert.match(result.error, /依赖解析未找到/);
    assert.match(result.error, /demo\.notexist\.Nope/);
    assert.match(result.output, /\[ERROR\]|ERROR/);
  });

  test('空源码直接报错', async () => {
    const result = await compileJavaScala({ codeContent: '  ', codeType: 'java', buildRoot: await tempRoot() });
    assert.equal(result.success, false);
    assert.match(result.error, /源代码为空/);
  });

  test('批量入口：多个程序只编译一次、只产出一个 jar，entries 逐个给主类', async () => {
    const root = path.join(await tempRoot(), 'src');
    const entryA = path.join(root, 'demo', 'batch', 'JobA.java');
    const entryB = path.join(root, 'demo', 'batch', 'JobB.java');
    const contentA = 'package demo.batch;\npublic class JobA { public static void main(String[] a) { System.out.println("A"); } }\n';
    const contentB = 'package demo.batch;\npublic class JobB { public static void main(String[] a) { System.out.println("B"); } }\n';
    await write(entryA, contentA);
    await write(entryB, contentB);

    const result = await compileJavaScala({
      codeContent: '',
      entryPaths: [entryA, entryB],
      projectCode: 'demo',
      projectRoot: root,
      buildRoot: await tempRoot()
    });
    assert.equal(result.success, true, result.error);
    assert.deepEqual(
      result.entries.map(entry => entry.mainClass),
      ['demo.batch.JobA', 'demo.batch.JobB']
    );

    const entries: string[] = execFileSync('jar', ['tf', result.jarPath], { encoding: 'utf8' }).split('\n');
    assert.ok(entries.includes('demo/batch/JobA.class'), '同一个 jar 应包含第一个程序');
    assert.ok(entries.includes('demo/batch/JobB.class'), '同一个 jar 应包含第二个程序');
  });

  test('fat jar：app pom 的第三方依赖被打进 jar，thin 不打', async () => {
    const root = path.join(await tempRoot(), 'src');
    const entry = path.join(root, 'demo', 'Fat.java');
    const code =
      'package demo;\nimport org.apache.commons.lang3.StringUtils;\npublic class Fat { public static void main(String[] a) { System.out.println(StringUtils.capitalize("x")); } }\n';
    await write(entry, code);
    // 模拟 app 目录 pom.xml：版本用属性占位（真实项目就是这么写的）
    const appPom = path.join(await tempRoot(), 'pom.xml');
    await write(
      appPom,
      `<project><properties><commons.version>3.20.0</commons.version></properties><dependencies><dependency><groupId>org.apache.commons</groupId><artifactId>commons-lang3</artifactId><version>\${commons.version}</version></dependency></dependencies></project>`
    );

    const thin = await compileJavaScala({
      codeContent: code,
      codeType: 'java',
      entryPath: entry,
      projectRoot: root,
      appPomPath: appPom,
      buildRoot: await tempRoot()
    });
    assert.equal(thin.success, true, thin.error);
    const thinEntries: string[] = execFileSync('jar', ['tf', thin.jarPath], { encoding: 'utf8' }).split('\n');
    assert.ok(
      !thinEntries.some(item => item.startsWith('org/apache/commons/lang3/')),
      'thin jar 不应包含第三方依赖类'
    );

    const fat = await compileJavaScala({
      codeContent: code,
      codeType: 'java',
      entryPath: entry,
      projectRoot: root,
      appPomPath: appPom,
      packageType: 'fat',
      buildRoot: await tempRoot()
    });
    assert.equal(fat.success, true, fat.error);
    const fatEntries: string[] = execFileSync('jar', ['tf', fat.jarPath], { encoding: 'utf8' }).split('\n');
    assert.ok(fatEntries.includes('org/apache/commons/lang3/StringUtils.class'), 'fat jar 应包含第三方依赖类');
    assert.ok(fatEntries.includes('demo/Fat.class'), 'fat jar 也应包含项目 class');
  });
});
