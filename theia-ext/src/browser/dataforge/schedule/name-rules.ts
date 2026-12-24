/**
 * 提交调度的「工作流 / 任务 / YARN 应用」命名规则（纯逻辑，不依赖 Theia / React，便于单测）。
 *
 * 三段口径（2026-11 调整）：
 * 1. 工作流名称：`{项目编码}_{中段}_{环境}`
 * 2. 调度任务名称：`{项目编码}_{中段}_{环境}_{类名|sql 文件名}`
 * 3. YARN（Spark/Flink 应用）名称 = 调度任务名称，见 `jar-resource.applyAppName`
 *
 * 「中段」按代码类型取，且**去掉代码区根目录**，与 Java 去掉 groupId 的口径对齐：
 * - Java/Scala：`package` 声明去掉 groupId（`com.dataforge`），如 `com.dataforge.ods.spark` → `ods_spark`；
 *   没有 package（批量提交时还没读正文/目录本身）时按源码目录推导，
 *   `spark-app/src/main/scala/com/dataforge/ods` → `ods`；
 * - Python：`python/` 之后的包路径，如 `python/olist/ods` → `olist_ods`；
 * - SQL：`sqls/` 或 `sql/` 之后的目录，如 `sqls/ods/daily` → `ods_daily`、`sql/hive/dwd` → `hive_dwd`；
 * - 代码区之外（如 `jobs/`）：按项目相对目录原样连接，保证旧用例/非标准目录也有名字。
 *
 * 各段在下划线拼接前单独清洗（只保留字母数字中文下划线与横线），
 * 避免 `sanitizeDsName` 的「去掉最后一段点号后缀」语义误伤拼好的全名。
 */
import { DATAFORGE_GROUP_ID, areaOf, normalizeRelativePath, pathSegments } from '../services/projectLayout';
import type { DeployEnv } from '../utils/deployEnv';

/** 单段名称清洗：非法字符转下划线、去首尾下划线、限长 200（与 DS 名称规范一致） */
export function sanitizeNameSegment(part: string | null | undefined): string {
  const raw = (part ?? '').trim();
  if (!raw) {
    return '';
  }
  return (
    raw
      .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 200) || ''
  );
}

/** 相对路径的目录部分（`a/b/c.sql` → `a/b`；无目录返回空串） */
export function dirNameOf(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath ?? '');
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '';
}

/** 文件名去掉扩展名（类名 / sql 文件名 / 作业名） */
export function leafNameOf(fileName: string): string {
  return sanitizeNameSegment((fileName ?? '').replace(/\.[^.]+$/, ''));
}

/** 去掉 groupId 前缀（`com.dataforge.ods` → `ods`）；只去固定的项目前缀，不动子包 */
function stripGroupId(packageName: string): string {
  const trimmed = packageName.trim();
  const prefix = `${DATAFORGE_GROUP_ID}.`;
  return trimmed.toLowerCase().startsWith(prefix.toLowerCase()) ? trimmed.slice(prefix.length) : trimmed;
}

/** spark-app / flink-app 的目录：去掉 `src/main/{java,scala}` 与 groupId 目录段 */
function appSourceSegments(segments: string[]): string[] {
  const start = segments.findIndex(
    (segment, index) =>
      segment.toLowerCase() === 'src' &&
      (segments[index + 1] ?? '').toLowerCase() === 'main' &&
      ['java', 'scala'].includes((segments[index + 2] ?? '').toLowerCase())
  );
  let rest = start >= 0 ? segments.slice(start + 3) : segments;
  const groupSegments = DATAFORGE_GROUP_ID.split('.');
  if (rest.slice(0, groupSegments.length).join('.').toLowerCase() === DATAFORGE_GROUP_ID.toLowerCase()) {
    rest = rest.slice(groupSegments.length);
  }
  return rest;
}

/**
 * 名称中段：由「目录 + 可选 package 声明」推导。
 *
 * @param input.dirPath     项目相对的**目录**路径（文件请先取 dirNameOf）
 * @param input.packageName Java/Scala 源码的 package 声明；有值即按包名口径（去 groupId）
 */
export function scheduleScopeOf(input: { dirPath?: string; packageName?: string }): string {
  const pkg = (input.packageName ?? '').trim();
  if (pkg) {
    return sanitizeNameSegment(stripGroupId(pkg).replace(/\.+/g, '_'));
  }

  const dirPath = normalizeRelativePath(input.dirPath ?? '');
  if (!dirPath) {
    return '';
  }
  const area = areaOf(dirPath);
  const segments = pathSegments(dirPath);
  const rest = area ? segments.slice(1) : segments;

  if (area === 'spark-app' || area === 'flink-app') {
    return sanitizeNameSegment(appSourceSegments(rest).join('_'));
  }
  return sanitizeNameSegment(rest.join('_'));
}

/** 工作流名称的公共前缀：`{项目编码}_{中段}`（环境由调用方作为后缀拼接，保持可编辑） */
export function composeWorkflowBaseName(input: { projectCode?: string; scope?: string }): string {
  return [sanitizeNameSegment(input.projectCode), sanitizeNameSegment(input.scope)].filter(Boolean).join('_');
}

/** 调度任务名称：`{项目编码}_{中段}_{环境}_{类名|sql 文件名}` */
export function composeTaskName(input: { projectCode?: string; scope?: string; env: DeployEnv; leaf: string }): string {
  return [
    sanitizeNameSegment(input.projectCode),
    sanitizeNameSegment(input.scope),
    input.env,
    sanitizeNameSegment(input.leaf)
  ]
    .filter(Boolean)
    .join('_');
}
