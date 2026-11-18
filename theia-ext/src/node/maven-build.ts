/**
 * Maven 构建：生成最小 pom、铺设解析后的源码/资源、执行 `mvn package`。
 *
 * 两种打包方式（packageType）：
 * - thin（默认）：只打项目自身 class 与资源；Spark / Flink / Scala 等框架依赖声明为
 *   <scope>provided</scope>，只参与编译不进入 jar，不引入 shade；
 * - fat：额外把 app 目录 pom.xml 里的第三方依赖（非 provided/test）用 maven-shade-plugin
 *   打进同一个 jar，供调度任务直接提交（框架依赖仍 provided，避免把 Spark 本体打进 jar）。
 *
 * 批量提交时，多个入口的源码会一起铺到同一个临时工程（java 进 src/main/java、
 * scala 进 src/main/scala），一次 `mvn package` 只产出一个 jar。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { parsePackage } from './source-dependency-resolver.js';

export const SPARK_VERSION = '3.5.9';
export const FLINK_VERSION = '1.18.1';
export const SCALA_VERSION = '2.12.18';

/** spark-app / flink-app 用不同框架依赖（全部 provided） */
export type BuildFramework = 'spark' | 'flink';

/** 打包方式：thin=薄 jar（只含项目 class），fat=把 app pom 的第三方依赖一起打进去 */
export type PackageType = 'thin' | 'fat';

/** pom 里的一条依赖（只保留独立工程能解析的字段） */
export interface PomDependency {
  groupId: string;
  artifactId: string;
  version: string;
  scope: string;
}

export interface PomOptions {
  artifactId: string;
  mainClass: string;
  codeType: 'java' | 'scala';
  /** 可同时声明多个框架（批量提交里 spark-app + flink-app 混编时用） */
  frameworks?: BuildFramework[];
  /** @deprecated 单框架简写，等价于 frameworks: [framework] */
  framework?: BuildFramework;
  javaRelease?: string;
  packageType?: PackageType;
  /** fat 时一并打进 jar 的依赖（来自 app 的 pom.xml，已排除 provided/test） */
  extraDependencies?: PomDependency[];
}

const xmlEscape = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const renderDependency = (dep: PomDependency): string => {
  const scope = dep.scope && dep.scope !== 'compile' ? `\n            <scope>${xmlEscape(dep.scope)}</scope>` : '';
  return `        <dependency>
            <groupId>${xmlEscape(dep.groupId)}</groupId>
            <artifactId>${xmlEscape(dep.artifactId)}</artifactId>
            <version>${xmlEscape(dep.version)}</version>${scope}
        </dependency>`;
};

