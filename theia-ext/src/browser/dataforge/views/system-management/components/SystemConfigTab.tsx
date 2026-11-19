import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Plus, Edit3, Trash2, Plug, Database, HardDrive, RefreshCw } from 'lucide-react';
import type { DataSource, DatasourceTypeMeta } from '../../../api/datasource';
import { datasourceService } from '../../../services/datasource-service';
import type { StorageConfig } from '../../../api/fileExplorer';
import { fileExplorerService } from '../../../services/file-explorer-service';
import { useToast } from '../../../components/Toast';
import { validateName } from '../../../utils/validation';

interface DataSourceFormData extends Partial<DataSource> {
  password?: string;
}

const CONNECTION_TYPE_MAP: Record<string, string> = {
  jdbc: 'JDBC',
  http: 'HTTP',
  arrow: 'Arrow Flight'
};

const DATASOURCE_TYPE_MAP: Record<string, string> = {
  mysql: 'MySQL',
  doris: 'Doris',
  clickhouse: 'ClickHouse',
  elasticsearch: 'Elasticsearch',
  starrocks: 'StarRocks',
  postgresql: 'PostgreSQL',
  hive: 'Hive'
};

// 存储引擎已合并为统一的 DatasourceType，由 /types 返回的 exec/store 描述「计算 / 存储」能力，
// 不再有独立的 storageEngine 字段（见 frontend-integration-changes.md）。

/**
 * 数据源保存告警：后端持久化成功后若连接池刷新异常，会返回 200 +
 * 「数据已保存，但连接池刷新失败：…」。这类消息必须按「已保存 + 告警」提示。
 */
function extractDatasourceSaveWarning(message?: string): string {
  const text = (message || '').trim();
  if (!text) return '';
  return /数据已保存|已保存[，,].*失败|刷新失败/.test(text) ? text : '';
}

/** 数据源连接测试状态：HBase 不走 JDBC 池，按后端类型化状态分别给文案，不统一显示「连接失败」。 */
function describeDatasourceTestResult(data?: {
  success?: boolean;
  message?: string;
  status?: string;
  costTime?: string;
}): { ok: boolean; text: string } {
  const status = (data?.status || '').toUpperCase();
  const message = (data?.message || '').trim();
  if (status === 'ZOOKEEPER_UNREACHABLE') {
    return { ok: false, text: `ZooKeeper 不可达${message ? `：${message}` : '：请检查 ZK 地址、端口与网络连通性'}` };
  }
  if (status === 'HBASE_NOT_READY') {
    return {
      ok: false,
      text: `HBase 未就绪${message ? `：${message}` : '：ZooKeeper 可达，但 HBase Master/RegionServer 未就绪'}`
    };
  }
  if (status === 'OK' || data?.success) {
    return { ok: true, text: message || `连接成功${data?.costTime ? `（${data.costTime}）` : ''}` };
  }
  return { ok: false, text: message || '连接测试失败' };
}

type ConfigSubTab = 'datasource' | 'storage';

interface ConfirmModalState {
  visible: boolean;
  title: string;
  message: string;
  onConfirm: () => void;
}

