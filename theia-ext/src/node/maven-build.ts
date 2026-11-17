/**
 * Maven 构建：生成最小 pom、铺设解析后的源码/资源、执行 `mvn package`，产出「薄 jar」。
 *
 * 薄 jar 的保证：
 * - 项目自身只有 src/main/java|scala 下的源码
 * - Spark / Scala 等外部依赖声明为 <scope>provided</scope>，只参与编译，不进入 jar
 * - 不引入 shade / assembly 插件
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

export interface PomOptions {
    artifactId: string;
    mainClass: string;
    codeType: 'java' | 'scala';
    /** 不传表示纯 Java 工程，不声明大数据框架依赖 */
    framework?: BuildFramework;
    javaRelease?: string;
}

const xmlEscape = (value: string): string => value
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 生成 pom.xml；依赖全部 provided，jar 插件只打项目 class */
export function buildPomXml(options: PomOptions): string {
    const release = options.javaRelease ?? '17';
    const deps: string[] = [];
    if (options.framework === 'spark') {
        deps.push(`        <dependency>
            <groupId>org.apache.spark</groupId>
            <artifactId>spark-core_2.12</artifactId>
            <version>${SPARK_VERSION}</version>
            <scope>provided</scope>
        </dependency>`);
        deps.push(`        <dependency>
            <groupId>org.apache.spark</groupId>
            <artifactId>spark-sql_2.12</artifactId>
            <version>${SPARK_VERSION}</version>
            <scope>provided</scope>
        </dependency>`);
    } else if (options.framework === 'flink') {
        deps.push(`        <dependency>
            <groupId>org.apache.flink</groupId>
            <artifactId>flink-streaming-java</artifactId>
            <version>${FLINK_VERSION}</version>
            <scope>provided</scope>
        </dependency>`);
        deps.push(`        <dependency>
            <groupId>org.apache.flink</groupId>
            <artifactId>flink-clients</artifactId>
            <version>${FLINK_VERSION}</version>
            <scope>provided</scope>
        </dependency>`);
    }
    if (options.codeType === 'scala') {
        deps.push(`        <dependency>
            <groupId>org.scala-lang</groupId>
            <artifactId>scala-library</artifactId>
            <version>${SCALA_VERSION}</version>
            <scope>provided</scope>
        </dependency>`);
    }

    const scalaPlugin = options.codeType === 'scala' ? `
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
            </plugin>` : `
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.13.0</version>
                <configuration>
                    <release>${release}</release>
                    <encoding>UTF-8</encoding>
                </configuration>
            </plugin>`;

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
            </plugin>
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
    framework?: BuildFramework;
}

/** 把解析出的源码/资源铺到临时 Maven 工程，返回 pom 路径 */
export async function prepareMavenProject(options: PrepareProjectOptions): Promise<string> {
    const sourceDir = path.join(options.buildDir, 'src', 'main', options.codeType);
    const resourceDir = path.join(options.buildDir, 'src', 'main', 'resources');
    await fsp.mkdir(sourceDir, { recursive: true });
    await fsp.mkdir(resourceDir, { recursive: true });

    for (const file of options.files) {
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

    const pom = buildPomXml({
        artifactId: options.artifactId,
        mainClass: options.mainClass,
        codeType: options.codeType,
        framework: options.framework
    });
    const pomPath = path.join(options.buildDir, 'pom.xml');
    await fsp.writeFile(pomPath, pom, 'utf8');
    return pomPath;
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
            return fs.readdirSync(base)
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
        child.on('error', err => { clearTimeout(timer); resolve({ code: null, stdout, stderr, spawnError: err.message }); });
        child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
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
