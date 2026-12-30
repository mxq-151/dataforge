/**
 * 提交调度闸门的文件级判定（纯逻辑，服务端扫描与单测共用）。
 *
 * 判定顺序：扩展名 → 目录/分层闸门（projectLayout.classifyCodePath）→ Java/Scala 包名规则。
 * 不可提交时 taskType 为 undefined，reason 必须是具体原因，界面逐项展示。
 */
import { ScheduleFile } from './task-node';
import { PACKAGE_RULE_HINT, classifyCodePath, isQualityDirectory, isValidDataForgePackage, layerOfPackage, packageOfSource, pathSegments } from '../services/projectLayout';
import { parseFileHeader } from '../utils/fileHeader';
import { parseTableName, TABLE_LAYERS } from '../utils/tableConvention';

const HEADER_ENGINES = new Set(['hive', 'spark', 'flink', 'doris', 'starrocks', 'clickhouse', 'mysql', 'pg']);

export type FileTaskType = 'SQL' | 'PYTHON' | 'SHELL' | 'SPARK' | 'FLINK';

/** 扩展名 → 默认任务类型（Java/Scala 再按 spark-app / flink-app 区分） */
export const SUBMITTABLE_EXT: Record<string, FileTaskType> = {
  sql: 'SQL',
  py: 'PYTHON',
  sh: 'SHELL',
  bash: 'SHELL',
  java: 'SPARK',
  scala: 'SPARK'
};

export const SUPPORTED_EXT_REASON = '仅支持 .sql / .py / .sh / .bash / .java / .scala';

/** 源码路径中 `src/main/{java,scala}` 之后的目录 → 期望 package（Java/Scala 包路径与目录一致）。 */
function expectedPackageOfSourcePath(relativePath: string): string {
  const segments = pathSegments(relativePath);
  const srcIndex = segments.findIndex(
    (segment, index) =>
      segment.toLowerCase() === 'src' &&
      (segments[index + 1] ?? '').toLowerCase() === 'main' &&
      ['java', 'scala'].includes((segments[index + 2] ?? '').toLowerCase())
  );
  if (srcIndex < 0) return '';
  return segments.slice(srcIndex + 3, -1).join('.').toLowerCase();
}

/** sql/{engine}/{业务}_quality/*.sql 质检 SQL 无分层目录与 @layer 锚点（文件名=规则编码，带层前缀时仅用于推导分层），不参与 ETL 分层一致性校验。 */
function isQualitySqlPath(relativePath: string): boolean {
  const segments = pathSegments(relativePath);
  return (segments[0] ?? '').toLowerCase() === 'sql' && isQualityDirectory(segments[2]);
}

/** sql/{engine}/{db}/<target_table>.sql 的库目录（质检目录除外）。 */
function sqlPathDatabaseOf(relativePath: string): string | undefined {
  const segments = pathSegments(relativePath);
  if ((segments[0] ?? '').toLowerCase() !== 'sql' || segments.length < 4) return undefined;
  const dir = (segments[2] ?? '').toLowerCase();
  if (!dir || isQualityDirectory(dir)) return undefined;
  return dir;
}

