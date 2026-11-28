/**
 * 数据资产盘点接口封装（dataforge-server /asset/inventory/*）
 *
 * ── 定位 ────────────────────────────────────────────────────
 * 资产概况看板读取服务端预聚合的盘点数据（表数量 / 占用空间 / 分层 / 业务域 /
 * 任务排行 / 增长率等），统一 suppressError: true，由面板呈现空态/错误态。
 *
 * ── 环境口径 ────────────────────────────────────────────────
 * env 由服务端按库名后缀解析，前端不自行猜测；不传表示全环境。
 */

import { request } from './index';
import type { ApiResponse } from './types';
import { DEPLOY_ENV_OPTIONS, type DeployEnv } from '../utils/deployEnv';

/**
 * 元数据标注缺口摘要（复用既有 /api/metadata/annotation-gaps）。
 * 作为治理项「未标注字段」的可核查来源，与 AssetHealthIssueVO 的治理项计数互补。
 */
export interface AnnotationGapSummary {
  /** 已扫描表数 */
  tableScanned: number;
  /** 表注释缺失（或存在无注释字段）的表数 */
  unannotatedTableCount: number;
  /** 无注释字段总数 */
  unannotatedColumnCount: number;
  /** 是否因 limit 截断 */
  truncated: boolean;
  tables: Array<{
    id: number;
    datasourceId: number;
    datasourceName: string;
    storageEngine: string;
    databaseName: string;
    tableName: string;
    tableComment: string;
    tableCommentMissing: boolean;
    columnCount: number;
    unannotatedColumnCount: number;
    unannotatedColumns: Array<{
      columnName: string;
      columnType: string;
      ordinalPosition: number;
      isPartition: number;
    }>;
  }>;
}

/** 治理项：每项都可追到具体对象，不做加权分数 */
export interface AssetHealthIssueVO {
  issueCode: string;
  issueName: string;
  /** 问题对象数量 */
  count: number;
  /** 影响面描述，如「含 12 张核心表」 */
  impact: string;
  samples: Array<{ tableMetadataId: number; databaseName: string; tableName: string }>;
}

/** 资产盘点 */
export interface AssetInventoryVO {
  totalTables: number;
  totalSizeBytes: number;
  totalColumns: number;
  /** 质检规划覆盖率（0~1，当前范围）；无「应配置质检规则」的表时为 null */
  qualityCoverageRate: number | null;
  byLayer: Array<{
    layerCode: string;
    tableCount: number;
    sizeBytes: number;
    /** 该分层的质检规划覆盖率（0~1）；无应配置表时为 null */
    qualityCoverageRate: number | null;
  }>;
  byDomain: Array<{
    domainCode: string;
    tableCount: number;
    sizeBytes: number;
    /** 该业务域（数仓）的质检规划覆盖率（0~1）；无应配置表时为 null */
    qualityCoverageRate: number | null;
  }>;
  byDatasource: Array<{ datasourceId: number; datasourceName: string; tableCount: number }>;
}

// ── 资产概况（盘点看板）──────────────────────────────────────
//
// 环境口径与库名规范同源：库名 {分层}_{业务域}_{环境}，环境后缀仅限 _prod/_gray/_test，
// 故 env 由服务端按库名解析，前端不自行猜测，避免「生产库被当测试库」这类误判。
//
// 环境是资产管理模块的**切换维度**：资产概况与资产目录两处都按选中环境取全部内容，
// 因此下列接口统一接受可选的 env 参数（不传 = 全环境，兼容既有调用）。

/** 环境码：生产 / 灰度 / 测试（与库名后缀 _prod/_gray/_test 一一对应） */
export type AssetEnvCode = DeployEnv;

/**
 * 环境切换器的取值与中文名：直接复用提交调度的环境定义，
 * 保证「库里叫什么环境」与「界面上叫什么环境」只有一处来源。
 */
export const ASSET_ENV_OPTIONS: readonly { value: AssetEnvCode; label: string }[] = DEPLOY_ENV_OPTIONS;

/**
 * 资产管理默认环境：生产。
 *
 * 与提交调度的默认值（测试，见 `DEFAULT_DEPLOY_ENV`）刻意不同 ——
 * 那是「写」的默认（选风险最低的一档），这里是「看」的默认（先看真实盘子）。
 */
export const DEFAULT_ASSET_ENV: AssetEnvCode = 'prod';

/** 按环境与项目聚合的表数量与占用空间 */
export interface AssetEnvProjectStatVO {
  env: AssetEnvCode;
  projectCode: string;
  projectName: string;
  tableCount: number;
  sizeBytes: number;
}

export interface AssetTopAssetVO {
  tableMetadataId: number;
  databaseName: string;
  tableName: string;
  env: AssetEnvCode;
  projectCode: string;
  projectName: string;
  sizeBytes: number;
  ownerName: string;
}

/** TOP 任务排行排序维度：消耗计算资源 / 运行时长 */
export type AssetTaskSortBy = 'resource' | 'duration';

export interface AssetTopComputeTaskVO {
  workflowName: string;
  nodeName: string;
  /** 任务类型（SPARK / HIVE / FLINK…） */
  taskType: string;
  projectName: string;
  /** 消耗 CPU 核·小时 */
  cpuHours: number;
  /** 内存 GB·小时 */
  memoryGbHours: number;
  /** 运行时长（秒） */
  runDurationSeconds: number;
  execCount: number;
}