/** 生成 pom.xml；框架依赖 provided，fat 时用 shade 把 extraDependencies 一起打进 jar */
export function buildPomXml(options: PomOptions): string {
  const release = options.javaRelease ?? '17';
  const packageType: PackageType = options.packageType === 'fat' ? 'fat' : 'thin';
  const frameworks = [
    ...new Set(options.frameworks ?? (options.framework ? [options.framework] : []))
  ];
  const deps: string[] = [];
  const declared = new Set<string>();
  const addDependency = (dep: PomDependency): void => {
    const key = `${dep.groupId}:${dep.artifactId}`;
    if (declared.has(key)) {
      return;
    }
    declared.add(key);
    deps.push(renderDependency(dep));
  };

  for (const framework of frameworks) {
    if (framework === 'spark') {
      addDependency({ groupId: 'org.apache.spark', artifactId: 'spark-core_2.12', version: SPARK_VERSION, scope: 'provided' });
      addDependency({ groupId: 'org.apache.spark', artifactId: 'spark-sql_2.12', version: SPARK_VERSION, scope: 'provided' });
    } else if (framework === 'flink') {
      addDependency({ groupId: 'org.apache.flink', artifactId: 'flink-streaming-java', version: FLINK_VERSION, scope: 'provided' });
      addDependency({ groupId: 'org.apache.flink', artifactId: 'flink-clients', version: FLINK_VERSION, scope: 'provided' });
    }
  }
  if (options.codeType === 'scala') {
    addDependency({ groupId: 'org.scala-lang', artifactId: 'scala-library', version: SCALA_VERSION, scope: 'provided' });
  }
  // app 的 pom.xml 里声明的第三方依赖：始终参与编译；fat 时还会被 shade 打进 jar
  for (const dep of options.extraDependencies ?? []) {
    addDependency(dep);
  }

  const scalaPlugin =
    options.codeType === 'scala'
      ? `
            <plugin>
                <groupId>net.alchim31.maven</groupId>
                <artifactId>scala-maven-plugin</artifactId>
                <version>4.9.2</version>
                <executions>
                    <execution>
                        <goals><goal>compile</goal></goals>
                    </execution>
                </executions>
                <configuration>
                    <scalaVersion>${SCALA_VERSION}</scalaVersion>
                    <args><arg>-target:jvm-${release}</arg></args>
                </configuration>
            </plugin>`
      : `
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.13.0</version>
                <configuration>
                    <release>${release}</release>
                    <encoding>UTF-8</encoding>
                </configuration>
            </plugin>`;

  // fat：shade 把依赖与项目 class 合并成一个 jar（框架依赖仍 provided，不会打进来）
  const shadePlugin =
    packageType === 'fat'
      ? `
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-shade-plugin</artifactId>
                <version>3.5.1</version>
                <executions>
                    <execution>
                        <phase>package</phase>
                        <goals><goal>shade</goal></goals>
                        <configuration>
                            <createDependencyReducedPom>false</createDependencyReducedPom>
                            <filters>
                                <filter>
                                    <artifact>*:*</artifact>
                                    <excludes>
                                        <exclude>META-INF/*.SF</exclude>
                                        <exclude>META-INF/*.DSA</exclude>
                                        <exclude>META-INF/*.RSA</exclude>
                                    </excludes>
                                </filter>
                            </filters>
                            <transformers>
                                <transformer implementation="org.apache.maven.plugins.shade.resource.ManifestResourceTransformer">
                                    <mainClass>${xmlEscape(options.mainClass)}</mainClass>
                                </transformer>
                                <transformer implementation="org.apache.maven.plugins.shade.resource.ServicesResourceTransformer"/>
                            </transformers>
                        </configuration>
                    </execution>
                </executions>
            </plugin>`
      : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>dataforge.generated</groupId>
    <artifactId>${xmlEscape(options.artifactId)}</artifactId>
    <version>1.0.0</version>
    <packaging>jar</packaging>
    <properties>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
        <maven.compiler.release>${release}</maven.compiler.release>
    </properties>
    <dependencies>
${deps.join('\n')}
    </dependencies>
    <build>
        <finalName>app</finalName>
        <plugins>
${scalaPlugin}
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-jar-plugin</artifactId>
                <version>3.4.2</version>
                <configuration>
                    <archive>
                        <manifest>
                            <mainClass>${xmlEscape(options.mainClass)}</mainClass>
                        </manifest>
                    </archive>
                </configuration>
            </plugin>${shadePlugin}
        </plugins>
    </build>
</project>
`;
}

export interface PrepareProjectOptions {
  files: string[];
  resources: string[];
  sourceRoot: string;
  codeType: 'java' | 'scala';
  buildDir: string;
  artifactId: string;
  mainClass: string;
  /** 可同时包含多个框架（批量提交跨 app 混编） */
  frameworks?: BuildFramework[];
  framework?: BuildFramework;
  packageType?: PackageType;
  /** app 的 pom.xml 里解析出的第三方依赖（fat 时打进 jar） */
  extraDependencies?: PomDependency[];
}

const SOURCE_DIR_BY_EXT: Record<string, 'java' | 'scala'> = { java: 'java', scala: 'scala' };

/** 把解析出的源码/资源铺到临时 Maven 工程，返回 pom 路径 */
export async function prepareMavenProject(options: PrepareProjectOptions): Promise<string> {
  const resourceDir = path.join(options.buildDir, 'src', 'main', 'resources');
  await fsp.mkdir(resourceDir, { recursive: true });

  // 批量提交时一个工程里可能同时有 java 与 scala：各按扩展名落到对应源码目录
  for (const file of options.files) {
    const ext = path.extname(file).replace('.', '').toLowerCase();
    const subDir = SOURCE_DIR_BY_EXT[ext] ?? options.codeType;
    const sourceDir = path.join(options.buildDir, 'src', 'main', subDir);
    await fsp.mkdir(sourceDir, { recursive: true });
    const code = await fsp.readFile(file, 'utf8');
    const pkg = parsePackage(code);
    const dest = path.join(sourceDir, ...pkg.split('.').filter(Boolean), path.basename(file));
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.copyFile(file, dest);
  }
  for (const resource of options.resources) {
    const rel = path.relative(options.sourceRoot, resource);
    const dest = path.join(resourceDir, rel.startsWith('..') ? path.basename(resource) : rel);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.copyFile(resource, dest);
  }

  // 只要工程里有 scala（含依赖文件），就必须启用 scala 插件；它同时会编译 java 源码
  const codeType: 'java' | 'scala' = options.files.some(file => file.toLowerCase().endsWith('.scala'))
    ? 'scala'
    : options.codeType;
  const pom = buildPomXml({
    artifactId: options.artifactId,
    mainClass: options.mainClass,
    codeType,
    frameworks: options.frameworks ?? (options.framework ? [options.framework] : []),
    packageType: options.packageType,
    extraDependencies: options.extraDependencies
  });
  const pomPath = path.join(options.buildDir, 'pom.xml');
  await fsp.writeFile(pomPath, pom, 'utf8');
  return pomPath;
}

const tagValueOf = (block: string, tag: string): string => {
  const match = new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`).exec(block);
  return match ? match[1].trim() : '';
};

