/**
 * 调度提交共用的「编译产物 JAR → DS 资源中心」纯逻辑（不依赖 React / Theia）。
 *
 * SPARK 与 FLINK 任务都走同一条链路：编译 Java/Scala 源码 → 上传 jar 到资源中心 →
 * 回填 mainJar / mainClass / programType / appName。SQL、SHELL、PYTHON 等任务不产生 jar，
 * 统一由 isJarTaskType / needsCompiledJar 排除，调用方不需要各自判断框架。
 *
 * 与 DS 3.4.1 的约定（已用真实接口验证）：
 * - 资源上传：POST /resources（multipart：type=FILE, name, file, currentDir）
 * - 目录创建：POST /resources/directory（type=FILE, name=/项目/目录, currentDir=/base）
 * - 资源目录：`{baseDir}/{项目编码}/{中段}/{环境}`，中段=「除去 groupId 的 Java/Scala 包名 /
 *   python 包名 / sql 所在目录」（与工作流、任务名同一口径，见 name-rules.scheduleScopeOf），
 *   同一份代码在测试/灰度/生产各存一份，互不覆盖
 * - 上传文件名：`{项目编码}_{中段}_{环境}_{时间}.jar`（批量提交时一批只有一个 jar，
 *   多个程序编译进同一个文件，见 jar-pipeline.prepareJarNodes）
 * - mainJar：任务参数里的 `{ resourceName: "<baseDir>/<项目编码>/<中段>/<环境>/<文件>.jar" }`
 *   （API 客户端会把字符串 mainJar 自动包装成 {resourceName}）
 * - appName（YARN / Spark 应用名）：与调度任务名完全一致
 *   （`{项目编码}_{中段}_{环境}_{类名}`，见 `name-rules.composeTaskName`）
 */
import { sanitizeNameSegment } from './name-rules';

/** 运行方式是「提交 jar」的 DS 任务类型；其余任务只提交脚本正文 */
export const JAR_TASK_TYPES = ['SPARK', 'FLINK'] as const;
export type JarTaskType = (typeof JAR_TASK_TYPES)[number];

export function isJarTaskType(taskType?: string): taskType is JarTaskType {
  return !!taskType && (JAR_TASK_TYPES as readonly string[]).includes(taskType);
}

const COMPILED_EXTENSIONS = new Set(['java', 'scala']);

/** 只有 SPARK / FLINK 的 Java/Scala 源码需要编译并上传 jar */
export function needsCompiledJar(taskType: string | undefined, fileName: string): boolean {
  if (!isJarTaskType(taskType)) {
    return false;
  }
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  return COMPILED_EXTENSIONS.has(ext);
}

export function formatUploadStamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export interface UploadFileNameInput {
  projectCode?: string;
  /** 中段：除去 groupId 的包名 / python 包名 / sql 所在目录 */
  scope?: string;
  env: string;
  date: Date;
  /** 一批产生多个 jar 时的区分段（如 spark / flink）；只有一个 jar 时不传 */
  suffix?: string;
}

/**
 * 上传文件名：`{项目编码}_{中段}_{环境}_{时间}.jar`。
 *
 * 不再带源文件名：批量提交时多个程序编进同一个 jar，用产物名（而非某一个入口文件名）
 * 才能表达「这一批代码的产物」。各段按 DS 名称规范单独清洗后再拼，避免清洗误伤分隔符。
 */
export function buildUploadFileName(input: UploadFileNameInput): string {
  const segments = [
    sanitizeNameSegment(input.projectCode),
    sanitizeNameSegment(input.scope),
    sanitizeNameSegment(input.suffix),
    sanitizeNameSegment(input.env),
    formatUploadStamp(input.date)
  ].filter(Boolean);
  return `${segments.join('_')}.jar`;
}

/** 资源中心内创建的目录：/项目编码/中段/环境 */
export function buildResourceDir(projectCode: string | undefined, scope: string, env: string): string {
  return `/${[projectCode, scope, env].filter(Boolean).join('/')}`;
}

/** 回填到 mainJar 的完整资源路径：{baseDir}/项目编码/中段/环境/文件名 */
export function buildResourceFullName(
  baseDir: string,
  projectCode: string | undefined,
  scope: string,
  env: string,
  uploadFileName: string
): string {
  return [baseDir.replace(/\/+$/, ''), projectCode, scope, env, uploadFileName].filter(Boolean).join('/');
}

/** DS 任务参数里的程序类型枚举（SPARK / FLINK 共用同一组取值） */
export type DSProgramType = 'JAVA' | 'SCALA' | 'PYTHON' | 'SQL';

export function dsProgramType(ext: string): DSProgramType {
  switch (ext.toLowerCase()) {
    case 'java':
      return 'JAVA';
    case 'scala':
      return 'SCALA';
    case 'py':
      return 'PYTHON';
    case 'sql':
      return 'SQL';
    default:
      return 'SCALA';
  }
}

/** 安全解析 taskParams（非法 JSON 回退空对象） */
export function parseTaskParams(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') {
    return { ...(value as Record<string, unknown>) };
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** 把上传后的资源路径写入 mainJar，并补齐程序类型/主类 */
export function applyJarParams(taskParams: unknown, input: { resourcePath: string; ext: string; mainClass: string }): string {
  const params = parseTaskParams(taskParams);
  params.mainJar = input.resourcePath;
  params.programType = dsProgramType(input.ext);
  if (input.mainClass) {
    params.mainClass = input.mainClass;
  }
  return JSON.stringify(params);
}

/** YARN / Spark 应用名 = 调度任务名（两者保持一致，便于从 YARN 反查调度任务） */
export function applyAppName(taskParams: unknown, taskName: string): string {
  const params = parseTaskParams(taskParams);
  params.appName = taskName;
  return JSON.stringify(params);
}
