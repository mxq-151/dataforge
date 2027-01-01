/**
 * 智能问数模块视图：左侧智能体对话，右侧问数结果看板。
 *
 * - 右侧顶部提供数据源选择框（用户决定本次问数查询哪套数据）；
 * - 右侧看板由当前会话的 data_present_result 展示方案驱动：智能体自主决定每个视图的
 *   展示方式（表格 / 柱线面积饼散点 / KPI）与布局（12 列网格的位置与大小）；
 * - 尚无展示方案但已成功执行查询时，回退展示最新查询结果的表格。
 */
import React, { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  AreaChart,
  BarChart3,
  ChevronDown,
  Database,
  Gauge,
  LayoutDashboard,
  PieChart,
  ScatterChart,
  Table2,
  TrendingUp
} from 'lucide-react';
import AIPanel from '../../components/ai/AIPanel';
import { useDataSourceCache } from '../../contexts/DataSourceContext';
import type { AgentChatBackend } from '../../components/ai/types';
import type { LLMModelConfig } from '../../types/agent-backend';
import {
  ASK_DATA_VIEW_TYPE_LABELS,
  askDataDashboardSignature,
  buildAskDataDashboard,
  collectAskDataPendingExecutions,
  type AskDataQueryResult,
  type AskDataResolvedView,
  type AskDataViewType
} from './ask-data-model';
import {
  getAskDataExecutionCacheVersion,
  getAskDataExecutionResults,
  loadAskDataExecutionResult,
  subscribeAskDataExecutionCache
} from './ask-data-executions';
import AskDataCardBody from './AskDataCardBody';
import './ask-data.css';

interface AskDataViewProps {
  chatBackend: AgentChatBackend;
  llmModels?: LLMModelConfig[];
  /** 数据源选择框当前选中项：状态提升到 AskDataSlot，与 agent 会话上下文共用。 */
  selectedDataSourceId: number | null;
  onDataSourceChange: (id: number | null) => void;
}

const VIEW_TYPE_ICONS: Record<AskDataViewType, React.ReactNode> = {
  table: <Table2 size={13} />,
  bar: <BarChart3 size={13} />,
  line: <TrendingUp size={13} />,
  area: <AreaChart size={13} />,
  pie: <PieChart size={13} />,
  scatter: <ScatterChart size={13} />,
  kpi: <Gauge size={13} />
};

function viewTitle(view: AskDataResolvedView): string {
  if (view.title) return view.title;
  if (view.type === 'table') return '数据明细';
  return ASK_DATA_VIEW_TYPE_LABELS[view.type];
}

function rowCountLabel(data: AskDataQueryResult): string {
  const total = data.rowCount ?? data.rows.length;
  if (data.truncated && total > data.rows.length) return `前 ${data.rows.length} / 共 ${total} 行`;
  return `${total} 行`;
}

