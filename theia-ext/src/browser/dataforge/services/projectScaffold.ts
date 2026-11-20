/**
 * 项目目录脚手架（新结构）。
 *
 * 结构：
 * - docs/、ddls/hive/、ddls/doris/
 * - spark-app/src/main/java|scala/、flink-app/src/main/java|scala/（各自独立 Maven 工程，各带 pom.xml）
 * - sqls/ods|dwd|dws|dim|ads/
 * - python/olist/ods|dwd|dws|dim|ads/、python/test/（python 下的环境区，内部文件不参与提交/编译）
 *
 * 旧结构处理：
 * - 不再创建根 pom.xml 与 src/main/java|scala；
 * - 已存在的旧目录仅在**完全为空**时删除（避免留下与新结构冲突的空壳），有用户文件则保留；
 * - 已存在的根 pom.xml 不删除（可能是用户手工配置），只记录状态供界面提示。
 */
import { joinPath } from '../utils/pathUtils';
import { LEGACY_DIRS, PROJECT_LAYOUT_DIRS } from './projectLayout';

export { PROJECT_LAYOUT_DIRS } from './projectLayout';

export interface ProjectLike {
  code: string;
  name?: string;
  description?: string;
}

/** 脚手架用到的文件系统能力；测试可注入内存实现 */
export interface ScaffoldFs {
  exists(path: string): Promise<boolean>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  readDir(path: string): Promise<{ name: string; isDirectory: boolean }[]>;
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
}

