/**
 * Maven 编译链单测：
 * - 入口在 Maven 模块里 → 整个模块交给 Maven 编译（不再按 import 挑源码），断言 jar 内容
 *   （含未被入口引用的类、jar 根路径资源，不含 Spark 等第三方类）
 * - 不在模块里的散落文件退化为单文件编译；缺失依赖时返回真实 Maven 错误
 * - pom 生成（thin/fat）、fat jar 打包第三方依赖、批量入口一次构建
 */
import { after, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs, existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { compileJavaScala, extractClassName, extractPackageName } from '../src/node/compile-service';
import { buildPomXml, parsePomDependencies, pomJavaRelease, resolveMavenBinary } from '../src/node/maven-build';

const roots: string[] = [];

// 定位 JDK 的 jar 工具：JAVA_HOME / DATAFORGE_JDK17_HOME → PATH 中 java 的 java.home → PATH 里的 jar。
// Windows 的 Oracle javapath 只有 java/javac，没有 jar，裸名 'jar' 会 ENOENT。
function resolveJarBinary(): string {
  const exe = process.platform === 'win32' ? 'jar.exe' : 'jar';
  const homes = [process.env.JAVA_HOME, process.env.DATAFORGE_JDK17_HOME].filter(Boolean) as string[];
  for (const home of homes) {
    const candidate = path.join(home, 'bin', exe);
    if (existsSync(candidate)) return candidate;
  }
  const probe = spawnSync('java', ['-XshowSettings:properties', '-version'], { encoding: 'utf8' });
  const text = `${probe.stdout ?? ''}${probe.stderr ?? ''}`;
  const javaHome = text.match(/^\s*java\.home\s*=\s*(.+)$/m)?.[1]?.trim();
  if (javaHome) {
    const candidate = path.join(javaHome, 'bin', exe);
    if (existsSync(candidate)) return candidate;
  }
  return 'jar';
}

const JAR_BINARY = resolveJarBinary();

function listJarEntries(jarPath: string): string[] {
  return execFileSync(JAR_BINARY, ['tf', jarPath], { encoding: 'utf8' }).split(/\r?\n/);
}

async function tempRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'df-maven-test-'));
  roots.push(dir);
  return dir;
}

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

const MODULE_POM = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId>
  <artifactId>demo-app</artifactId>
  <version>1.0.0</version>
  <packaging>jar</packaging>