/** 任务延迟率（主要指 YARN 任务）：延迟 = 实际开始晚于计划开始 */
export interface AssetTaskDelayVO {
  totalTasks: number;
  delayedTasks: number;
  /** 延迟率 0~1 */
  delayRate: number;
  /** 统计窗口（天） */
  windowDays: number;
  byQueue: Array<{ queueName: string; totalTasks: number; delayedTasks: number; delayRate: number }>;
}

/** 数据大小增长率突增表（默认阈值：增长率 > 10% 且当前大小 > 10GB） */
export interface AssetSizeGrowthVO {
  tableMetadataId: number;
  databaseName: string;
  tableName: string;
  env: AssetEnvCode;
  projectName: string;
  previousSizeBytes: number;
  currentSizeBytes: number;
  growthBytes: number;
  /** 增长率 0~1 */
  growthRate: number;
}

const BASE = '/api/asset';

function toQuery(params: Record<string, unknown>): Record<string, string> {
  const qs: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    qs[k] = String(v);
  }
  return qs;
}

export const assetCatalogApi = {
  // ── 盘点 ──────────────────────────────────────────────────

  /**
   * 盘点概况。可按「数仓名称（→ domainCode，即规范视角的业务域）」或「数仓分层（→ layerCode）」收窄：
   * 两者都不传 = 当前环境全量；同时传 = 该业务域下该分层。
   * 注意：domainCode ≠ projectCode（后者是调度项目编码，如 test_project）。
   * 选中层级下推服务端，保证「表总数 / 字段总数 / 占用空间 / 质检规划覆盖率」四项口径一致。
   */
  async getInventoryOverview(params: { projectCode?: string; domainCode?: string; layerCode?: string; env?: AssetEnvCode } = {}) {
    return request<ApiResponse<AssetInventoryVO>>(`${BASE}/inventory/overview`, {
      params: toQuery(params as Record<string, unknown>),
      suppressError: true
    });
  },

  /** 治理项清单；env 按库名后缀过滤，domainCode / layerCode 与盘点同口径收窄（规范视角选中项） */
  async getInventoryHealth(params: { env?: AssetEnvCode; domainCode?: string; layerCode?: string } = {}) {
    return request<ApiResponse<AssetHealthIssueVO[]>>(`${BASE}/inventory/health`, {
      params: toQuery(params as Record<string, unknown>),
      suppressError: true
    });
  },

  // ── 资产概况（盘点看板）──────────────────────────────────

  /** 按环境（生产 / 灰度 / 测试）与项目聚合的表数量与占用空间 */
  async getInventoryByEnvProject() {
    return request<ApiResponse<AssetEnvProjectStatVO[]>>(`${BASE}/inventory/env-project`, { suppressError: true });
  },

  /** 占用空间 TOP 资产（默认 100 条）；env 按库名后缀过滤 */
  async getTopAssets(params: { limit?: number; env?: AssetEnvCode } = {}) {
    return request<ApiResponse<AssetTopAssetVO[]>>(`${BASE}/inventory/top-assets`, {
      params: toQuery({ limit: params.limit ?? 100, env: params.env }),
      suppressError: true
    });
  },

  /** 消耗计算资源 / 运行时长 TOP 任务（默认 50 条）；env 按工作流名后缀过滤 */
  async getTopComputeTasks(params: { sortBy: AssetTaskSortBy; limit?: number; env?: AssetEnvCode }) {
    return request<ApiResponse<AssetTopComputeTaskVO[]>>(`${BASE}/inventory/top-compute`, {
      params: toQuery({ sortBy: params.sortBy, limit: params.limit ?? 50, env: params.env }),
      suppressError: true
    });
  },

  /** 任务延迟率（主要针对 YARN 任务）；env 按工作流名后缀过滤 */
  async getTaskDelayRate(params: { days?: number; env?: AssetEnvCode } = {}) {
    return request<ApiResponse<AssetTaskDelayVO>>(`${BASE}/inventory/task-delay`, {
      params: toQuery({ days: params.days ?? 30, env: params.env }),
      suppressError: true
    });
  },

  /** 数据大小增长率突增表：默认 增长率 > 10% 且当前大小 > 10GB；env 按库名后缀过滤 */
  async getSizeGrowthAnomalies(params: { growthPercent?: number; minSizeBytes?: number; env?: AssetEnvCode } = {}) {
    return request<ApiResponse<AssetSizeGrowthVO[]>>(`${BASE}/inventory/size-growth`, {
      params: toQuery({
        growthPercent: params.growthPercent ?? 10,
        minSizeBytes: params.minSizeBytes ?? 10 * 1024 ** 3,
        env: params.env
      }),
      suppressError: true
    });
  },

  /** 元数据标注缺口：既有接口，作为治理项之一接入健康度；env 按库名后缀过滤，domainCode / layerCode 同口径收窄 */
  async getAnnotationGaps(params: { current?: number; size?: number; env?: AssetEnvCode; domainCode?: string; layerCode?: string } = {}) {
    return request<ApiResponse<AnnotationGapSummary>>(`/api/metadata/annotation-gaps`, {
      params: toQuery(params as Record<string, unknown>),
      suppressError: true
    });
  }
};

export default assetCatalogApi;