/** 从 SQL VDS 锚点解析 @layer、@entity 表名层前缀与 @entity 数据库。 */
function sqlLayerAnchorsOf(code: string): { layer?: string; entityLayer?: string; entityDb?: string } {
  const layerMatch = /^\s*--\s*@layer\s*:\s*([^\s]+)/mi.exec(code);
  const entityMatch = /^\s*--\s*@entity\s*:\s*([^\s（(]+)/mi.exec(code);
  const layer = layerMatch ? layerMatch[1]!.trim().toLowerCase() : undefined;
  const entityToken = entityMatch ? entityMatch[1]!.replace(/[`"']/g, '').toLowerCase() : undefined;
  const entityLayer = entityToken ? parseTableName(entityToken).layerCode ?? undefined : undefined;
  const dot = entityToken?.lastIndexOf('.') ?? -1;
  const entityDb = dot > 0 ? entityToken!.slice(0, dot) : undefined;
  return {
    ...(layer ? { layer } : {}),
    ...(entityLayer ? { entityLayer } : {}),
    ...(entityDb ? { entityDb } : {})
  };
}

export interface GateInput {
  path: string;
  relativePath: string;
  name: string;
  ext: string;
  size: number;
  /** Java/Scala 源码正文；提供后才会做包名校验 */
  code?: string;
}

/** 单个文件的完整闸门判定 */
export function classifyScheduleFile(input: GateInput): ScheduleFile {
  const base = { path: input.path, relativePath: input.relativePath, name: input.name, ext: input.ext, size: input.size };
  const taskType = SUBMITTABLE_EXT[input.ext];
  if (!taskType) {
    return { ...base, reason: SUPPORTED_EXT_REASON };
  }

  const gate = classifyCodePath(input.relativePath);
  if (!gate.submittable) {
    return { ...base, reason: gate.reason };
  }

  // spark-app / flink-app 各自独立打包，决定后续编译框架与 DS 任务类型
  let resolved: FileTaskType = taskType;
  if ((input.ext === 'java' || input.ext === 'scala') && gate.area === 'flink-app') {
    resolved = 'FLINK';
  }

  if ((input.ext === 'java' || input.ext === 'scala') && input.code !== undefined) {
    const packageName = packageOfSource(input.code);
    if (!isValidDataForgePackage(packageName)) {
      return {
        ...base,
        reason: packageName ? `包名不符合规则：${packageName}（${PACKAGE_RULE_HINT}）` : `缺少 package 声明（${PACKAGE_RULE_HINT}）`
      };
    }
    const packageLayer = layerOfPackage(packageName);
    if (gate.layer && packageLayer && packageLayer !== gate.layer) {
      return {
        ...base,
        reason: `包名分层（${packageLayer}）与路径分层目录（${gate.layer}）不一致`
      };
    }
    const expectedPackage = expectedPackageOfSourcePath(input.relativePath);
    if (expectedPackage && packageName.trim().toLowerCase() !== expectedPackage) {
      return {
        ...base,
        reason: `包名（${packageName}）与源码目录（${expectedPackage}）不一致`
      };
    }
  }

  // 代码头 @引擎 与落位目录/工程一致性（仅在提供正文且声明了 @引擎 时校验）
  if (input.code !== undefined) {
    const engine = parseFileHeader(input.code)?.engine?.trim();
    if (engine) {
      if (!HEADER_ENGINES.has(engine)) {
        return { ...base, reason: `代码头 @引擎=${engine} 非法` };
      }
      let expected = '';
      if (gate.area === 'spark-app') expected = 'spark';
      else if (gate.area === 'flink-app') expected = 'flink';
      else if (gate.area === 'sql' && input.relativePath.replace(/\\/g, '/').startsWith('sql/')) {
        expected = (input.relativePath.replace(/\\/g, '/').split('/')[1] ?? '').toLowerCase();
      }
      if (expected && engine !== expected) {
        return { ...base, reason: `代码头 @引擎=${engine} 与落位目录/工程（期望 ${expected}）不一致` };
      }
    }
  }

  // SQL 库/分层一致性：路径库目录与 @entity 数据库一致；库分层、表名层前缀与 @layer 一致。
  if (input.code !== undefined && input.ext === 'sql' && (gate.area === 'sql' || gate.area === 'sqls') && !isQualitySqlPath(input.relativePath)) {
    const { layer, entityLayer, entityDb } = sqlLayerAnchorsOf(input.code);
    const pathDb = sqlPathDatabaseOf(input.relativePath);
    if (pathDb && TABLE_LAYERS.has(pathDb)) {
      return { ...base, reason: `SQL 路径库目录不能使用层编码（${pathDb}），必须为真实数据库名（sql/{engine}/{db}/<target_table>.sql）` };
    }
    if (pathDb && entityDb && pathDb !== entityDb) {
      return { ...base, reason: `SQL 路径库目录（${pathDb}）与 @entity 数据库（${entityDb}）不一致` };
    }
    const pathLayer = gate.layer;
    if (layer && !TABLE_LAYERS.has(layer)) {
      return { ...base, reason: `@layer=${layer} 非法（只允许 ods/dim/dwd/dws/ads/dqc/tmp）` };
    }
    if (pathLayer && layer && layer !== pathLayer) {
      return { ...base, reason: `@layer（${layer}）与路径分层（${pathLayer}）不一致` };
    }
    if (pathLayer && entityLayer && entityLayer !== pathLayer) {
      return { ...base, reason: `@entity 表名层前缀（${entityLayer}）与路径分层（${pathLayer}）不一致` };
    }
    if (layer && entityLayer && layer !== entityLayer) {
      return { ...base, reason: `@layer（${layer}）与 @entity 表名层前缀（${entityLayer}）不一致` };
    }
    const fileName = input.name.replace(/\.sql$/i, '').toLowerCase();
    const fileLayer = parseTableName(fileName).layerCode ?? undefined;
    if (pathLayer && fileLayer && fileLayer !== pathLayer) {
      return { ...base, reason: `文件名层前缀（${fileLayer}）与路径分层（${pathLayer}）不一致` };
    }
  }

  return { ...base, taskType: resolved };
}