/**
 * 解析 pom 里的 `<properties>` 与项目坐标（project.version 等），供依赖声明中的 `${...}` 展开。
 *
 * 真实项目的 app pom 大量使用属性（`<spark.version>3.5.9</spark.version>` +
 * `version=${spark.version}`），不展开就会被当成「版本未知」而整条丢弃，fat jar 里也就
 * 只剩项目自身 class（用户看到的就是「还是薄 jar」）。
 */
export function parsePomProperties(pomXml: string): Record<string, string> {
  const props: Record<string, string> = {};
  const block = /<properties>([\s\S]*?)<\/properties>/.exec(pomXml ?? '')?.[1] ?? '';
  const entryRe = /<([\w.-]+)>\s*([^<]*?)\s*<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = entryRe.exec(block)) !== null) {
    props[match[1]] = match[2];
  }
  // 项目坐标（只取 <dependencies> 之前的顶层节点，best effort）
  const head = (pomXml ?? '').split(/<dependencies>/)[0] ?? '';
  const coords: Array<[string, string]> = [
    ['project.version', tagValueOf(head, 'version')],
    ['project.groupId', tagValueOf(head, 'groupId')],
    ['project.artifactId', tagValueOf(head, 'artifactId')],
    ['pom.version', tagValueOf(head, 'version')],
    ['pom.groupId', tagValueOf(head, 'groupId')],
    ['pom.artifactId', tagValueOf(head, 'artifactId')]
  ];
  for (const [key, value] of coords) {
    if (value && !props[key]) {
      props[key] = value;
    }
  }
  return props;
}

/** 递归展开 `${...}`；解析不出的占位原样保留（调用方据此判断依赖是否可用） */
export function resolvePomValue(value: string, props: Record<string, string>, depth = 0): string {
  if (depth > 5 || !value.includes('${')) {
    return value;
  }
  return value.replace(/\$\{([^}]+)\}/g, (raw, name: string) => {
    const target = props[name.trim()];
    return target === undefined ? raw : resolvePomValue(target, props, depth + 1);
  });
}

/**
 * 解析 app 目录 pom.xml 里可独立解析的第三方依赖（给编译工程补齐 classpath，fat 时打进 jar）。
 *
 * - 跳过 dependencyManagement（它只管理版本，不是真实依赖）；
 * - 跳过 provided / test / system（provided 由平台按框架统一提供，test 与运行无关，
 *   system 依赖本地路径，生成工程里无法解析）；
 * - groupId / artifactId / version 里的 `${...}` 先用 pom 的 properties 展开
 *   （如 `spark-core_${scala.binary.version}` → `spark-core_2.12`），展开后仍有占位才丢弃。
 */
