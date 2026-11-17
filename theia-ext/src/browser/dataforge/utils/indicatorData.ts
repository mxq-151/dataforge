/**
 * 指标模块的数据获取参数与响应转换（纯函数，便于单测）。
 *
 * 约定：
 * - 这里只做「请求参数拼装 / 响应归一化 / 展示文案推导」，不包含任何示例或兜底业务数据；
 * - 后端返回空集合时原样返回空集合，由界面展示「暂无数据」；
 * - 响应缺字段时只做类型安全的空值归一（records=[]、total=0），不填充假记录。
 */
import type { IndicatorVO } from '../api/indicator';
import type { PageResult } from '../api/types';

export interface IndicatorListQuery {
  current?: number;
  size?: number;
  projectCode?: string;
  topic?: string;
  keyword?: string;
}

/** 拼装 GET /api/metadata/indicators/list 的 query（只带有效筛选值） */
export function buildIndicatorListQuery(query: IndicatorListQuery): Record<string, string> {
  const qs: Record<string, string> = {};
  if (query.current !== undefined) {
    qs.current = String(query.current);
  }
  if (query.size !== undefined) {
    qs.size = String(query.size);
  }
  if (query.projectCode) {
    qs.projectCode = query.projectCode;
  }
  if (query.topic) {
    qs.topic = query.topic;
  }
  if (query.keyword) {
    qs.keyword = query.keyword;
  }
  return qs;
}

export interface NormalizedIndicatorPage {
  records: IndicatorVO[];
  total: number;
}

/**
 * 归一化分页响应。
 * 后端 data 为 null / 字段缺失时按「空数据」处理（records=[]、total=0），
 * 空数据就是空数据，不做示例填充。
 */
export function normalizeIndicatorPage(data: PageResult<IndicatorVO> | null | undefined): NormalizedIndicatorPage {
  const records = Array.isArray(data?.records) ? data!.records : [];
  const total = typeof data?.total === 'number' && Number.isFinite(data.total) ? data.total : records.length;
  return { records, total };
}

/** 从指标记录里提取去重、排序后的主题域（空主题域不参与） */
export function extractTopics(records: IndicatorVO[] | null | undefined): string[] {
  const topicSet = new Set<string>();
  (records ?? []).forEach(record => {
    if (record.topic) {
      topicSet.add(record.topic);
    }
  });
  return Array.from(topicSet).sort();
}

/** 刷新策略展示文案；无配置时显示 '-'，不构造默认值 */
export function formatRefreshText(indicator: Pick<IndicatorVO, 'refreshInterval' | 'refreshUnit' | 'refreshDesc'>): string {
  if (!indicator.refreshInterval) {
    return '-';
  }
  const unit = indicator.refreshUnit || '';
  const desc = indicator.refreshDesc ? ` (${indicator.refreshDesc})` : '';
  return `${indicator.refreshInterval} ${unit}${desc}`.trim();
}