const SystemConfigTab: React.FC = () => {
  const toast = useToast();
  const [activeSubTab, setActiveSubTab] = useState<ConfigSubTab>('datasource');

  const [dsList, setDsList] = useState<DataSource[]>([]);
  const [dsTotal, setDsTotal] = useState(0);
  const [dsPage, setDsPage] = useState(1);
  const [dsLoading, setDsLoading] = useState(false);
  const [dsTypes, setDsTypes] = useState<DatasourceTypeMeta[]>([]);
  const [connectionTypes, setConnectionTypes] = useState<string[]>([]);
  const [dsDialogOpen, setDsDialogOpen] = useState(false);
  const [dsDialogTitle, setDsDialogTitle] = useState('新增数据源');
  const [dsForm, setDsForm] = useState<DataSourceFormData>({
    datasourceName: '',
    datasourceType: '',
    connectionType: '',
    url: '',
    databaseName: [],
    username: '',
    password: '',
    extraParams: '',
    description: ''
  });
  // 可访问数据库选择模态（从列表"可访问数据库"列打开）
  const [availableDatabasesFromApi, setAvailableDatabasesFromApi] = useState<string[]>([]);
  const [loadingDatabases, setLoadingDatabases] = useState(false);
  const [dbAccessModal, setDbAccessModal] = useState<{ visible: boolean; row: DataSource | null }>({ visible: false, row: null });
  const [dbAccessSelected, setDbAccessSelected] = useState<string[]>([]);
  const [dbAccessSaving, setDbAccessSaving] = useState(false);

  // 编辑模态"测试连接"状态：'idle' | 'testing' | 'success' | 'failed'
  const [dsTestStatus, setDsTestStatus] = useState<'idle' | 'testing' | 'success' | 'failed'>('idle');
  const [dsTestMessage, setDsTestMessage] = useState<string>('');
  const [stList, setStList] = useState<StorageConfig[]>([]);
  const [stTotal, setStTotal] = useState(0);
  const [stPage, setStPage] = useState(1);
  const [stLoading, setStLoading] = useState(false);
  const [stTypeOptions, setStTypeOptions] = useState<string[]>([]);
  const [stDialogOpen, setStDialogOpen] = useState(false);
  const [stDialogTitle, setStDialogTitle] = useState('新增存储');
  const [stForm, setStForm] = useState<Partial<StorageConfig> & { accessKey?: string; secretKey?: string }>({
    storageName: '',
    storageType: 'hdfs',
    endpoint: '',
    bucketName: '',
    accessKey: '',
    secretKey: '',
    rootPath: '/',
    localMountPath: '',
    extraParams: ''
  });
  const [extraParams, setExtraParams] = useState<{ key: string; value: string }[]>([]);

  const [submitLoading, setSubmitLoading] = useState(false);
  const [confirmModal, setConfirmModal] = useState<ConfirmModalState>({ visible: false, title: '', message: '', onConfirm: () => {} });

  const loadDsList = useCallback(async () => {
    setDsLoading(true);
    try {
      const res = await datasourceService.list(dsPage, 10);
      setDsList(res.data.records || []);
      setDsTotal(res.data.total || 0);
    } catch (e) {
      console.error(e);
    } finally {
      setDsLoading(false);
    }
  }, [dsPage]);

  const loadStList = useCallback(async () => {
    setStLoading(true);
    try {
      const res = await fileExplorerService.listStorageConfigs(stPage, 10);
      setStList(res.data.records || []);
      setStTotal(res.data.total || 0);
    } catch (e) {
      console.error(e);
    } finally {
      setStLoading(false);
    }
  }, [stPage]);

  useEffect(() => {
    loadDsList();
    datasourceService
      .listTypes()
      .then(res => setDsTypes(res.data || []))
      .catch(() => {});
    datasourceService
      .listConnectionTypes()
      .then(res => setConnectionTypes(res.data || []))
      .catch(() => {});
  }, [loadDsList]);

  useEffect(() => {
    loadStList();
    fileExplorerService
      .listStorageTypeOptions()
      .then(res => setStTypeOptions(res.data || []))
      .catch(() => {});
  }, [loadStList]);

  const loadAvailableDatabases = async (dsConfig: Partial<DataSource>) => {
    setLoadingDatabases(true);
    try {
      const res = await datasourceService.listDatabases(dsConfig);
      setAvailableDatabasesFromApi(res.data || []);
    } catch (e) {
      console.error('加载可用数据库失败:', e);
      setAvailableDatabasesFromApi([]);
    } finally {
      setLoadingDatabases(false);
    }
  };

  // ── 可访问数据库选择（从列表"可访问数据库"列触发） ──
  const handleOpenDbAccess = (row: DataSource) => {
    setDbAccessModal({ visible: true, row });
    setDbAccessSelected(row.databaseName || []);
    setAvailableDatabasesFromApi([]);
    loadAvailableDatabases(row);
  };

  const handleDbAccessTestAndLoad = async () => {
    const row = dbAccessModal.row;
    if (!row) return;
    setLoadingDatabases(true);
    try {
      const res = await datasourceService.testConnection(row, row.id);
      const test = describeDatasourceTestResult(res.data);
      if (!test.ok) {
        toast.error(test.text);
        return;
      }
      toast.info(test.text);
      await loadAvailableDatabases(row);
      toast.info('已加载可用数据库列表');
    } catch (e: any) {
      toast.error(e?.message || '连接测试失败');
    } finally {
      setLoadingDatabases(false);
    }
  };

  const handleDbAccessToggle = (db: string) => {
    setDbAccessSelected(prev => (prev.includes(db) ? prev.filter(d => d !== db) : [...prev, db]));
  };

  const handleDbAccessSave = async () => {
    const row = dbAccessModal.row;
    if (!row) return;
    setDbAccessSaving(true);
    try {
      const res = await datasourceService.update({ ...row, databaseName: dbAccessSelected });
      const warning = extractDatasourceSaveWarning(res.message);
      if (warning) {
        toast.warning(warning);
      } else {
        toast.info('可访问数据库已更新');
      }
      setDbAccessModal({ visible: false, row: null });
      loadDsList();
    } catch (e: any) {
      toast.error(e?.message || '保存失败');
    } finally {
      setDbAccessSaving(false);
    }
  };

  const handleDsAdd = () => {
    setDsDialogTitle('新增数据源');
    setDsForm({
      datasourceName: '',
      datasourceType: '',
      connectionType: '',
      url: '',
      databaseName: [],
      username: '',
      password: '',
      extraParams: '',
      description: ''
    });
    setDsTestStatus('idle');
    setDsTestMessage('');
    setDsDialogOpen(true);
  };

  const handleDsEdit = (row: DataSource) => {
    setDsDialogTitle('编辑数据源');
    setDsForm({
      id: row.id,
      datasourceName: row.datasourceName,
      datasourceType: row.datasourceType,
      connectionType: row.connectionType || '',
      url: row.url,
      databaseName: row.databaseName || [],
      username: row.username,
      password: '',
      extraParams: row.extraParams || '',
      description: row.description
    });
    setDsTestStatus('idle');
    setDsTestMessage('');
    setDsDialogOpen(true);
  };

  // 由 /types 富结构构建 code → 元数据 的映射，用于渲染「计算/存储」能力标签
  const dsTypeMetaMap = useMemo(() => {
    const map: Record<string, DatasourceTypeMeta> = {};
    for (const t of dsTypes) map[t.code] = t;
    return map;
  }, [dsTypes]);

  const getTypeDisplayName = (code?: string): string => {
    if (!code) return '请选择类型';
    return DATASOURCE_TYPE_MAP[code] || dsTypeMetaMap[code]?.description || code;
  };

  /** 依据 datasourceType 的 exec/store 渲染「可计算 / 可存储」能力标签 */
  const renderCapability = (datasourceType?: string): React.ReactNode => {
    if (!datasourceType) return '-';
    const meta = dsTypeMetaMap[datasourceType];
    if (!meta) return '-';
    return (
      <div className="sys-mgmt__capability">
        {meta.exec && <span className="sys-mgmt__tag sys-mgmt__tag--success">可计算</span>}
        {meta.store && <span className="sys-mgmt__tag sys-mgmt__tag--info">可存储</span>}
        {!meta.exec && !meta.store && <span className="sys-mgmt__tag">其他</span>}
      </div>
    );
  };

  // 编辑模态"测试连接"：基于当前表单内容测试连接
  const handleDsFormTest = async () => {
    if (!dsForm.datasourceType || !dsForm.connectionType || !dsForm.url || !dsForm.username || !dsForm.password) {
      toast.warning('请先填写必填项（类型、连接方式、连接URL、用户名、密码）');
      return;
    }
    setDsTestStatus('testing');
    setDsTestMessage('');
    try {
      const res = await datasourceService.testConnection(dsForm, dsForm.id);
      const test = describeDatasourceTestResult(res.data);
      if (test.ok) {
        setDsTestStatus('success');
        setDsTestMessage(test.text);
        toast.info(test.text);
      } else {
        setDsTestStatus('failed');
        setDsTestMessage(test.text);
        toast.error(test.text);
      }
    } catch (e: any) {
      setDsTestStatus('failed');
      const msg = e?.message || '连接测试失败';
      setDsTestMessage(msg);
      toast.error(msg);
    }
  };

  const handleDsSync = (row: DataSource) => {
    setConfirmModal({
      visible: true,
      title: '元数据同步',
      message: `确定要同步数据源"${row.datasourceName}"的元数据吗？`,
      onConfirm: async () => {
        try {
          await datasourceService.syncMetadata(row.id);
          toast.info('元数据同步成功');
          loadDsList();
        } catch (e: any) {
          toast.error(e?.message || '元数据同步失败');
        }
        setConfirmModal(prev => ({ ...prev, visible: false }));
      }
    });
  };

  const handleDsDelete = (row: DataSource) => {
    setConfirmModal({
      visible: true,
      title: '确认删除',
      message: `确定要删除数据源"${row.datasourceName}"吗？`,
      onConfirm: async () => {
        try {
          await datasourceService.remove(row.id);
          loadDsList();
        } catch (e) {
          console.error(e);
        }
        setConfirmModal(prev => ({ ...prev, visible: false }));
      }
    });
  };

  const handleDsSubmit = async () => {
    const nameErr = validateName(dsForm.datasourceName, '数据源名称');
    if (nameErr) {
      toast.warning(nameErr);
      return;
    }
    if (!dsForm.datasourceType || !dsForm.connectionType || !dsForm.url || !dsForm.username || !dsForm.password) {
      toast.warning('请填写必填项（数据源类型、连接方式、连接URL、用户名、密码）');
      return;
    }
    // 测试连接未通过不允许保存
    if (dsTestStatus !== 'success') {
      toast.warning('请先进行连接测试，测试通过后方可保存');
      return;
    }
    setSubmitLoading(true);
    try {
      const res = dsForm.id ? await datasourceService.update(dsForm) : await datasourceService.create(dsForm);
      setDsDialogOpen(false);
      loadDsList();
      // 持久化成功但连接池刷新失败时，后端返回 200 + 告警消息：按「已保存 + 告警」提示。
      const warning = extractDatasourceSaveWarning(res.message);
      if (warning) {
        toast.warning(warning);
      } else {
        toast.info(dsForm.id ? '数据源已更新' : '数据源已创建');
      }
    } catch (e) {
      console.error(e);
    } finally {
      setSubmitLoading(false);
    }
  };

  const handleStAdd = () => {
    setStDialogTitle('新增存储');
    setStForm({
      storageName: '',
      storageType: 'hdfs',
      endpoint: '',
      bucketName: '',
      accessKey: '',
      secretKey: '',
      rootPath: '/',
      localMountPath: '',
      extraParams: ''
    });
    setExtraParams([]);
    setStDialogOpen(true);
  };

  const handleStEdit = (row: StorageConfig) => {
    setStDialogTitle('编辑存储');
    setStForm({
      id: row.id,
      storageName: row.storageName,
      storageType: row.storageType,
      endpoint: row.endpoint,
      bucketName: row.bucketName,
      accessKey: '',
      secretKey: '',
      rootPath: row.rootPath,
      localMountPath: row.localMountPath,
      extraParams: row.extraParams
    });
    parseExtraParams(row.extraParams);
    setStDialogOpen(true);
  };

  const handleStTest = async (row: StorageConfig) => {
    try {
      const res = await fileExplorerService.testStorageConnection(row.id);
      if (res.data?.success) toast.info('连接成功');
      else toast.error(res.data?.message || '连接失败');
      loadStList();
    } catch (e: any) {
      toast.error(e?.message || '连接测试失败');
    }
  };

  const handleStDelete = (row: StorageConfig) => {
    setConfirmModal({
      visible: true,
      title: '确认删除',
      message: `确定要删除存储"${row.storageName}"吗？`,
      onConfirm: async () => {
        try {
          await fileExplorerService.removeStorage(row.id);
          loadStList();
        } catch (e) {
          console.error(e);
        }
        setConfirmModal(prev => ({ ...prev, visible: false }));
      }
    });
  };

  const handleStSubmit = async () => {
    if (!stForm.storageName || !stForm.storageType) {
      toast.warning('请填写必填项');
      return;
    }
    setSubmitLoading(true);
    try {
      const submitData = { ...stForm, extraParams: buildExtraParamsJson() };
      if (stForm.id) await fileExplorerService.updateStorage(submitData as any);
      else await fileExplorerService.createStorage(submitData as any);
      setStDialogOpen(false);
      loadStList();
    } catch (e) {
      console.error(e);
    } finally {
      setSubmitLoading(false);
    }
  };

  const parseExtraParams = (ep: string | undefined) => {
    const result: { key: string; value: string }[] = [];
    if (!ep || ep.trim() === '') {
      setExtraParams(result);
      return;
    }
    try {
      const obj = JSON.parse(ep);
      Object.entries(obj).forEach(([k, v]) => {
        if (k.trim()) result.push({ key: k.trim(), value: String(v).trim() });
      });
    } catch {
      const pairs = ep.split(',');
      for (const p of pairs) {
        const [k, ...v] = p.split('=');
        if (k?.trim()) result.push({ key: k.trim(), value: v.join('=').trim() });
      }
    }
    setExtraParams(result);
  };

  const buildExtraParamsJson = () => {
    const obj: Record<string, string> = {};
    extraParams
      .filter(p => p.key.trim() && p.value.trim())
      .forEach(p => {
        obj[p.key.trim()] = p.value.trim();
      });
    return JSON.stringify(obj);
  };

  const renderPagination = (page: number, total: number, onPageChange: (p: number) => void) => {
    const totalPages = Math.ceil(total / 10);
    if (totalPages <= 1) return null;
    return (
      <div className="sys-mgmt__pagination">
        <button className="sys-mgmt__page-btn" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
          上一页
        </button>
        <span className="sys-mgmt__page-info">
          {page} / {totalPages} (共{total}条)
        </span>
        <button className="sys-mgmt__page-btn" disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>
          下一页
        </button>
      </div>
    );
  };

  const subTabs: { id: ConfigSubTab; label: string; icon: React.ReactNode }[] = [
    { id: 'datasource', label: '数据源配置', icon: <Database size={14} /> },
    { id: 'storage', label: '存储配置', icon: <HardDrive size={14} /> }
  ];

  return (
    <div className="sys-mgmt__config">
      <div className="sys-mgmt__sub-tabs">
        {subTabs.map(t => (
          <button
            key={t.id}
            className={`sys-mgmt__sub-tab ${activeSubTab === t.id ? 'sys-mgmt__sub-tab--active' : ''}`}
            onClick={() => setActiveSubTab(t.id)}
          >
            {t.icon} {t.label}
          </button>
        ))}
      </div>

      {activeSubTab === 'datasource' && (
        <div className="sys-mgmt__section">
          <div className="sys-mgmt__toolbar">
            <h3 className="sys-mgmt__section-title">数据源配置</h3>
            <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={handleDsAdd}>
              <Plus size={14} /> 新增数据源
            </button>
          </div>
          <div className="sys-mgmt__table-wrap">
            <table className="sys-mgmt__table">
              <thead>
                <tr>
                  <th>数据源名称</th>
                  <th>类型</th>
                  <th>连接方式</th>
                  <th>能力</th>
                  <th>连接地址</th>
                  <th>可访问数据库</th>
                  <th>状态</th>
                  <th>最后测试</th>
                  <th className="sys-mgmt__th-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {dsLoading ? (
                  <tr>
                    <td colSpan={9} className="sys-mgmt__table-empty">
                      加载中...
                    </td>
                  </tr>
                ) : dsList.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="sys-mgmt__table-empty">
                      暂无数据
                    </td>
                  </tr>
                ) : (
                  dsList.map(row => (
                    <tr key={row.id}>
                      <td>{row.datasourceName}</td>
                      <td>
                        <span className="sys-mgmt__tag">{getTypeDisplayName(row.datasourceType)}</span>
                      </td>
                      <td>
                        <span className="sys-mgmt__tag sys-mgmt__tag--info">
                          {CONNECTION_TYPE_MAP[row.connectionType || ''] || row.connectionType || '-'}
                        </span>
                      </td>
                      <td>{renderCapability(row.datasourceType)}</td>
                      <td className="sys-mgmt__td-ellipsis" title={row.url}>
                        {row.url || '-'}
                      </td>
                      <td>
                        <button className="sys-mgmt__db-access-cell" onClick={() => handleOpenDbAccess(row)} title="点击管理可访问数据库">
                          {row.databaseName && row.databaseName.length > 0 ? (
                            <span className="sys-mgmt__database-count">{row.databaseName.length}个</span>
                          ) : (
                            <span className="sys-mgmt__text-muted">全部</span>
                          )}
                        </button>
                      </td>
                      <td>
                        <span
                          className={`sys-mgmt__tag sys-mgmt__tag--${row.connectionStatus === 1 ? 'success' : row.connectionStatus === 2 ? 'danger' : 'info'}`}
                        >
                          {row.connectionStatus === 1 ? '正常' : row.connectionStatus === 2 ? '异常' : '未测试'}
                        </span>
                      </td>
                      <td>{row.lastTestTime || '-'}</td>
                      <td className="sys-mgmt__td-actions">
                        <button className="sys-mgmt__btn-link" onClick={() => handleDsEdit(row)}>
                          <Edit3 size={12} /> 编辑
                        </button>
                        <button className="sys-mgmt__btn-link sys-mgmt__btn-link--warning" onClick={() => handleDsSync(row)}>
                          <RefreshCw size={12} /> 同步
                        </button>
                        <button className="sys-mgmt__btn-link sys-mgmt__btn-link--danger" onClick={() => handleDsDelete(row)}>
                          <Trash2 size={12} /> 删除
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {renderPagination(dsPage, dsTotal, setDsPage)}
        </div>
      )}

      {activeSubTab === 'storage' && (
        <div className="sys-mgmt__section">
          <div className="sys-mgmt__toolbar">
            <h3 className="sys-mgmt__section-title">存储配置</h3>
            <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={handleStAdd}>
              <Plus size={14} /> 新增存储
            </button>
          </div>
          <div className="sys-mgmt__table-wrap">
            <table className="sys-mgmt__table">
              <thead>
                <tr>
                  <th>存储名称</th>
                  <th>类型</th>
                  <th>访问端点</th>
                  <th>根路径</th>
                  <th>状态</th>
                  <th className="sys-mgmt__th-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {stLoading ? (
                  <tr>
                    <td colSpan={6} className="sys-mgmt__table-empty">
                      加载中...
                    </td>
                  </tr>
                ) : stList.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="sys-mgmt__table-empty">
                      暂无数据
                    </td>
                  </tr>
                ) : (
                  stList.map(row => (
                    <tr key={row.id}>
                      <td>{row.storageName}</td>
                      <td>
                        <span className="sys-mgmt__tag">{row.storageType?.toUpperCase()}</span>
                      </td>
                      <td className="sys-mgmt__td-ellipsis" title={row.endpoint}>
                        {row.endpoint || '-'}
                      </td>
                      <td>{row.rootPath || '-'}</td>
                      <td>
                        <span
                          className={`sys-mgmt__tag sys-mgmt__tag--${row.status === 1 ? 'success' : row.status === 2 ? 'danger' : 'info'}`}
                        >
                          {row.status === 1 ? '正常' : row.status === 2 ? '异常' : '未测试'}
                        </span>
                      </td>
                      <td className="sys-mgmt__td-actions">
                        <button className="sys-mgmt__btn-link" onClick={() => handleStTest(row)}>
                          <Plug size={12} /> 测试
                        </button>
                        <button className="sys-mgmt__btn-link" onClick={() => handleStEdit(row)}>
                          <Edit3 size={12} /> 编辑
                        </button>
                        <button className="sys-mgmt__btn-link sys-mgmt__btn-link--danger" onClick={() => handleStDelete(row)}>
                          <Trash2 size={12} /> 删除
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {renderPagination(stPage, stTotal, setStPage)}
        </div>
      )}

      {dsDialogOpen && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal">
            <div className="sys-mgmt__modal-header">
              <h3>{dsDialogTitle}</h3>
              <button className="sys-mgmt__modal-close" onClick={() => setDsDialogOpen(false)}>
                ×
              </button>
            </div>
            <div className="sys-mgmt__modal-body">
              <div className="sys-mgmt__form-group">
                <label>
                  数据源名称 <span className="sys-mgmt__required">*</span>
                </label>
                <input
                  className="sys-mgmt__input"
                  value={dsForm.datasourceName || ''}
                  onChange={e => setDsForm(f => ({ ...f, datasourceName: e.target.value }))}
                  placeholder="请输入数据源名称"
                />
              </div>
              <div className="sys-mgmt__form-row">
                <div className="sys-mgmt__form-group">
                  <label>
                    类型 <span className="sys-mgmt__required">*</span>
                  </label>
                  <select
                    className="sys-mgmt__select"
                    value={dsForm.datasourceType || ''}
                    onChange={e => setDsForm(f => ({ ...f, datasourceType: e.target.value }))}
                  >
                    <option value="">请选择类型</option>
                    {dsTypes.map(t => (
                      <option key={t.code} value={t.code}>
                        {getTypeDisplayName(t.code)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sys-mgmt__form-group">
                  <label>
                    连接方式 <span className="sys-mgmt__required">*</span>
                  </label>
                  <select
                    className="sys-mgmt__select"
                    value={dsForm.connectionType || ''}
                    onChange={e => setDsForm(f => ({ ...f, connectionType: e.target.value }))}
                  >
                    <option value="">请选择连接方式</option>
                    {connectionTypes.map(t => (
                      <option key={t} value={t}>
                        {CONNECTION_TYPE_MAP[t] || t}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {dsForm.datasourceType && dsTypeMetaMap[dsForm.datasourceType] && (
                <div className="sys-mgmt__form-group">
                  <label>能力</label>
                  {renderCapability(dsForm.datasourceType)}
                </div>
              )}
              <div className="sys-mgmt__form-group">
                <label>
                  连接URL <span className="sys-mgmt__required">*</span>
                </label>
                <input
                  className="sys-mgmt__input"
                  maxLength={255}
                  value={dsForm.url || ''}
                  onChange={e => setDsForm(f => ({ ...f, url: e.target.value }))}
                  placeholder="请输入连接URL"
                />
              </div>
              <div className="sys-mgmt__form-row">
                <div className="sys-mgmt__form-group">
                  <label>
                    用户名 <span className="sys-mgmt__required">*</span>
                  </label>
                  <input
                    className="sys-mgmt__input"
                    value={dsForm.username || ''}
                    onChange={e => setDsForm(f => ({ ...f, username: e.target.value }))}
                    placeholder="请输入用户名"
                  />
                </div>
                <div className="sys-mgmt__form-group">
                  <label>
                    密码 <span className="sys-mgmt__required">*</span>
                  </label>
                  <input
                    className="sys-mgmt__input"
                    type="password"
                    value={dsForm.password || ''}
                    onChange={e => setDsForm(f => ({ ...f, password: e.target.value }))}
                    placeholder="请输入密码"
                  />
                </div>
              </div>
              <div className="sys-mgmt__form-group">
                <label>额外参数</label>
                <input
                  className="sys-mgmt__input"
                  value={dsForm.extraParams || ''}
                  onChange={e => setDsForm(f => ({ ...f, extraParams: e.target.value }))}
                  placeholder="可选填额外连接参数"
                />
              </div>
              <div className="sys-mgmt__form-group">
                <label>描述</label>
                <textarea
                  className="sys-mgmt__textarea"
                  value={dsForm.description || ''}
                  onChange={e => setDsForm(f => ({ ...f, description: e.target.value }))}
                  placeholder="可选填描述"
                  rows={2}
                />
              </div>
              <div className="sys-mgmt__ds-test-row">
                <button type="button" className="sys-mgmt__btn" disabled={dsTestStatus === 'testing'} onClick={handleDsFormTest}>
                  {dsTestStatus === 'testing' ? '测试中...' : '测试连接'}
                </button>
                <span
                  className={`sys-mgmt__ds-test-msg ${dsTestStatus === 'success' ? 'is-success' : dsTestStatus === 'failed' ? 'is-failed' : ''}`}
                >
                  {dsTestStatus === 'success' && '✓ '}
                  {dsTestStatus === 'failed' && '✗ '}
                  {dsTestMessage}
                </span>
              </div>
            </div>
            <div className="sys-mgmt__modal-footer">
              <button className="sys-mgmt__btn" onClick={() => setDsDialogOpen(false)}>
                取消
              </button>
              <button
                className="sys-mgmt__btn sys-mgmt__btn--primary"
                disabled={submitLoading || dsTestStatus === 'testing' || dsTestStatus !== 'success'}
                onClick={handleDsSubmit}
              >
                {submitLoading ? '提交中...' : '确定'}
              </button>
            </div>
          </div>
        </div>
      )}

      {stDialogOpen && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal">
            <div className="sys-mgmt__modal-header">
              <h3>{stDialogTitle}</h3>
              <button className="sys-mgmt__modal-close" onClick={() => setStDialogOpen(false)}>
                ×
              </button>
            </div>
            <div className="sys-mgmt__modal-body">
              <div className="sys-mgmt__form-group">
                <label>
                  存储名称 <span className="sys-mgmt__required">*</span>
                </label>
                <input
                  className="sys-mgmt__input"
                  value={stForm.storageName || ''}
                  onChange={e => setStForm(f => ({ ...f, storageName: e.target.value }))}
                  placeholder="请输入存储名称"
                />
              </div>
              <div className="sys-mgmt__form-group">
                <label>
                  存储类型 <span className="sys-mgmt__required">*</span>
                </label>
                <select
                  className="sys-mgmt__select"
                  value={stForm.storageType || 'hdfs'}
                  onChange={e => setStForm(f => ({ ...f, storageType: e.target.value }))}
                >
                  {stTypeOptions.map(t => (
                    <option key={t} value={t}>
                      {t.toUpperCase()}
                    </option>
                  ))}
                  {stTypeOptions.length === 0 && <option value="hdfs">HDFS</option>}
                  {stTypeOptions.length === 0 && <option value="s3">S3</option>}
                  {stTypeOptions.length === 0 && <option value="juicefs">JUICEFS</option>}
                </select>
              </div>
              {stForm.storageType === 'hdfs' && (
                <div className="sys-mgmt__form-group">
                  <label>访问端点</label>
                  <input
                    className="sys-mgmt__input"
                    value={stForm.endpoint || ''}
                    onChange={e => setStForm(f => ({ ...f, endpoint: e.target.value }))}
                    placeholder="hdfs://namenode:8020"
                  />
                </div>
              )}
              {stForm.storageType === 's3' && (
                <>
                  <div className="sys-mgmt__form-group">
                    <label>Endpoint</label>
                    <input
                      className="sys-mgmt__input"
                      value={stForm.endpoint || ''}
                      onChange={e => setStForm(f => ({ ...f, endpoint: e.target.value }))}
                      placeholder="https://s3.amazonaws.com"
                    />
                  </div>
                  <div className="sys-mgmt__form-group">
                    <label>Bucket名称</label>
                    <input
                      className="sys-mgmt__input"
                      value={stForm.bucketName || ''}
                      onChange={e => setStForm(f => ({ ...f, bucketName: e.target.value }))}
                      placeholder="请输入Bucket名称"
                    />
                  </div>
                  <div className="sys-mgmt__form-row">
                    <div className="sys-mgmt__form-group">
                      <label>Access Key</label>
                      <input
                        className="sys-mgmt__input"
                        value={stForm.accessKey || ''}
                        onChange={e => setStForm(f => ({ ...f, accessKey: e.target.value }))}
                        placeholder="请输入Access Key"
                      />
                    </div>
                    <div className="sys-mgmt__form-group">
                      <label>Secret Key</label>
                      <input
                        className="sys-mgmt__input"
                        type="password"
                        value={stForm.secretKey || ''}
                        onChange={e => setStForm(f => ({ ...f, secretKey: e.target.value }))}
                        placeholder="请输入Secret Key"
                      />
                    </div>
                  </div>
                </>
              )}
              {stForm.storageType === 'juicefs' && (
                <div className="sys-mgmt__form-group">
                  <label>挂载路径</label>
                  <input
                    className="sys-mgmt__input"
                    value={stForm.localMountPath || ''}
                    onChange={e => setStForm(f => ({ ...f, localMountPath: e.target.value }))}
                    placeholder="/mnt/juicefs"
                  />
                </div>
              )}
              <div className="sys-mgmt__form-group">
                <label>根路径</label>
                <input
                  className="sys-mgmt__input"
                  value={stForm.rootPath || '/'}
                  onChange={e => setStForm(f => ({ ...f, rootPath: e.target.value }))}
                  placeholder="/"
                />
              </div>
              <div className="sys-mgmt__form-group">
                <label>额外参数</label>
                <div className="sys-mgmt__extra-params">
                  {extraParams.map((p, i) => (
                    <div key={i} className="sys-mgmt__param-row">
                      <input
                        className="sys-mgmt__input sys-mgmt__param-input"
                        value={p.key}
                        onChange={e => {
                          const np = [...extraParams];
                          np[i] = { ...np[i], key: e.target.value };
                          setExtraParams(np);
                        }}
                        placeholder="参数名"
                      />
                      <span className="sys-mgmt__param-eq">=</span>
                      <input
                        className="sys-mgmt__input sys-mgmt__param-input"
                        value={p.value}
                        onChange={e => {
                          const np = [...extraParams];
                          np[i] = { ...np[i], value: e.target.value };
                          setExtraParams(np);
                        }}
                        placeholder="参数值"
                      />
                      <button
                        className="sys-mgmt__btn-link sys-mgmt__btn-link--danger"
                        onClick={() => setExtraParams(prev => prev.filter((_, idx) => idx !== i))}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                  <button
                    className="sys-mgmt__btn sys-mgmt__btn--small"
                    onClick={() => setExtraParams(prev => [...prev, { key: '', value: '' }])}
                  >
                    + 添加参数
                  </button>
                </div>
              </div>
            </div>
            <div className="sys-mgmt__modal-footer">
              <button className="sys-mgmt__btn" onClick={() => setStDialogOpen(false)}>
                取消
              </button>
              <button className="sys-mgmt__btn sys-mgmt__btn--primary" disabled={submitLoading} onClick={handleStSubmit}>
                {submitLoading ? '提交中...' : '确定'}
              </button>
            </div>
          </div>
        </div>
      )}

      {dbAccessModal.visible && dbAccessModal.row && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal">
            <div className="sys-mgmt__modal-header">
              <h3>可访问数据库 - {dbAccessModal.row.datasourceName}</h3>
              <button className="sys-mgmt__modal-close" onClick={() => setDbAccessModal({ visible: false, row: null })}>
                ×
              </button>
            </div>
            <div className="sys-mgmt__modal-body">
              <div className="sys-mgmt__database-section">
                <button
                  className="sys-mgmt__btn sys-mgmt__btn--small sys-mgmt__btn--primary"
                  onClick={handleDbAccessTestAndLoad}
                  disabled={loadingDatabases}
                >
                  {loadingDatabases ? '加载中...' : '测试连接并加载数据库'}
                </button>
                {availableDatabasesFromApi.length > 0 && (
                  <div className="sys-mgmt__database-select-wrapper">
                    <div className="sys-mgmt__db-checkbox-list">
                      {availableDatabasesFromApi.map(db => (
                        <label key={db} className="sys-mgmt__db-checkbox-item">
                          <input type="checkbox" checked={dbAccessSelected.includes(db)} onChange={() => handleDbAccessToggle(db)} />
                          <span>{db}</span>
                        </label>
                      ))}
                    </div>
                    <p className="sys-mgmt__form-hint">
                      已选择 {dbAccessSelected.length} 个数据库
                      {dbAccessSelected.length === 0 && ' (留空表示可访问所有数据库)'}
                    </p>
                  </div>
                )}
                {loadingDatabases && <p className="sys-mgmt__form-hint">正在加载可用数据库...</p>}
                {!loadingDatabases && availableDatabasesFromApi.length === 0 && (
                  <p className="sys-mgmt__form-hint">暂无可用数据库，请点击上方按钮加载</p>
                )}
                {dbAccessSelected.length > 0 && (
                  <div className="sys-mgmt__selected-databases">
                    <span className="sys-mgmt__selected-label">已选择:</span>
                    {dbAccessSelected.map((db, index) => (
                      <span key={index} className="sys-mgmt__database-tag">
                        {db}
                        <button
                          className="sys-mgmt__database-tag-remove"
                          onClick={() => setDbAccessSelected(prev => prev.filter((_: string, i: number) => i !== index))}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div className="sys-mgmt__modal-footer">
              <button className="sys-mgmt__btn" onClick={() => setDbAccessModal({ visible: false, row: null })}>
                取消
              </button>
              <button className="sys-mgmt__btn sys-mgmt__btn--primary" disabled={dbAccessSaving} onClick={handleDbAccessSave}>
                {dbAccessSaving ? '保存中...' : '确定'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmModal.visible && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__confirm-dialog">
            <h3>{confirmModal.title}</h3>
            <p>{confirmModal.message}</p>
            <div className="sys-mgmt__confirm-actions">
              <button className="sys-mgmt__btn" onClick={() => setConfirmModal(prev => ({ ...prev, visible: false }))}>
                取消
              </button>
              <button className="sys-mgmt__btn sys-mgmt__btn--danger" onClick={confirmModal.onConfirm}>
                确定
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SystemConfigTab;