export function parsePomDependencies(pomXml: string): PomDependency[] {
  if (!pomXml) {
    return [];
  }
  const props = parsePomProperties(pomXml);
  const withoutManaged = pomXml.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '');
  const blocks = withoutManaged.match(/<dependency>[\s\S]*?<\/dependency>/g) ?? [];
  const result: PomDependency[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const groupId = resolvePomValue(tagValueOf(block, 'groupId'), props);
    const artifactId = resolvePomValue(tagValueOf(block, 'artifactId'), props);
    const version = resolvePomValue(tagValueOf(block, 'version'), props);
    const scope = (resolvePomValue(tagValueOf(block, 'scope'), props) || 'compile').toLowerCase();
    if (!groupId || !artifactId || !version) {
      continue;
    }
    if ([groupId, artifactId, version, scope].some(item => item.includes('${'))) {
      continue;
    }
    if (scope === 'provided' || scope === 'test' || scope === 'system') {
      continue;
    }
    const key = `${groupId}:${artifactId}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({ groupId, artifactId, version, scope });
  }
  return result;
}

/** 读取 app 的 pom.xml 并解析依赖；文件不存在或读取失败按「无第三方依赖」处理 */
export async function readPomDependencies(pomPath: string | undefined): Promise<PomDependency[]> {
  if (!pomPath) {
    return [];
  }
  try {
    return parsePomDependencies(await fsp.readFile(pomPath, 'utf8'));
  } catch {
    return [];
  }
}

/** Maven 位置：显式配置 > MAVEN_HOME > ~/.dataforge/toolchain/apache-maven-* > PATH 中的 mvn */
export function resolveMavenBinary(mavenHome?: string): { command: string; home?: string; error?: string } {
  const candidates = [
    mavenHome,
    process.env.MAVEN_HOME,
    process.env.M2_HOME,
    ...(() => {
      const base = path.join(os.homedir(), '.dataforge', 'toolchain');
      if (!fs.existsSync(base)) {
        return [];
      }
      return fs
        .readdirSync(base)
        .filter(name => name.startsWith('apache-maven-'))
        .sort()
        .reverse()
        .map(name => path.join(base, name));
    })()
  ].filter(Boolean) as string[];

  for (const home of candidates) {
    const bin = path.join(home, 'bin', 'mvn');
    if (fs.existsSync(bin)) {
      return { command: bin, home };
    }
  }
  return {
    command: 'mvn',
    error: '未找到 Maven：请设置 MAVEN_HOME，或把 Apache Maven 解压到 ~/.dataforge/toolchain/apache-maven-*，或确保 PATH 中有 mvn'
  };
}

export interface MavenRunResult {
  success: boolean;
  output: string;
  error: string;
  jarPath: string;
}

export async function runMavenPackage(
  buildDir: string,
  artifactId: string,
  mavenHome?: string,
  timeoutMs = 300000,
  onOutput?: (chunk: string) => void
): Promise<MavenRunResult> {
  const found = resolveMavenBinary(mavenHome);
  const jarPath = path.join(buildDir, 'target', 'app.jar');
  if (found.error) {
    return { success: false, output: '', error: found.error, jarPath: '' };
  }

  const args = ['-B', '-ntp', '-DskipTests', 'package'];
  const command = `${found.command} ${args.join(' ')}`;
  const env = { ...process.env };
  if (process.env.JAVA_HOME) {
    env.JAVA_HOME = process.env.JAVA_HOME;
  }
  // 先把命令本身推给调用方，界面立刻有反馈，不用等 Maven 首行输出
  onOutput?.(`$ ${command}\n`);

  const result = await new Promise<{ code: number | null; stdout: string; stderr: string; spawnError?: string }>(resolve => {
    const child = spawn(found.command, args, { cwd: buildDir, env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      const text = String(chunk);
      stdout += text;
      onOutput?.(text);
    });
    child.stderr.on('data', chunk => {
      const text = String(chunk);
      stderr += text;
      onOutput?.(text);
    });
    child.on('error', err => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, spawnError: err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

  const output = [`命令: ${command}`, `工作目录: ${buildDir}`, result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  if (result.spawnError) {
    return { success: false, output, error: `无法启动 Maven：${result.spawnError}`, jarPath: '' };
  }
  if (result.code !== 0) {
    const errors = [...result.stdout.split('\n'), ...result.stderr.split('\n')]
      .filter(line => line.includes('[ERROR]') || line.includes('ERROR'))
      .slice(-40)
      .join('\n');
    return {
      success: false,
      output,
      error: errors || `Maven 退出码 ${result.code}（产物 ${artifactId} 未生成）`,
      jarPath: ''
    };
  }
  if (!fs.existsSync(jarPath)) {
    return { success: false, output, error: `Maven 执行成功但未找到产物：${jarPath}`, jarPath: '' };
  }
  return { success: true, output, error: '', jarPath };
}
