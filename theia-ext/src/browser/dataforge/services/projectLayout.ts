/**
 * 项目目录结构与数仓分层规则的纯函数实现（不依赖 Theia / React，便于单测）。
 *
 * 代码区（允许提交调度）：
 * - sql/<engine>/<layer>/... 与 sqls/<layer>/...（兼容旧目录）
 * - python/<env>/<layer>/...
 * - spark-app/...  与 flink-app/...
 * 环境区：
 * - python/<env>/ 下不在 ods|dwd|dws|dim|ads 内的内容（venv 内部文件），以及 site-packages/__pycache__ 等
 * 其他目录（docs/、ddls/、项目根散落文件）都不是数据开发代码，不允许提交调度。
 */
import { firstPackageOf as firstPackageOfCode, packageOfSource as packageOfSourceCode } from '../../../common/package-name';

/** 数仓分层（最短合法包名的第三段，也是提交闸门要求出现的目录名） */
export const WAREHOUSE_LAYERS = ['ods', 'dwd', 'dws', 'dim', 'ads'] as const;
export type WarehouseLayer = (typeof WAREHOUSE_LAYERS)[number];

/** 允许提交调度的顶层目录（sql/ 为 code-agent 产物目录，sqls/ 兼容旧项目） */
export const CODE_AREAS = ['sql', 'sqls', 'python', 'spark-app', 'flink-app'] as const;
export type CodeArea = (typeof CODE_AREAS)[number];

/** 打包/编译框架：spark-app 与 flink-app 各自独立 Maven 工程 */
export const APP_AREAS = ['spark-app', 'flink-app'] as const;
export type BuildFramework = 'spark' | 'flink';

/** venv 内部特征目录：出现在 python 下时一律视为环境区 */
const VENV_MARKERS = new Set(['site-packages', '__pycache__', '.venv', 'venv', 'scripts', 'lib', 'include']);

/** 统一分隔符与大小写比较前的规范形式：反斜杠转 /、去 ./ 前缀、压缩重复分隔符 */
export function normalizeRelativePath(input: string): string {
  return input
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
}

/** 路径分段（保留原始大小写） */
export function pathSegments(input: string): string[] {
  return normalizeRelativePath(input).split('/').filter(Boolean);
}

const isLayer = (segment: string | undefined): segment is WarehouseLayer =>
  !!segment && (WAREHOUSE_LAYERS as readonly string[]).includes(segment.toLowerCase());

/** 目录名是否属于允许提交的顶层代码区 */
export function areaOf(relativePath: string): CodeArea | undefined {
  const first = pathSegments(relativePath)[0]?.toLowerCase();
  return (CODE_AREAS as readonly string[]).includes(first ?? '') ? (first as CodeArea) : undefined;
}

export interface LayerHit {
  layer: WarehouseLayer;
  /** 命中的分段下标（文件名不算） */
  index: number;
}

/** 质检 SQL 目录：{业务}_quality（如 olist_quality）；旧式 quality 目录不再兼容。 */
export function isQualityDirectory(segment: string | undefined): boolean {
  const normalized = String(segment ?? '').toLowerCase();
  return /^[a-z0-9][a-z0-9_-]*_quality$/.test(normalized);
}

/**
 * 从路径中识别数仓分层目录。
 * - 只看目录段，文件名里带 ods 不算；
 * - 支持嵌套更深（sqls/ods/daily/x.sql、spark-app/src/main/java/com/dataforge/ods/job/X.java）；
 * - `sql/{engine}/{业务}_quality/{ruleCode}.sql` 无分层目录段：文件名带 `<layer>_` 前缀时按前缀推导，
 *   否则（规范的规则编码命名）不作分层推导，由 classifyCodePath 按合法质检目录放行；
 * - 大小写不敏感，反斜杠路径先规范化。
 */
export function detectLayer(relativePath: string): LayerHit | undefined {
  const segments = pathSegments(relativePath);
  const area = areaOf(relativePath);
  if (area === 'sql') {
    if (segments.length < 4) return undefined;
    const dir = (segments[2] ?? '').toLowerCase();
    if (!dir || isLayer(dir) || dir === 'quality') return undefined; // 旧式 layer/quality 目录不再兼容
    if (!isQualityDirectory(dir)) {
      // 新规范 sql/<engine>/<db>/<target_table>.sql：从库目录分层（olist_dwd → dwd）推导
      const tokens = dir.split(/[_-]+/).filter(Boolean);
      for (const token of [tokens[tokens.length - 1], tokens[0]]) {
        if (isLayer(token)) return { layer: token, index: 2 };
      }
    }
    // 库目录无分层后缀（或 {业务}_quality 目录）时按文件名层前缀推导；规则编码命名不推导
    const fileName = segments[segments.length - 1] ?? '';
    const match = /^(ods|dwd|dws|dim|ads)_/i.exec(fileName);
    if (match) {
      return { layer: match[1]!.toLowerCase() as WarehouseLayer, index: segments.length - 1 };
    }
    return undefined;
  }
  const start = area ? 1 : 0;
  for (let i = start; i < segments.length - 1; i++) {
    if (isLayer(segments[i])) {
      return { layer: segments[i].toLowerCase() as WarehouseLayer, index: i };
    }
  }
  return undefined;
}