export interface ScaffoldResult {
  createdDirs: string[];
  pomsCreated: string[];
  /** 旧脚手架生成的非法 Flink 坐标已就地修复 */
  pomsRepaired: string[];
  /** 被清掉的旧结构空目录 */
  removedLegacyDirs: string[];
  /** 根 pom.xml 已存在且未删除（可能是用户配置，需要人工迁移） */
  legacyPomKept: boolean;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** artifactId 只保留 Maven 坐标允许的字符 */
function artifactIdOf(project: ProjectLike, suffix = ''): string {
  const cleaned = (project.code ?? '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
  return `${cleaned || 'dataforge-project'}${suffix}`;
}

const JAR_PLUGIN = `      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-jar-plugin</artifactId>
        <version>3.4.2</version>
      </plugin>`;

/**
 * spark-app / flink-app 各自的独立 pom：
 * - groupId 固定 com.dataforge，与包名规则一致；
 * - 框架依赖全部 provided，只参与编译，不打进 jar（不使用 shade/assembly）；
 * - 同时启用 Java 与 Scala 源码目录（scala-maven-plugin 会编译 src/main/scala）。
 */
export function buildAppPom(project: ProjectLike, framework: 'spark' | 'flink'): string {
  const artifactId = artifactIdOf(project, `-${framework}-app`);
  const name = escapeXml(project.name?.trim() || project.code || artifactId);
  const description = escapeXml(project.description?.trim() || `${project.code || artifactId} ${framework} app`);
  const dependencies =
    framework === 'spark'
      ? `    <dependency>
      <groupId>org.apache.spark</groupId>
      <artifactId>spark-core_2.12</artifactId>
      <version>3.5.9</version>
      <scope>provided</scope>
    </dependency>
    <dependency>
      <groupId>org.apache.spark</groupId>
      <artifactId>spark-sql_2.12</artifactId>
      <version>3.5.9</version>
      <scope>provided</scope>
    </dependency>`
      : `    <dependency>
      <groupId>org.apache.flink</groupId>
      <artifactId>flink-streaming-java</artifactId>
      <version>1.18.1</version>
      <scope>provided</scope>
    </dependency>
    <dependency>
      <groupId>org.apache.flink</groupId>
      <artifactId>flink-clients</artifactId>
      <version>1.18.1</version>
      <scope>provided</scope>
    </dependency>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>

  <groupId>com.dataforge</groupId>
  <artifactId>${artifactId}</artifactId>
  <version>1.0.0-SNAPSHOT</version>
  <packaging>jar</packaging>
  <name>${name}</name>
  <description>${description}</description>

  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    <maven.compiler.source>17</maven.compiler.source>
    <maven.compiler.target>17</maven.compiler.target>
    <scala.version>2.12.18</scala.version>
    <scala.binary.version>2.12</scala.binary.version>
  </properties>

  <dependencies>
${dependencies}
    <dependency>
      <groupId>org.scala-lang</groupId>
      <artifactId>scala-library</artifactId>
      <version>\${scala.version}</version>
      <scope>provided</scope>
    </dependency>
  </dependencies>

  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.13.0</version>
        <configuration>
          <source>\${maven.compiler.source}</source>
          <target>\${maven.compiler.target}</target>
          <encoding>\${project.build.sourceEncoding}</encoding>
        </configuration>
      </plugin>
      <plugin>
        <groupId>net.alchim31.maven</groupId>
        <artifactId>scala-maven-plugin</artifactId>
        <version>4.9.2</version>
        <configuration>
          <scalaVersion>\${scala.version}</scalaVersion>
        </configuration>
        <executions>
          <execution>
            <goals><goal>compile</goal></goals>
          </execution>
        </executions>
      </plugin>
${JAR_PLUGIN}
    </plugins>
  </build>
</project>
`;
}

/**
 * 修复旧脚手架生成的非法 Flink 依赖坐标。
 *
 * Flink 1.12+ 的 Java API 不再带 Scala 后缀，`flink-streaming-java_2.12`、
 * `flink-clients_2.12` 在 Maven Central 不存在，会导致 Metals/JDT.LS 导入失败。
 * 只处理“我们生成过的 1.18.1 依赖块”，用户自定义的其它 Flink 版本不受影响。
 */
export function repairLegacyFlinkPom(content: string): string | undefined {
  let changed = false;
  const next = content.replace(/<dependency>[\s\S]*?<\/dependency>/g, block => {
    if (!/<version>1\.18\.1<\/version>/.test(block)) {
      return block;
    }
    const fixed = block.replace(/<artifactId>(flink-streaming-java|flink-clients)_2\.12<\/artifactId>/g, '<artifactId>$1</artifactId>');
    if (fixed !== block) {
      changed = true;
    }
    return fixed;
  });
  return changed ? next : undefined;
}

/** 补齐项目目录结构；root 不存在时递归创建 */
export async function ensureProjectLayout(root: string, project: ProjectLike, fsImpl: ScaffoldFs): Promise<ScaffoldResult> {
  const result: ScaffoldResult = { createdDirs: [], pomsCreated: [], pomsRepaired: [], removedLegacyDirs: [], legacyPomKept: false };

  if (!(await fsImpl.exists(root))) {
    await fsImpl.mkdir(root, { recursive: true });
    result.createdDirs.push(root);
  }
  for (const dir of PROJECT_LAYOUT_DIRS) {
    const target = joinPath(root, dir);
    if (!(await fsImpl.exists(target))) {
      await fsImpl.mkdir(target, { recursive: true });
      result.createdDirs.push(target);
    }
  }

  for (const [framework, dir] of [
    ['spark', 'spark-app'],
    ['flink', 'flink-app']
  ] as const) {
    const pomPath = joinPath(root, dir, 'pom.xml');
    if (!(await fsImpl.exists(pomPath))) {
      await fsImpl.writeFile(pomPath, new TextEncoder().encode(buildAppPom(project, framework)));
      result.pomsCreated.push(pomPath);
    } else if (framework === 'flink') {
      try {
        const content = new TextDecoder().decode(await fsImpl.readFile(pomPath));
        const repaired = repairLegacyFlinkPom(content);
        if (repaired !== undefined) {
          await fsImpl.writeFile(pomPath, new TextEncoder().encode(repaired));
          result.pomsRepaired.push(pomPath);
        }
      } catch {
        // 读取/修复失败不阻断项目打开，保留原 pom 由用户处理
      }
    }
  }

  // 旧结构空目录清理：由深到浅，只删空目录
  for (const legacy of LEGACY_DIRS) {
    const target = joinPath(root, legacy);
    if (!(await fsImpl.exists(target))) {
      continue;
    }
    try {
      const entries = await fsImpl.readDir(target);
      if (entries.length === 0) {
        await fsImpl.remove(target);
        result.removedLegacyDirs.push(target);
      }
    } catch {
      // 删除失败不影响新结构，保留旧目录并在后续日志里可见
    }
  }

  const legacyPom = joinPath(root, 'pom.xml');
  result.legacyPomKept = await fsImpl.exists(legacyPom);
  return result;
}