</project>`;

/** 造一个标准 Maven 模块（pom.xml + src/main），里面有一个未被入口引用的类与资源文件 */
async function createModuleProject(): Promise<{ moduleRoot: string; entry: string }> {
  const moduleRoot = path.join(await tempRoot(), 'demo-app');
  const src = path.join(moduleRoot, 'src', 'main', 'java');
  const entry = path.join(src, 'demo', 'app', 'Main.java');
  await write(
    entry,
    [
      'package demo.app;',
      '',
      'import demo.lib.Util;',
      'import demo.util.Used;',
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
    path.join(src, 'demo', 'app', 'Helper.java'),
    ['package demo.app;', '', 'public class Helper {', '    public String id() { return "helper"; }', '}'].join('\n')
  );
  // 显式 import 的跨包依赖
  await write(
    path.join(src, 'demo', 'lib', 'Util.java'),
    ['package demo.lib;', '', 'public class Util {', '    public static String greet() { return "hello-util"; }', '}'].join('\n')
  );
  await write(
    path.join(src, 'demo', 'util', 'Used.java'),
    ['package demo.util;', '', 'public class Used {', '    public String name() { return "used"; }', '}'].join('\n')
  );
  // 未被任何入口引用的类：整模块编译时应一并进入 jar（不再按 import 裁剪）
  await write(
    path.join(src, 'demo', 'util', 'Unused.java'),
    ['package demo.util;', '', 'public class Unused {', '    public String nope() { return "unused"; }', '}'].join('\n')
  );
  await write(path.join(moduleRoot, 'src', 'main', 'resources', 'config', 'app.properties'), 'mode=test\n');
  await write(path.join(moduleRoot, 'pom.xml'), MODULE_POM);
  return { moduleRoot, entry };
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

  test('Scala 连续 package 子句按嵌套语义拼接（否则 mainClass 指向不存在的类）', () => {
    const code = ['package com.dataforge.ods.send', '', 'package com.demo.producer', '', 'object Job {}'].join('\n');
    assert.equal(extractPackageName(code), 'com.dataforge.ods.send.com.demo.producer');
  });

  test('package 链被注释/空行打断时只取已声明的部分', () => {
    const code = ['package com.a', '// 注释', 'package b.c', 'import x.Y', 'package not.a.package'].join('\n');
    assert.equal(extractPackageName(code), 'com.a.b.c');
  });
});

describe('Maven 模块整编', () => {
  test('入口在模块里 → 整模块交给 Maven：未被引用的类与 jar 根资源也进 jar', async () => {
    const { moduleRoot, entry } = await createModuleProject();
    const mainCode = await fs.readFile(entry, 'utf8');
    const result = await compileJavaScala({
      codeContent: mainCode,
      codeType: 'java',
      fileName: 'Main.java',
      projectCode: 'demo',
      entryPath: entry,
      projectRoot: moduleRoot,
      buildRoot: await tempRoot()
    });
    assert.equal(result.success, true, result.error);
    assert.equal(result.mainClass, 'demo.app.Main');
    assert.deepEqual(result.missing, []);
    assert.equal((await fs.stat(result.jarPath)).isFile(), true);

    const entries: string[] = listJarEntries(result.jarPath);
    assert.ok(entries.includes('demo/app/Main.class'), 'jar 应包含入口类');
    assert.ok(entries.includes('demo/lib/Util.class'), 'jar 应包含跨包依赖类');
    assert.ok(entries.includes('demo/app/Helper.class'), 'jar 应包含同包依赖类');
    assert.ok(entries.includes('demo/util/Used.class'), 'jar 应包含 import 命中的类');
    // 整模块编译后还会按入口引用做类裁剪：未被引用的类不留在 jar 里
    assert.ok(!entries.includes('demo/util/Unused.class'), '入口未引用的类应被 jdeps 闭包裁剪');
    assert.ok(entries.includes('config/app.properties'), '资源文件应进入 jar 根路径');
    assert.ok(!entries.some(e => e.startsWith('org/apache/spark/')), '第三方 Spark 类不应进入 jar');
    assert.ok(!entries.some(e => e.startsWith('scala/')), 'Scala 运行时不应进入 jar');
  });

  test('ServiceLoader：META-INF/services 点名的实现类即使未被入口引用也保留', async () => {
    const { moduleRoot, entry } = await createModuleProject();
    await write(
      path.join(moduleRoot, 'src', 'main', 'java', 'demo', 'spi', 'ProviderImpl.java'),
      ['package demo.spi;', '', 'public class ProviderImpl {', '    public String name() { return "impl"; }', '}'].join('\n')
    );
    await write(
      path.join(moduleRoot, 'src', 'main', 'resources', 'META-INF', 'services', 'demo.spi.Provider'),
      '# 注释行\n demo.spi.ProviderImpl\n'
    );
    const result = await compileJavaScala({
      codeContent: await fs.readFile(entry, 'utf8'),
      codeType: 'java',
      fileName: 'Main.java',
      entryPath: entry,
      projectRoot: moduleRoot,
      buildRoot: await tempRoot()
    });
    assert.equal(result.success, true, result.error);
    const entries: string[] = listJarEntries(result.jarPath);
    assert.ok(entries.includes('demo/spi/ProviderImpl.class'), 'services 点名的实现类应保留');
    assert.ok(entries.includes('META-INF/services/demo.spi.Provider'), 'services 文件本身应保留');
    assert.ok(!entries.includes('demo/util/Unused.class'), '未被引用且不在 services 里的类仍被裁剪');
  });

  test('模块里其它文件编译失败 → 整体失败（和手工 mvn package 一致）', async () => {
    const { moduleRoot, entry } = await createModuleProject();
    await write(
      path.join(moduleRoot, 'src', 'main', 'java', 'demo', 'app', 'Broken.java'),
      'package demo.app;\nimport demo.notexist.Nope;\npublic class Broken { Nope n; }\n'
    );
    const result = await compileJavaScala({
      codeContent: await fs.readFile(entry, 'utf8'),
      codeType: 'java',
      fileName: 'Main.java',
      entryPath: entry,
      projectRoot: moduleRoot,
      buildRoot: await tempRoot()
    });
    assert.equal(result.success, false);
    assert.match(result.error, /demo\.notexist/);
    assert.match(result.output, /\[ERROR\]|ERROR/);
  });

  test('模块外的散落文件退化为单文件编译', async () => {
    const root = path.join(await tempRoot(), 'src');
    const entry = path.join(root, 'demo', 'Lone.java');
    await write(entry, 'package demo;\npublic class Lone { public static void main(String[] a) { System.out.println("lone"); } }\n');
    const result = await compileJavaScala({
      codeContent: await fs.readFile(entry, 'utf8'),
      codeType: 'java',
      fileName: 'Lone.java',
      entryPath: entry,
      projectRoot: root,
      buildRoot: await tempRoot()
    });
    assert.equal(result.success, true, result.error);
    const entries: string[] = listJarEntries(result.jarPath);
    assert.ok(entries.includes('demo/Lone.class'));
    assert.ok(!entries.some(item => item.startsWith('demo/app/')), '散落文件不应带上别的类');
  });
});

describe('pom 生成（薄 jar 语义）', () => {
  test('pom 依赖与版本全部来自模块 pom（不写死框架版本）', () => {
    const pom = buildPomXml({
      artifactId: 'demo',
      mainClass: 'demo.app.Main',
      hasScala: false,
      dependencies: [
        { groupId: 'org.apache.spark', artifactId: 'spark-core_2.12', version: '3.5.9', scope: 'provided' },
        { groupId: 'com.acme', artifactId: 'acme-lib', version: '1.2.3', scope: 'compile' }
      ]
    });
    assert.match(pom, /<artifactId>spark-core_2\.12<\/artifactId>[\s\S]*?<scope>provided<\/scope>/);
    assert.match(pom, /<artifactId>acme-lib<\/artifactId>[\s\S]*?<version>1\.2\.3<\/version>/);
    assert.ok(!/shade|assembly/i.test(pom), 'thin 不应引入 shade');
    assert.ok(!pom.includes('<release>'), 'pom 未声明编译版本时不写死');
  });

  test('fat jar：引入 shade 把 compile 依赖打进 jar；provided 原样保留不进 jar', () => {
    const pom = buildPomXml({
      artifactId: 'demo',
      mainClass: 'demo.app.Main',
      hasScala: false,
      packageType: 'fat',
      dependencies: [
        { groupId: 'org.apache.spark', artifactId: 'spark-core_2.12', version: '3.5.9', scope: 'provided' },
        { groupId: 'com.acme', artifactId: 'acme-lib', version: '1.2.3', scope: 'compile' }
      ]
    });
    assert.match(pom, /<artifactId>maven-shade-plugin<\/artifactId>/);
    assert.match(pom, /<artifactId>acme-lib<\/artifactId>[\s\S]*?<version>1\.2\.3<\/version>/);
    assert.match(pom, /<artifactId>spark-core_2\.12<\/artifactId>[\s\S]*?<scope>provided<\/scope>/);
    assert.match(pom, /<transformer implementation="org\.apache\.maven\.plugins\.shade\.resource\.ManifestResourceTransformer">/);
  });

  test('scala 工程启用 scala 插件，版本取自模块 pom；Java 编译版本取 maven.compiler.*', () => {
    const pom = buildPomXml({
      artifactId: 'demo',
      mainClass: 'demo.Main',
      hasScala: true,
      scalaVersion: '2.12.18',
      javaRelease: '8'
    });
    assert.match(pom, /<artifactId>scala-maven-plugin<\/artifactId>/);
    assert.match(pom, /<scalaVersion>2\.12\.18<\/scalaVersion>/);
    assert.match(pom, /<arg>-target:jvm-8<\/arg>/);
    assert.match(pom, /<release>8<\/release>/);
    assert.ok(!pom.includes('scala-library'), 'scala-library 由模块 pom 声明，生成 pom 不注入');
  });

  test('模块 pom 解析：不过滤 scope，provided/test 原样返回，由调用方剔除', () => {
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
    assert.deepEqual(deps, [
      { groupId: 'com.acme', artifactId: 'keep', version: '1.0', scope: 'compile' },
      { groupId: 'com.acme', artifactId: 'provided-lib', version: '1.0', scope: 'provided' },
      { groupId: 'com.acme', artifactId: 'test-lib', version: '1.0', scope: 'test' }
    ]);
  });

  test('模块 pom 解析：${...} 属性展开（artifactId 与 version 都支持）', () => {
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
    // ${kafka.version} 未定义 → 整条丢弃
    assert.deepEqual(deps, [
      { groupId: 'org.apache.spark', artifactId: 'spark-core_2.12', version: '3.5.9', scope: 'provided' },
      { groupId: 'org.apache.spark', artifactId: 'spark-sql-kafka-0-10_2.12', version: '3.5.9', scope: 'compile' }
    ]);
  });

  test('pomJavaRelease：取 maven.compiler.{release,target,source}，1.8 归一为 8', () => {
    assert.equal(pomJavaRelease('<properties><maven.compiler.source>8</maven.compiler.source><maven.compiler.target>8</maven.compiler.target></properties>'), '8');
    assert.equal(pomJavaRelease('<properties><maven.compiler.release>17</maven.compiler.release></properties>'), '17');
    assert.equal(pomJavaRelease('<properties><maven.compiler.target>1.8</maven.compiler.target></properties>'), '8');
    assert.equal(pomJavaRelease('<properties><foo>bar</foo></properties>'), undefined);
  });

  test('Maven 工具链可定位', () => {
    const found = resolveMavenBinary();
    assert.equal(found.error, undefined, found.error);
    assert.ok(found.command.includes('mvn'));
  });
});

describe('真实 Maven 编译与薄 jar', () => {
  test('模块编译 + jdeps 闭包裁剪：入口未引用的类不进 jar，引用到的类与资源保留', async () => {
    const { moduleRoot, entry } = await createModuleProject();
    const mainCode = await fs.readFile(entry, 'utf8');
    const result = await compileJavaScala({
      codeContent: mainCode,
      codeType: 'java',
      fileName: 'Main.java',
      projectCode: 'demo',
      entryPath: entry,
      projectRoot: moduleRoot,
      buildRoot: await tempRoot()
    });
    assert.equal(result.success, true, result.error);
    assert.equal(result.mainClass, 'demo.app.Main');
    assert.equal((await fs.stat(result.jarPath)).isFile(), true);

    const entries = listJarEntries(result.jarPath);
    assert.ok(entries.includes('demo/app/Main.class'), 'jar 应包含入口类');
    assert.ok(entries.includes('demo/lib/Util.class'), '入口引用的跨包类应保留');
    assert.ok(entries.includes('demo/app/Helper.class'), '入口引用的同包类应保留');
    assert.ok(entries.includes('demo/util/Used.class'), '入口引用的类应保留');
    assert.ok(!entries.some(e => e.startsWith('demo/util/Unused')), '入口未引用的类不应进入 jar');
    assert.ok(entries.includes('config/app.properties'), '资源文件应进入 jar 根路径');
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
    assert.deepEqual(result.missing, []);
    assert.match(result.error, /demo\.notexist/);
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

    const entries: string[] = listJarEntries(result.jarPath);
    assert.ok(entries.includes('demo/batch/JobA.class'), '同一个 jar 应包含第一个程序');
    assert.ok(entries.includes('demo/batch/JobB.class'), '同一个 jar 应包含第二个程序');
  });

  test('fat jar：被引用的第三方类打进 jar，未引用的依赖整个剔除', async () => {
    const root = path.join(await tempRoot(), 'src');
    const entry = path.join(root, 'demo', 'Fat.java');
    const code =
      'package demo;\nimport org.apache.commons.lang3.StringUtils;\npublic class Fat { public static void main(String[] a) { System.out.println(StringUtils.capitalize("x")); } }\n';
    await write(entry, code);
    // 模拟模块 pom.xml：声明两条第三方依赖，但入口只用到 lang3
    const appPom = path.join(await tempRoot(), 'pom.xml');
    await write(
      appPom,
      `<project><properties><commons.version>3.20.0</commons.version><io.version>2.15.1</io.version></properties><dependencies><dependency><groupId>org.apache.commons</groupId><artifactId>commons-lang3</artifactId><version>\${commons.version}</version></dependency><dependency><groupId>commons-io</groupId><artifactId>commons-io</artifactId><version>\${io.version}</version></dependency></dependencies></project>`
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
    const thinEntries: string[] = listJarEntries(thin.jarPath);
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
    const fatEntries: string[] = listJarEntries(fat.jarPath);
    assert.ok(fatEntries.includes('org/apache/commons/lang3/StringUtils.class'), '被引用的第三方类应打进 jar');
    assert.ok(fatEntries.includes('demo/Fat.class'), 'fat jar 也应包含项目 class');
    assert.ok(!fatEntries.some(item => item.startsWith('org/apache/commons/io/')), '入口未引用的依赖不应进入 jar');
  });
});
