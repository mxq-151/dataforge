import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Eye,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Square,
  Trash2,
  Workflow
} from 'lucide-react';
import { useToast } from '../../components/Toast';
import { dataIntegrationService } from '../../services/data-integration-service';
import type { IntegrationOptionsVO, IntegrationTaskVO } from '../../api/dataIntegration';
import { StatusBadge, formatTime, typeLabel } from './integration-shared';
import { DetailDrawer } from './DataIntegrationDetailDrawer';
import { TaskEditor } from './DataIntegrationTaskEditor';
import './DataIntegrationPanel.css';

// ------------------------------------------------------------------ 主面板

const DataIntegrationPanel: React.FC = () => {
  const toast = useToast();
  const [options, setOptions] = useState<IntegrationOptionsVO | null>(null);
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<IntegrationTaskVO[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize] = useState(10);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [editor, setEditor] = useState<{ task: IntegrationTaskVO | null } | null>(null);

  const [filters, setFilters] = useState({
    keyword: '',
    status: '',
    clusterType: '',
    sourceType: '',
    targetType: ''
  });
  const [appliedFilters, setAppliedFilters] = useState(filters);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await dataIntegrationService.list({
        current: page,
        size: pageSize,
        ...appliedFilters
      });
      setTasks(res.data.records || []);
      setTotal(res.data.total || 0);
    } catch {
      setTasks([]);
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, appliedFilters]);

  /**
   * 拉取数据集成配置（数据源/集群/状态等枚举）。
   *
   * 这些枚举是「新建任务」与四个筛选下拉的唯一数据来源：早期实现只在挂载时拉一次，
   * 失败后把 options 留在 null（异常被静默吞掉），于是新建按钮被 `disabled={!options}`
   * 永久锁死、四个下拉永远只有占位项，且界面没有任何提示 —— 用户看到的就是
   * 「按钮和下拉都不可用」。这里显式维护 loading/error 并返回结果，供按钮点击时重试。
   */
  const loadOptions = useCallback(async (): Promise<IntegrationOptionsVO | null> => {
    setOptionsLoading(true);
    try {
      const res = await dataIntegrationService.getOptions();
      setOptions(res.data);
      setOptionsError(null);
      return res.data;
    } catch (e) {
      setOptions(null);
      setOptionsError(e instanceof Error ? e.message : '数据集成配置加载失败');
      return null;
    } finally {
      setOptionsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOptions();
  }, [loadOptions]);

  useEffect(() => {
    loadTasks();
  }, [loadTasks]);

  const pages = Math.max(1, Math.ceil(total / pageSize));

  /**
   * 打开新建弹窗。配置缺失时先重试拉取（而不是把按钮永久禁用），
   * 重试成功才打开编辑器，失败则由上方错误条展示真实原因。
   */
  const handleCreate = async () => {
    if (options) {
      setEditor({ task: null });
      return;
    }
    const data = await loadOptions();
    if (data) setEditor({ task: null });
  };

  const applyFilters = () => {
    setPage(1);
    setAppliedFilters({ ...filters });
  };

  const resetFilters = () => {
    const empty = { keyword: '', status: '', clusterType: '', sourceType: '', targetType: '' };
    setFilters(empty);
    setAppliedFilters(empty);
    setPage(1);
  };

  const handleSubmit = async (task: IntegrationTaskVO) => {
    setBusyId(task.id);
    try {
      const res = await dataIntegrationService.submit(task.id);
      toast.info(res.data.message || '已上线');
      await loadTasks();
    } catch {
      await loadTasks();
    } finally {
      setBusyId(null);
    }
  };

  const handleOffline = async (task: IntegrationTaskVO) => {
    if (!window.confirm(`确定下线任务「${task.taskName}」？将调用集群接口取消/停止作业。`)) return;
    setBusyId(task.id);
    try {
      const res = await dataIntegrationService.offline(task.id);
      toast.info(res.data.message || '已下线');
      await loadTasks();
    } catch {
      await loadTasks();
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (task: IntegrationTaskVO) => {
    if (!window.confirm(`确定删除任务「${task.taskName}」？提交记录一并删除。`)) return;
    setBusyId(task.id);
    try {
      await dataIntegrationService.remove(task.id);
      toast.info('任务已删除');
      if (detailId === task.id) setDetailId(null);
      await loadTasks();
    } catch {
      // 全局提示
    } finally {
      setBusyId(null);
    }
  };

  const statusOptions = useMemo(() => options?.statuses || [], [options]);

  const activeDetailId = detailId;

  return (
    <div className={`data-integration ${activeDetailId ? 'data-integration--with-drawer' : ''}`}>
      <div className="di-main">
        <header className="di-header">
          <div className="di-header__title">
            <Workflow size={18} />
            <span>数据集成</span>
            <span className="di-header__sub">源端 → 目标端，一键上线 Flink CDC 作业</span>
          </div>
          <div className="di-header__actions">
            <button className="di-btn di-btn--secondary" onClick={loadTasks} disabled={loading}>
              <RefreshCw size={13} className={loading ? 'di-spin' : ''} /> 刷新
            </button>
            <button
              className="di-btn di-btn--primary"
              onClick={handleCreate}
              disabled={optionsLoading}
              title={!options && !optionsLoading ? '配置加载失败，点击重试' : undefined}
            >
              <Plus size={14} /> 新建任务
            </button>
          </div>
        </header>

        {optionsError && (
          <div className="di-banner di-alert di-alert--error" role="alert">
            <AlertTriangle size={12} />
            <span>数据集成配置加载失败：{optionsError}</span>
            <button className="di-btn di-btn--secondary di-btn--xs" onClick={() => void loadOptions()} disabled={optionsLoading}>
              {optionsLoading ? '重试中...' : '重试'}
            </button>
          </div>
        )}

        <div className="di-filters">
          <div className="di-search">
            <Search size={13} />
            <input
              className="di-search__input"
              placeholder="搜索任务名称 / 编码"
              value={filters.keyword}
              onChange={e => setFilters(prev => ({ ...prev, keyword: e.target.value }))}
              onKeyDown={e => {
                if (e.key === 'Enter') applyFilters();
              }}
            />
          </div>
          <select
            className="di-input di-select"
            value={filters.status}
            disabled={!options}
            onChange={e => setFilters(prev => ({ ...prev, status: e.target.value }))}
          >
            <option value="">全部状态</option>
            {statusOptions.map(item => (
              <option key={item.code} value={item.code}>
                {item.label}
              </option>
            ))}
          </select>
          <select
            className="di-input di-select"
            value={filters.clusterType}
            disabled={!options}
            onChange={e => setFilters(prev => ({ ...prev, clusterType: e.target.value }))}
          >
            <option value="">全部集群</option>
            {(options?.clusterTypes || []).map(item => (
              <option key={item.code} value={item.code}>
                {item.label}
              </option>
            ))}
          </select>
          <select
            className="di-input di-select"
            value={filters.sourceType}
            disabled={!options}
            onChange={e => setFilters(prev => ({ ...prev, sourceType: e.target.value }))}
          >
            <option value="">全部源端</option>
            {(options?.sourceTypes || []).map(item => (
              <option key={item.code} value={item.code}>
                {item.label}
              </option>
            ))}
          </select>
          <select
            className="di-input di-select"
            value={filters.targetType}
            disabled={!options}
            onChange={e => setFilters(prev => ({ ...prev, targetType: e.target.value }))}
          >
            <option value="">全部目标端</option>
            {(options?.targetTypes || []).map(item => (
              <option key={item.code} value={item.code}>
                {item.label}
              </option>
            ))}
          </select>
          <button className="di-btn di-btn--primary di-btn--xs" onClick={applyFilters}>
            查询
          </button>
          <button className="di-btn di-btn--ghost di-btn--xs" onClick={resetFilters}>
            重置
          </button>
        </div>

        <div className="di-table-wrap">
          <table className="di-table">
            <thead>
              <tr>
                <th>任务名称</th>
                <th>所属项目</th>
                <th>源端 → 目标端</th>
                <th>表数量</th>
                <th>运行集群</th>
                <th>状态</th>
                <th>读写并行度</th>
                <th>更新时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && tasks.length === 0 ? (
                <tr>
                  <td colSpan={9} className="di-table__empty">
                    加载中...
                  </td>
                </tr>
              ) : tasks.length === 0 ? (
                <tr>
                  <td colSpan={9} className="di-table__empty">
                    暂无数据集成任务，点击右上角「新建任务」开始
                  </td>
                </tr>
              ) : (
                tasks.map(task => (
                  <tr key={task.id}>
                    <td>
                      <button className="di-table__link" onClick={() => setDetailId(task.id)}>
                        {task.taskName}
                      </button>
                      <div className="di-table__code">{task.taskCode}</div>
                    </td>
                    <td>
                      {task.projectId ? (
                        <span title={task.projectCode || ''}>
                          {task.projectName || task.projectCode}
                          {task.projectName && task.projectCode ? <div className="di-table__code">{task.projectCode}</div> : null}
                        </span>
                      ) : (
                        <span className="di-form__hint di-form__hint--warn">未设置</span>
                      )}
                    </td>
                    <td>
                      <div className="di-table__flow">
                        <span className="di-table__type">{typeLabel(options, task.sourceType)}</span>
                        <ArrowLeftRight size={11} />
                        <span className="di-table__type">{typeLabel(options, task.targetType)}</span>
                      </div>
                    </td>
                    <td className="di-table__num">{task.tableCount || task.tables?.length || 0}</td>
                    <td className="di-table__type">{task.clusterType}</td>
                    <td>
                      <StatusBadge status={task.status} label={task.statusLabel} />
                    </td>
                    <td className="di-table__num">
                      读 {task.readParallelism} / 写 {task.writeParallelism}
                    </td>
                    <td className="di-table__time">{formatTime(task.updateTime)}</td>
                    <td>
                      <div className="di-table__actions">
                        <button className="di-btn di-btn--ghost di-btn--xs" onClick={() => setDetailId(task.id)}>
                          <Eye size={12} /> 详情
                        </button>
                        <button
                          className="di-btn di-btn--success di-btn--xs"
                          disabled={task.status === 'PUBLISHED' || task.status === 'RUNNING' || busyId === task.id}
                          title={task.status === 'PUBLISHED' || task.status === 'RUNNING' ? '请先下线' : '上线'}
                          onClick={() => handleSubmit(task)}
                        >
                          <Play size={12} /> 上线
                        </button>
                        <button
                          className="di-btn di-btn--warning di-btn--xs"
                          disabled={task.status === 'DRAFT' || task.status === 'OFFLINE' || busyId === task.id}
                          title={task.status === 'DRAFT' || task.status === 'OFFLINE' ? '任务未上线或已下线' : '下线'}
                          onClick={() => handleOffline(task)}
                        >
                          <Square size={12} /> 下线
                        </button>
                        <button
                          className="di-btn di-btn--ghost di-btn--xs"
                          disabled={busyId === task.id}
                          onClick={() => setEditor({ task })}
                        >
                          <Pencil size={12} /> 编辑
                        </button>
                        <button
                          className="di-btn di-btn--danger di-btn--xs"
                          disabled={task.status === 'PUBLISHED' || task.status === 'RUNNING' || busyId === task.id}
                          title={task.status === 'PUBLISHED' || task.status === 'RUNNING' ? '请先下线' : '删除'}
                          onClick={() => handleDelete(task)}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <footer className="di-pagination">
          <span className="di-pagination__total">共 {total} 条</span>
          <button className="di-pagination__btn" disabled={page <= 1 || loading} onClick={() => setPage(prev => Math.max(1, prev - 1))}>
            <ChevronLeft size={14} />
          </button>
          <span className="di-pagination__page">
            {page} / {pages}
          </span>
          <button
            className="di-pagination__btn"
            disabled={page >= pages || loading}
            onClick={() => setPage(prev => Math.min(pages, prev + 1))}
          >
            <ChevronRight size={14} />
          </button>
        </footer>
      </div>

      {activeDetailId !== null && (
        <DetailDrawer
          taskId={activeDetailId}
          options={options}
          onClose={() => setDetailId(null)}
          onChanged={loadTasks}
          onEdit={task => setEditor({ task })}
        />
      )}

      {editor && options && <TaskEditor options={options} task={editor.task} onClose={() => setEditor(null)} onSaved={loadTasks} />}
    </div>
  );
};

export default DataIntegrationPanel;
