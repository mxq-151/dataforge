/**
 * 项目目录脚手架。
 *
 * 结构：docs/、ddls/、src/main/java/、src/main/scala/、pom.xml、python/
 * - 只补齐缺失项，已存在的目录/文件不清理、不覆盖；
 * - pom.xml 缺失时写一个最小可用的标准 Maven pom（不引入依赖包管理/模板清单）。
 */
import { exists, mkdir, writeFile } from '../bridge/fs';
import { joinPath } from '../utils/pathUtils';

/** 目录结构（src/main/java 与 src/main/scala 同级，均在 src/main 下） */
export const PROJECT_LAYOUT_DIRS = [
    'docs',
    'ddls',
    'src/main/java',
    'src/main/scala',
    'python'
];

export interface ProjectLike {
    code: string;
    name?: string;
    description?: string;
}

export interface ScaffoldResult {
    createdDirs: string[];
    pomCreated: boolean;
}

function escapeXml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/** artifactId 只保留 Maven 坐标允许的字符 */
function artifactIdOf(project: ProjectLike): string {
    const cleaned = (project.code ?? '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
    return cleaned || 'dataforge-project';
}

/**
 * 最小标准 Maven pom。
 * groupId 固定 com.dataforge；artifactId/name/description 由项目记录推导；
 * Java 版本取 17（与现有工程实践一致，项目记录无该字段）。
 */
export function buildMinimalPom(project: ProjectLike): string {
    const artifactId = artifactIdOf(project);
    const name = escapeXml(project.name?.trim() || project.code || artifactId);
    const description = escapeXml(project.description?.trim() || `${project.code || artifactId} project`);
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
  </properties>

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
    </plugins>
  </build>
</project>
`;
}

/** 补齐项目目录结构；root 不存在时递归创建 */
export async function ensureProjectLayout(root: string, project: ProjectLike): Promise<ScaffoldResult> {
    const result: ScaffoldResult = { createdDirs: [], pomCreated: false };

    if (!(await exists(root))) {
        await mkdir(root, { recursive: true });
        result.createdDirs.push(root);
    }
    for (const dir of PROJECT_LAYOUT_DIRS) {
        const target = joinPath(root, dir);
        if (!(await exists(target))) {
            await mkdir(target, { recursive: true });
            result.createdDirs.push(target);
        }
    }

    const pomPath = joinPath(root, 'pom.xml');
    if (!(await exists(pomPath))) {
        await writeFile(pomPath, new TextEncoder().encode(buildMinimalPom(project)));
        result.pomCreated = true;
    }
    return result;
}