const AskDataView: React.FC<AskDataViewProps> = ({
  chatBackend,
  llmModels,
  selectedDataSourceId,
  onDataSourceChange
}) => {
  const { dataSources, loading, error, refresh } = useDataSourceCache();

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 默认选中第一个数据源（与数据探索保持一致；用户可随时切换）
  useEffect(() => {
    if (dataSources.length > 0 && !selectedDataSourceId) {
      onDataSourceChange(dataSources[0].id);
    }
  }, [dataSources, selectedDataSourceId, onDataSourceChange]);

  // 仅在相关工具 part 的状态/输出变化时重建看板，避免流式文本增量触发重复解析查询结果 JSON
  const dashboardSignature = useMemo(() => askDataDashboardSignature(chatBackend.messages), [chatBackend.messages]);
  // 完整查询结果补拉缓存版本：加载完成后触发看板重算
  const executionCacheVersion = useSyncExternalStore(
    subscribeAskDataExecutionCache,
    getAskDataExecutionCacheVersion,
    getAskDataExecutionCacheVersion
  );
  const dashboard = useMemo(
    () => buildAskDataDashboard(chatBackend.messages, getAskDataExecutionResults()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dashboardSignature, executionCacheVersion]
  );
  // data_run_sql 摘要只带 preview：按 executionId 补拉完整结果（缓存负责去重/失败不重试）
  const pendingExecutionKey = useMemo(
    () =>
      collectAskDataPendingExecutions(buildAskDataDashboard(chatBackend.messages))
        .map(item => item.executionId)
        .join(','),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dashboardSignature]
  );
  useEffect(() => {
    if (!pendingExecutionKey) return;
    for (const executionId of pendingExecutionKey.split(',')) {
      void loadAskDataExecutionResult(executionId);
    }
  }, [pendingExecutionKey]);

  const subtitle = dashboard?.title
    ? dashboard.title
    : chatBackend.busy
      ? '智能体正在分析数据并生成结果…'
      : '智能体会根据数据自动选择表格或图表，并决定看板布局';

  return (
    <>
      <AIPanel
        chatBackend={chatBackend}
        llmModels={llmModels}
        moduleId="ask-data"
        projectId="__ask_data__"
      />
      <main className="ask-data-results">
        <header className="ask-data-results__header">
          <div className="ask-data-results__heading">
            <span className="ask-data-results__heading-icon">
              <LayoutDashboard size={14} />
            </span>
            <div className="ask-data-results__heading-text">
              <div className="ask-data-results__title">问数结果</div>
              <div className="ask-data-results__subtitle" title={subtitle}>
                {subtitle}
              </div>
            </div>
          </div>
          <div className="ask-data-results__ds">
            <label className="ask-data-results__ds-label" htmlFor="ask-data-datasource-select">
              数据源
            </label>
            <div className="ask-data-results__ds-box">
              <Database size={13} className="ask-data-results__ds-icon" />
              <select
                id="ask-data-datasource-select"
                className="ask-data-results__ds-select"
                value={selectedDataSourceId ?? ''}
                onChange={event => {
                  const value = Number(event.target.value);
                  onDataSourceChange(Number.isFinite(value) && value > 0 ? value : null);
                }}
                disabled={dataSources.length === 0}
                title="选择本次问数使用的数据源"
              >
                {dataSources.length === 0 && <option value="">{loading ? '加载中...' : '暂无数据源'}</option>}
                {dataSources.map(ds => (
                  <option key={ds.id} value={ds.id}>
                    {ds.datasourceName}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} className="ask-data-results__ds-caret" />
            </div>
          </div>
        </header>

        {error && dataSources.length === 0 && (
          <div className="ask-data-results__banner">数据源加载失败：{error}</div>
        )}

        <section className="ask-data-canvas">
          {!selectedDataSourceId ? (
            <div className="ask-data-empty">
              <div className="ask-data-empty__icon">
                <Database size={30} />
              </div>
              <div className="ask-data-empty__title">请选择数据源</div>
              <div className="ask-data-empty__desc">
                在右上角选择数据源，决定本次问数要查询哪套数据；随后在左侧向智能体提问。
              </div>
            </div>
          ) : !dashboard || dashboard.views.length === 0 ? (
            <div className="ask-data-empty">
              <div className="ask-data-empty__icon">
                <LayoutDashboard size={30} />
              </div>
              <div className="ask-data-empty__title">开始问数</div>
              <div className="ask-data-empty__desc">
                在左侧输入你的数据问题，智能体会查询数据，并把结果以表格或图表展示在这里。
              </div>
              <div className="ask-data-empty__examples">
                <span>例如：</span>
                <span className="ask-data-empty__example">近 7 天各渠道订单量趋势</span>
                <span className="ask-data-empty__example">各品类销售额占比</span>
                <span className="ask-data-empty__example">本月核心指标汇总</span>
              </div>
            </div>
          ) : (
            <div className="ask-data-grid">
              {dashboard.views.map(view => (
                <article
                  key={view.id}
                  className={`ask-data-card ask-data-card--${view.type}`}
                  style={{
                    gridColumn: `${view.layout.x + 1} / span ${view.layout.w}`,
                    gridRow: `${view.layout.y + 1} / span ${view.layout.h}`
                  }}
                  title={view.note || view.sql || view.title}
                >
                  <header className="ask-data-card__head">
                    <span className="ask-data-card__icon">{VIEW_TYPE_ICONS[view.type]}</span>
                    <span className="ask-data-card__title">{viewTitle(view)}</span>
                    <span className="ask-data-card__meta">
                      {view.data && <span className="ask-data-card__rows">{rowCountLabel(view.data)}</span>}
                      <span className="ask-data-card__type">{ASK_DATA_VIEW_TYPE_LABELS[view.type]}</span>
                    </span>
                  </header>
                  <div className="ask-data-card__body">
                    <AskDataCardBody view={view} />
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </main>
    </>
  );
};

export default AskDataView;