/**
 * 是否 python 环境区（venv 性质）内部文件。
 * 判定依据：`python/<env>/<layer>/...` 才是代码；`python/<env>` 下其余内容、以及
 * site-packages/__pycache__/.venv/lib/scripts 等 venv 特征目录都算环境区。
 */
export function isVenvInternal(relativePath: string): boolean {
  const segments = pathSegments(relativePath);
  if (areaOf(relativePath) !== 'python') {
    return false;
  }
  const lowered = segments.map(segment => segment.toLowerCase());
  if (lowered.some(segment => VENV_MARKERS.has(segment))) {
    return true;
  }
  // python/<env>/<layer>/file → 代码；python/<env>/file 或 python/test/... → 环境
  return !isLayer(segments[2]) || segments.length < 4;
}

/**
 * 递归扫描时是否跳过该目录（venv 内部特征目录文件量巨大，不逐个列出）。
 * 只跳过明确的 venv 内部目录；python/<env> 本身仍会进入，以便把散落文件标为不可提交。
 */
export function shouldSkipDirectory(relativePath: string): boolean {
  if (areaOf(relativePath) !== 'python') {
    return false;
  }
  const segments = pathSegments(relativePath).map(segment => segment.toLowerCase());
  return segments.some(segment => VENV_MARKERS.has(segment));
}

export interface GateDecision {
  submittable: boolean;
  area?: CodeArea;
  layer?: WarehouseLayer;
  /** 不可提交的具体原因（界面逐项展示） */
  reason?: string;
}

export const GATE_REASON = {
  outsideArea: '不在可提交目录（sql/、sqls/、python/、spark-app/、flink-app/）下',
  venv: '位于 python 虚拟环境目录（仅 python/<环境>/ods|dwd|dws|dim|ads 为代码区）',
  noLayer: '路径中缺少数仓分层目录（ods/dwd/dws/dim/ads）'
} as const;

/**
 * 提交调度闸门：只有代码区 + 数仓分层目录下的数据开发代码才可提交。
 * 质检 SQL（`sql/{engine}/{业务}_quality/<ruleCode>.sql`）文件名即规则编码、无分层前缀，
 * 质检目录本身即合法代码区，可提交但不参与 ETL 的分层一致性校验。
 * Windows 反斜杠、大小写差异都在 normalizeRelativePath / lowercase 里统一处理。
 */
export function classifyCodePath(relativePath: string): GateDecision {
  const area = areaOf(relativePath);
  if (!area) {
    return { submittable: false, reason: GATE_REASON.outsideArea };
  }
  if (isVenvInternal(relativePath)) {
    return { submittable: false, area, reason: GATE_REASON.venv };
  }
  const hit = detectLayer(relativePath);
  if (!hit) {
    const segments = pathSegments(relativePath);
    const isQualitySql = area === 'sql' && segments.length >= 4 && isQualityDirectory(segments[2]);
    if (isQualitySql) {
      return { submittable: true, area };
    }
    return { submittable: false, area, reason: GATE_REASON.noLayer };
  }
  return { submittable: true, area, layer: hit.layer };
}

/** spark-app / flink-app：编译打包时据此选择框架与 pom */
export function buildFrameworkOf(relativePath: string): BuildFramework | undefined {
  const area = areaOf(relativePath);
  if (area === 'spark-app') {
    return 'spark';
  }
  if (area === 'flink-app') {
    return 'flink';
  }
  return undefined;
}

/** 包名：com.dataforge 是 groupId，第三段必须是 ods|dwd|dws|dim|ads，之后允许任意子包 */
export const DATAFORGE_GROUP_ID = 'com.dataforge';

const PACKAGE_PATTERN = /^com\.dataforge\.(ods|dwd|dws|dim|ads)(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export function isValidDataForgePackage(packageName: string): boolean {
  return PACKAGE_PATTERN.test((packageName ?? '').trim());
}

/** 包名里的数仓分层（合法包名才有值） */
export function layerOfPackage(packageName: string): WarehouseLayer | undefined {
  const match = /^com\.dataforge\.(ods|dwd|dws|dim|ads)(?:\.|$)/i.exec((packageName ?? '').trim());
  return match ? (match[1].toLowerCase() as WarehouseLayer) : undefined;
}

/** Java/Scala 源码的 package 声明（无声明返回空串；连续 package 子句按嵌套拼接） */
export function packageOfSource(code: string): string {
  return packageOfSourceCode(code);
}

/**
 * 第一条 package 子句（命名中段口径）。
 *
 * 工作流名 / 任务名 / 资源中心目录的中段沿用历史行为：只看第一条 package 声明
 * （`com.dataforge.ods.send` → `ods_send`）。运行主类才用拼接后的完整包名
 * （见 common/package-name.ts），两者不能混用——否则误留的第二条 package 会把
 * 名称撑成 `ods_send_com_demo_producer` 这类长串。
 */
export function firstPackageOf(code: string): string {
  return firstPackageOfCode(code);
}

export const PACKAGE_RULE_HINT = '包名必须形如 com.dataforge.ods[.子包]（第三段为 ods/dwd/dws/dim/ads）';
