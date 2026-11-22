import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Edit3, Plus, RefreshCw, Server, Trash2, Activity, Power } from 'lucide-react';
import { clusterService } from '../../../services/cluster-service';
import type {
  ClusterAuthType,
  ClusterComponentDTO,
  ClusterRegistryDTO,
  ClusterRegistryVO,
  ClusterScope,
  ClusterSelfCheck,
  TelemetryClusterBinding,
  TelemetryClusterConnection,
  TelemetryClusterCoverage
} from '../../../api/cluster';
import { useToast } from '../../../components/Toast';

/** 集群类型分组：数据源 / 基础设施 / 可观测性（与后端 ClusterTypeCodes 对齐）。 */
const CLUSTER_TYPE_GROUPS: { label: string; options: { code: string; label: string }[] }[] = [
  {
    label: '数据源',
    options: [
      { code: 'doris', label: 'Doris' },
      { code: 'starrocks', label: 'StarRocks' },
      { code: 'clickhouse', label: 'ClickHouse' },
      { code: 'mysql', label: 'MySQL' },
      { code: 'postgresql', label: 'PostgreSQL' },
      { code: 'hive', label: 'Hive' },
      { code: 'hbase', label: 'HBase' },
      { code: 'es', label: 'Elasticsearch' },
      { code: 'kafka', label: 'Kafka' },
      { code: 'flink', label: 'Flink' },
      { code: 'spark', label: 'Spark' },
      { code: 'kyuubi', label: 'Kyuubi' },
      { code: 'hudi', label: 'Hudi' },
      { code: 'iceberg', label: 'Iceberg' }
    ]
  },
  {
    label: '基础设施',
    options: [
      { code: 'hdfs', label: 'HDFS' },
      { code: 'yarn', label: 'YARN' },
      { code: 'zookeeper', label: 'ZooKeeper' },
      { code: 'ds', label: 'DolphinScheduler' }
    ]
  },
  {
    label: '可观测性',
    options: [
      { code: 'prometheus', label: 'Prometheus' },
      { code: 'victoriametrics', label: 'VictoriaMetrics' },
      { code: 'marquez', label: 'Marquez' },
      { code: 'ambari', label: 'Ambari' }
    ]
  }
];

const TYPE_LABEL: Record<string, string> = CLUSTER_TYPE_GROUPS.reduce<Record<string, string>>((acc, group) => {
  group.options.forEach(option => {
    acc[option.code] = option.label;
  });
  return acc;
}, {});

/** 角色建议（自由文本，仅用于 datalist，不限制自定义角色）。 */
const ROLE_SUGGESTIONS: Record<string, string[]> = {
  doris: ['fe', 'be', 'fe-http', 'be-metrics', 'broker'],
  starrocks: ['fe', 'be', 'fe-http', 'be-metrics', 'broker'],
  clickhouse: ['server', 'http'],
  mysql: ['server'],
  postgresql: ['server'],
  hive: ['metastore', 'hiveserver2'],
  hbase: ['master', 'regionserver'],
  es: ['coordinating', 'data', 'master'],
  kafka: ['broker'],
  flink: ['jobmanager', 'taskmanager', 'rest'],
  spark: ['shs', 'history-server'],
  kyuubi: ['kyuubi', 'rest'],
  hdfs: ['namenode', 'datanode'],
  yarn: ['rm', 'nm'],
  zookeeper: ['zk'],
  ds: ['api', 'master', 'worker'],
  prometheus: ['server'],
  victoriametrics: ['server'],
  marquez: ['api', 'web'],
  ambari: ['api']
};

/** connectInfo 示例：JDBC 与 HTTP 两类，按类型给出可照抄的形态。 */
const CONNECT_EXAMPLE: Record<string, string> = {
  doris: 'jdbc:mysql://10.0.0.5:9030',
  starrocks: 'jdbc:mysql://10.0.0.5:9030',
  clickhouse: 'http://10.0.0.5:8123',
  mysql: 'jdbc:mysql://10.0.0.5:3306',
  postgresql: 'jdbc:postgresql://10.0.0.5:5432',
  hive: 'jdbc:hive2://10.0.0.5:10000',
  hbase: 'http://10.0.0.5:16010',
  es: 'http://10.0.0.5:9200',
  kafka: 'kafka://10.0.0.5:9092',
  flink: 'http://10.0.0.5:8081',
  spark: 'http://10.0.0.5:18080',
  kyuubi: 'http://10.0.0.5:10099',
  hdfs: 'hdfs://10.0.0.5:8020',
  yarn: 'http://10.0.0.5:8088',
  zookeeper: 'zookeeper://10.0.0.5:2181',
  ds: 'http://10.0.0.5:12345/dolphinscheduler',
  prometheus: 'http://10.0.0.5:9090',
  victoriametrics: 'http://10.0.0.5:8428',
  marquez: 'http://10.0.0.5:5000',
  ambari: 'http://10.0.0.5:8080'
};

const AUTH_TYPES: { value: ClusterAuthType; label: string; hint: string }[] = [
  { value: 'basic', label: '账号密码', hint: 'basic：用户名 + 密码' },
  { value: 'none', label: '无认证', hint: 'none：不发送任何凭据' },
  { value: 'bearer', label: 'Bearer', hint: 'bearer：令牌放在 Authorization 头' },
  { value: 'token', label: 'Token 头', hint: 'token：令牌放在 token 头（如 DolphinScheduler）' }
];

const CLUSTER_NAME_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const ROLE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

interface ComponentForm {
  key: string;
  role: string;
  version: string;
  connectInfo: string;
  authType: ClusterAuthType;
  adminUsername: string;
  adminPassword: string;
  extraParams: string;
  /** 编辑态：后端已有密文（只回 hasCredential），用于「留空=保留」提示与 token 校验 */
  hasCredential: boolean;
}

interface ClusterForm {
  clusterName: string;
  displayName: string;
  clusterType: string;
  clusterVersion: string;
  scope: ClusterScope;
  status: number;
  nativeClusterName: string;
  rangerClusterKey: string;
  remark: string;
  components: ComponentForm[];
}

let componentKeySeq = 0;
function nextComponentKey(): string {
  componentKeySeq += 1;
  return `comp-${Date.now()}-${componentKeySeq}`;
}

function emptyComponent(authType: ClusterAuthType = 'basic'): ComponentForm {
  return {
    key: nextComponentKey(),
    role: '',
    version: '',
    connectInfo: '',
    authType,
    adminUsername: '',
    adminPassword: '',
    extraParams: '',
    hasCredential: false
  };
}

function emptyForm(): ClusterForm {
  return {
    clusterName: '',
    displayName: '',
    clusterType: 'doris',
    clusterVersion: '',
    scope: 'CLUSTER',
    status: 1,
    nativeClusterName: '',
    rangerClusterKey: '',
    remark: '',
    components: [emptyComponent()]
  };
}

function formFromVO(vo: ClusterRegistryVO): ClusterForm {
  return {
    clusterName: vo.clusterName,
    displayName: vo.displayName || '',
    clusterType: vo.clusterType,
    clusterVersion: vo.clusterVersion || '',
    scope: (vo.scope || 'CLUSTER').toUpperCase() === 'GLOBAL' ? 'GLOBAL' : 'CLUSTER',
    status: vo.status ?? 1,
    nativeClusterName: vo.nativeClusterName || '',
    rangerClusterKey: vo.rangerClusterKey || '',
    remark: vo.remark || '',
    components: (vo.components || []).map(component => ({
      key: nextComponentKey(),
      role: component.role || '',
      version: component.version || '',
      connectInfo: component.connectInfo || '',
      authType: (component.authType || 'basic') as ClusterAuthType,
      adminUsername: component.adminUsername || '',
      adminPassword: '',
      extraParams: component.extraParams || '',
      hasCredential: Boolean(component.hasCredential)
    }))
  };
}

function formatTime(value?: string): string {
  if (!value) return '-';
  const text = value.replace('T', ' ');
  return text.length > 19 ? text.slice(0, 19) : text;
}

function parseExtraParams(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 前端先做一遍与后端一致的校验，错误就地展示，避免「提交后才报 400」。 */
function validateForm(form: ClusterForm): string | null {
  const name = form.clusterName.trim();
  if (!name) return '请填写集群名（clusterName）';
  if (!CLUSTER_NAME_PATTERN.test(name)) {
    return '集群名需以小写字母开头，只含小写字母/数字/连字符，长度 2~64（如 doris-a）';
  }
  if (!form.clusterType) return '请选择集群类型';
  if (form.displayName.trim().length > 128) return '显示名不能超过 128 字符';
  if (form.remark.trim().length > 500) return '备注不能超过 500 字符';

  const seen = new Set<string>();
  let withEndpoint = 0;
  for (let i = 0; i < form.components.length; i += 1) {
    const component = form.components[i];
    const role = component.role.trim();
    const label = role || `第 ${i + 1} 行`;
    if (!role) return '子组件的角色（role）不能为空';
    if (!ROLE_PATTERN.test(role)) {
      return `角色「${role}」非法：需小写字母开头，只含小写字母/数字/连字符（如 fe、be-metrics）`;
    }
    const version = component.version.trim() || 'unknown';
    const dedupeKey = `${role}::${version}`;
    if (seen.has(dedupeKey)) return `子组件重复：${role} / ${version}（同一角色同一版本只能一行）`;
    seen.add(dedupeKey);

    const connectInfo = component.connectInfo.trim();
    if (connectInfo.length > 1000) return `角色 ${role} 的连接串不能超过 1000 字符`;
    if (connectInfo) withEndpoint += 1;
    const hasSecret = Boolean(component.adminPassword) || component.hasCredential;
    if (!connectInfo && (component.adminUsername.trim() || hasSecret)) {
      return `角色 ${role} 没有连接串，不能填写账号/密码；无独立端点的角色只登记版本即可`;
    }
    if (component.extraParams.trim()) {
      const parsed = parseExtraParams(component.extraParams);
      if (parsed === null) return `角色 ${role} 的扩展参数必须是 JSON 对象，例如 {"index":"dataforge-logs-*"}`;
      if (JSON.stringify(parsed).length > 2000) return `角色 ${role} 的扩展参数不能超过 2000 字符`;
    }
    if ((component.authType === 'token' || component.authType === 'bearer') && !hasSecret) {
      return `角色 ${role} 使用 ${component.authType} 认证，必须填写令牌（adminPassword）`;
    }
  }
  if (form.status === 1 && withEndpoint === 0) {
    return '启用状态的集群至少需要一个角色填写连接串（connectInfo），否则端点反查与归属解析都命中不了';
  }
  return null;
}

function buildPayload(form: ClusterForm): ClusterRegistryDTO {
  const components: ClusterComponentDTO[] = form.components.map(component => ({
    role: component.role.trim(),
    version: component.version.trim() || undefined,
    connectInfo: component.connectInfo.trim() || undefined,
    adminUsername: component.adminUsername.trim() || undefined,
    // 空值 = 保留原密码（后端按 role|version 拷贝密文）
    adminPassword: component.adminPassword ? component.adminPassword : undefined,
    authType: component.authType,
    extraParams: component.extraParams.trim() || undefined
  }));
  return {
    clusterName: form.clusterName.trim(),
    displayName: form.displayName.trim() || undefined,
    clusterType: form.clusterType,
    clusterVersion: form.clusterVersion.trim() || undefined,
    scope: form.scope,
    status: form.status,
    nativeClusterName: form.nativeClusterName.trim() || undefined,
    rangerClusterKey: form.rangerClusterKey.trim() || undefined,
    remark: form.remark.trim() || undefined,
    components
  };
}

interface ConfirmState {
  title: string;
  message: string;
  danger?: boolean;
  onConfirm: () => void;
}

const ClusterConfigTab: React.FC = () => {
  const toast = useToast();

  const [list, setList] = useState<ClusterRegistryVO[]>([]);
  const [loading, setLoading] = useState(false);
  const [check, setCheck] = useState<ClusterSelfCheck | null>(null);

  const [keyword, setKeyword] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [enabledOnly, setEnabledOnly] = useState(false);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingName, setEditingName] = useState<string | null>(null);
  const [form, setForm] = useState<ClusterForm>(() => emptyForm());
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [confirm, setConfirm] = useState<ConfirmState | null>(null);

  const [diagOpen, setDiagOpen] = useState(false);
  const [diagName, setDiagName] = useState('');
  const [diagLoading, setDiagLoading] = useState(false);
  const [diag, setDiag] = useState<TelemetryClusterConnection | null>(null);
  const [diagFindings, setDiagFindings] = useState<string[]>([]);

  const requestSeq = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedKeyword(keyword.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  const loadList = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const res = await clusterService.list({
        clusterType: typeFilter || undefined,
        enabledOnly: enabledOnly || undefined,
        keyword: debouncedKeyword || undefined
      });
      if (seq !== requestSeq.current) return;
      setList(res.data || []);
    } catch (error) {
      console.error(error);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [typeFilter, enabledOnly, debouncedKeyword]);

  const loadCheck = useCallback(async () => {
    try {
      const res = await clusterService.selfCheck();
      setCheck(res.data);
    } catch (error) {
      console.error(error);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    void loadCheck();
  }, [loadCheck]);

  const refreshAll = () => {
    void loadList();
    void loadCheck();
  };

  const openCreate = () => {
    setEditingName(null);
    setForm(emptyForm());
    setFormError('');
    setDialogOpen(true);
  };

  const openEdit = async (row: ClusterRegistryVO) => {
    setEditingName(row.clusterName);
    setForm(formFromVO(row));
    setFormError('');
    setDialogOpen(true);
    // 列表 VO 已带组件；再取一次详情是为了拿到最新的 hasCredential/extraParams
    try {
      const res = await clusterService.get(row.clusterName);
      if (res.data) setForm(formFromVO(res.data));
    } catch (error) {
      console.error(error);
    }
  };

  const patchComponent = (key: string, patch: Partial<ComponentForm>) => {
    setForm(prev => ({
      ...prev,
      components: prev.components.map(component => (component.key === key ? { ...component, ...patch } : component))
    }));
  };

  const addComponent = () => {
    setForm(prev => ({ ...prev, components: [...prev.components, emptyComponent()] }));
  };

  const removeComponent = (key: string) => {
    setForm(prev => ({ ...prev, components: prev.components.filter(component => component.key !== key) }));
  };

  const submit = async () => {
    const error = validateForm(form);
    if (error) {
      setFormError(error);
      return;
    }
    setFormError('');
    setSubmitting(true);
    try {
      const payload = buildPayload(form);
      if (editingName) {
        await clusterService.update(editingName, payload);
        toast.info('集群已更新');
      } else {
        await clusterService.create(payload);
        toast.info('集群已注册');
      }
      setDialogOpen(false);
      refreshAll();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : '保存失败');
    } finally {
      setSubmitting(false);
    }
  };

  const toggleStatus = (row: ClusterRegistryVO) => {
    const next = row.status === 1 ? 0 : 1;
    if (next === 1 && (row.endpointKeys || []).length === 0) {
      toast.warning('该集群没有登记任何端点，启用后也命中不了请求；请先编辑补充连接串');
      return;
    }
    setConfirm({
      title: next === 1 ? '启用集群' : '停用集群',
      message:
        next === 1
          ? `启用「${row.displayName || row.clusterName}」后，它将参与端点反查、唯一归属与 Telemetry 装配。`
          : `停用「${row.displayName || row.clusterName}」后，它不再参与归属解析（历史数据仍按显式 clusterName 可查）。`,
      onConfirm: async () => {
        try {
          await clusterService.setStatus(row.clusterName, next as 0 | 1);
          toast.info(next === 1 ? '集群已启用' : '集群已停用');
          refreshAll();
        } catch (e) {
          console.error(e);
        } finally {
          setConfirm(null);
        }
      }
    });
  };

  const removeCluster = (row: ClusterRegistryVO) => {
    setConfirm({
      title: '下线集群',
      danger: true,
      message: `确定下线「${row.displayName || row.clusterName}」吗？下线后该集群不再参与归属解析，且集群名不可复用（子组件行保留用于历史证据）。`,
      onConfirm: async () => {
        try {
          await clusterService.remove(row.clusterName);
          toast.info('集群已下线');
          refreshAll();
        } catch (e) {
          console.error(e);
        } finally {
          setConfirm(null);
        }
      }
    });
  };

  const openDiagnostics = async (row: ClusterRegistryVO) => {
    setDiagName(row.clusterName);
    setDiag(null);
    setDiagFindings([]);
    setDiagOpen(true);
    await loadDiagnostics(row.clusterName, false);
  };

  const loadDiagnostics = async (clusterName: string, refresh: boolean) => {
    setDiagLoading(true);
    try {
      const res = await clusterService.telemetryConnections(refresh);
      const coverage: TelemetryClusterCoverage | undefined = res.data;
      const matched = (coverage?.clusters || []).find(item => item.clusterName === clusterName) || null;
      setDiag(matched);
      setDiagFindings(coverage?.findings || []);
    } catch (error) {
      console.error(error);
    } finally {
      setDiagLoading(false);
    }
  };

  const roleOptions = useMemo(() => ROLE_SUGGESTIONS[form.clusterType] || [], [form.clusterType]);
  const connectExample = CONNECT_EXAMPLE[form.clusterType] || 'http://10.0.0.5:8080';
  const datalistId = useMemo(() => `cluster-roles-${form.clusterType}`, [form.clusterType]);

  return (
    <div className="sys-mgmt__section sys-cluster">
      <div className="sys-cluster__hero">
        <div>
          <h3 className="sys-mgmt__section-title">集群配置</h3>
          <p className="sys-cluster__subtitle">
            注册引擎集群与角色端点。表归属、数据源绑定与 Telemetry 后端装配都以这里为准；未登记端点时只能靠显式 clusterName 指定。
          </p>
        </div>
        <div className="sys-cluster__hero-actions">
          <button className="sys-mgmt__btn" onClick={refreshAll} disabled={loading}>
            <RefreshCw size={14} /> 刷新
          </button>
          <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={openCreate}>
            <Plus size={14} /> 新增集群
          </button>
        </div>
      </div>

      {check && (
        <div className="sys-cluster__check">
          <div className="sys-cluster__stat">
            <span className="sys-cluster__stat-label">注册表版本</span>
            <span className="sys-cluster__stat-value">v{check.revision}</span>
          </div>
          <div className="sys-cluster__stat">
            <span className="sys-cluster__stat-label">集群</span>
            <span className="sys-cluster__stat-value">
              {check.enabledClusterCount}/{check.clusterCount}
              <em>启用/总数</em>
            </span>
          </div>
          <div className="sys-cluster__stat">
            <span className="sys-cluster__stat-label">端点索引</span>
            <span className="sys-cluster__stat-value">{check.endpointIndexSize}</span>
          </div>
          <div className="sys-cluster__stat">
            <span className="sys-cluster__stat-label">未绑定数据源</span>
            <span className={`sys-cluster__stat-value ${check.unboundDatasourceCount > 0 ? 'is-warn' : ''}`}>
              {check.unboundDatasourceCount}
            </span>
          </div>
          {check.registryEmpty && (
            <div className="sys-cluster__stat sys-cluster__stat--hint">
              <span>注册表为空：所有请求按未绑定（__unbound__）环境运行</span>
            </div>
          )}
        </div>
      )}

      {check && check.issues.length > 0 && (
        <div className="sys-cluster__issues">
          <div className="sys-cluster__issues-title">
            <AlertTriangle size={14} /> 自检发现 {check.issues.length} 个问题
          </div>
          <ul>
            {check.issues.map((issue, index) => (
              <li key={index}>{issue}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="sys-cluster__filters">
        <input
          className="sys-mgmt__input sys-cluster__search"
          placeholder="搜索集群名 / 显示名 / 备注"
          value={keyword}
          onChange={event => setKeyword(event.target.value)}
        />
        <select className="sys-mgmt__select" value={typeFilter} onChange={event => setTypeFilter(event.target.value)}>
          <option value="">全部类型</option>
          {CLUSTER_TYPE_GROUPS.map(group => (
            <optgroup key={group.label} label={group.label}>
              {group.options.map(option => (
                <option key={option.code} value={option.code}>
                  {option.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <label className="sys-cluster__switch">
          <input type="checkbox" checked={enabledOnly} onChange={event => setEnabledOnly(event.target.checked)} />
          只看启用
        </label>
        <span className="sys-cluster__count">共 {list.length} 条</span>
      </div>

      <div className="sys-mgmt__table-wrap">
        <table className="sys-mgmt__table">
          <thead>
            <tr>
              <th>集群</th>
              <th>类型</th>
              <th>作用域</th>
              <th>版本</th>
              <th>状态</th>
              <th>组件</th>
              <th>端点</th>
              <th>更新时间</th>
              <th className="sys-mgmt__th-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={9} className="sys-mgmt__table-empty">
                  加载中...
                </td>
              </tr>
            ) : list.length === 0 ? (
              <tr>
                <td colSpan={9} className="sys-mgmt__table-empty">
                  <div className="sys-cluster__empty">
                    <Server size={22} />
                    <span>还没有注册集群。注册后端点反查、同名表归因与 Telemetry 装配才会生效。</span>
                    <button className="sys-mgmt__btn sys-mgmt__btn--small sys-mgmt__btn--primary" onClick={openCreate}>
                      <Plus size={12} /> 注册第一个集群
                    </button>
                  </div>
                </td>
              </tr>
            ) : (
              list.map(row => {
                const endpoints = row.endpointKeys || [];
                const components = row.components || [];
                return (
                  <tr key={row.clusterName}>
                    <td>
                      <div className="sys-cluster__name">{row.displayName || row.clusterName}</div>
                      <div className="sys-cluster__name-sub">{row.clusterName}</div>
                    </td>
                    <td>
                      <span className="sys-mgmt__tag">{TYPE_LABEL[row.clusterType] || row.clusterType}</span>
                    </td>
                    <td>
                      <span className={`sys-mgmt__tag ${row.scope === 'GLOBAL' ? 'sys-mgmt__tag--warning' : 'sys-mgmt__tag--info'}`}>
                        {row.scope === 'GLOBAL' ? '全局唯一' : '多套'}
                      </span>
                    </td>
                    <td>{row.clusterVersion || '-'}</td>
                    <td>
                      <span className={`sys-mgmt__tag ${row.status === 1 ? 'sys-mgmt__tag--success' : 'sys-mgmt__tag--info'}`}>
                        {row.status === 1 ? '启用' : '停用'}
                      </span>
                    </td>
                    <td title={components.map(item => item.role).join(', ')}>{components.length} 个</td>
                    <td className="sys-mgmt__td-ellipsis" title={endpoints.join('\n')}>
                      {endpoints.length === 0 ? (
                        <span className="sys-cluster__muted">未登记</span>
                      ) : (
                        <span>
                          {endpoints[0]}
                          {endpoints.length > 1 ? ` +${endpoints.length - 1}` : ''}
                        </span>
                      )}
                    </td>
                    <td>{formatTime(row.updateTime || row.createTime)}</td>
                    <td className="sys-mgmt__td-actions">
                      <button className="sys-mgmt__btn-link" onClick={() => void openEdit(row)}>
                        <Edit3 size={12} /> 编辑
                      </button>
                      <button className="sys-mgmt__btn-link" onClick={() => void openDiagnostics(row)}>
                        <Activity size={12} /> 诊断
                      </button>
                      <button
                        className={`sys-mgmt__btn-link ${row.status === 1 ? 'sys-mgmt__btn-link--warning' : ''}`}
                        onClick={() => toggleStatus(row)}
                      >
                        <Power size={12} /> {row.status === 1 ? '停用' : '启用'}
                      </button>
                      <button className="sys-mgmt__btn-link sys-mgmt__btn-link--danger" onClick={() => removeCluster(row)}>
                        <Trash2 size={12} /> 下线
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {dialogOpen && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal sys-mgmt__modal--role-binding">
            <div className="sys-mgmt__modal-header">
              <h3>{editingName ? `编辑集群 · ${editingName}` : '注册集群'}</h3>
              <button className="sys-mgmt__modal-close" onClick={() => setDialogOpen(false)}>
                ×
              </button>
            </div>
            <div className="sys-mgmt__modal-body">
              {formError && (
                <div className="sys-cluster__form-error">
                  <AlertTriangle size={13} /> {formError}
                </div>
              )}

              <div className="sys-mgmt__form-row">
                <div className="sys-mgmt__form-group">
                  <label>
                    集群名（clusterName） <span className="sys-mgmt__required">*</span>
                  </label>
                  <input
                    className="sys-mgmt__input"
                    value={form.clusterName}
                    disabled={Boolean(editingName)}
                    placeholder="如 doris-a（小写字母开头，2~64 位）"
                    onChange={event => setForm(prev => ({ ...prev, clusterName: event.target.value }))}
                  />
                  <div className="sys-mgmt__form-hint">主键，注册后不可改名；表身份与 Telemetry 后端 id 都基于它。</div>
                </div>
                <div className="sys-mgmt__form-group">
                  <label>显示名</label>
                  <input
                    className="sys-mgmt__input"
                    value={form.displayName}
                    placeholder="留空时用集群名"
                    onChange={event => setForm(prev => ({ ...prev, displayName: event.target.value }))}
                  />
                  <div className="sys-mgmt__form-hint">仅用于展示，改名不会影响归属，也不会 bump revision。</div>
                </div>
              </div>

              <div className="sys-mgmt__form-row">
                <div className="sys-mgmt__form-group">
                  <label>
                    类型 <span className="sys-mgmt__required">*</span>
                  </label>
                  <select
                    className="sys-mgmt__select"
                    value={form.clusterType}
                    disabled={Boolean(editingName)}
                    onChange={event => setForm(prev => ({ ...prev, clusterType: event.target.value }))}
                  >
                    {CLUSTER_TYPE_GROUPS.map(group => (
                      <optgroup key={group.label} label={group.label}>
                        {group.options.map(option => (
                          <option key={option.code} value={option.code}>
                            {option.label}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  <div className="sys-mgmt__form-hint">
                    {editingName ? '编辑时不允许改类型；需要换类型请新建集群后下线旧的。' : 'Hive / HBase / DolphinScheduler 为全局唯一实例，同类只允许一条启用记录。'}
                  </div>
                </div>
                <div className="sys-mgmt__form-group">
                  <label>集群版本</label>
                  <input
                    className="sys-mgmt__input"
                    value={form.clusterVersion}
                    placeholder="如 4.1.5（可留空）"
                    onChange={event => setForm(prev => ({ ...prev, clusterVersion: event.target.value }))}
                  />
                  <div className="sys-mgmt__form-hint">主表只作摘要，具体到角色版本时以子组件行为准。</div>
                </div>
              </div>

              <div className="sys-mgmt__form-row">
                <div className="sys-mgmt__form-group">
                  <label>作用域</label>
                  <select
                    className="sys-mgmt__select"
                    value={form.scope}
                    onChange={event => setForm(prev => ({ ...prev, scope: event.target.value as ClusterScope }))}
                  >
                    <option value="CLUSTER">多套（请求可带 clusterName）</option>
                    <option value="GLOBAL">全局唯一（不带集群参数）</option>
                  </select>
                </div>
                <div className="sys-mgmt__form-group">
                  <label>状态</label>
                  <select
                    className="sys-mgmt__select"
                    value={form.status}
                    onChange={event => setForm(prev => ({ ...prev, status: Number(event.target.value) }))}
                  >
                    <option value={1}>启用（参与归属解析）</option>
                    <option value={0}>停用（仅留档）</option>
                  </select>
                </div>
              </div>

              <div className="sys-mgmt__form-row">
                <div className="sys-mgmt__form-group">
                  <label>原生集群名（nativeClusterName）</label>
                  <input
                    className="sys-mgmt__input"
                    value={form.nativeClusterName}
                    placeholder="集群自身的名字，如 Doris 的 cluster_name"
                    onChange={event => setForm(prev => ({ ...prev, nativeClusterName: event.target.value }))}
                  />
                  <div className="sys-mgmt__form-hint">同一类型内必须唯一，用于与引擎侧名称对齐。</div>
                </div>
                <div className="sys-mgmt__form-group">
                  <label>Ranger 集群标识（rangerClusterKey）</label>
                  <input
                    className="sys-mgmt__input"
                    value={form.rangerClusterKey}
                    placeholder="Ranger service 名，如 doris-a"
                    onChange={event => setForm(prev => ({ ...prev, rangerClusterKey: event.target.value }))}
                  />
                  <div className="sys-mgmt__form-hint">与 Ranger 权限服务一一对应；必须全局唯一。</div>
                </div>
              </div>

              <div className="sys-mgmt__form-group">
                <label>备注</label>
                <textarea
                  className="sys-mgmt__input"
                  rows={2}
                  value={form.remark}
                  placeholder="环境、负责人、用途等"
                  onChange={event => setForm(prev => ({ ...prev, remark: event.target.value }))}
                />
              </div>

              <div className="sys-cluster__components">
                <div className="sys-cluster__components-head">
                  <div>
                    <span className="sys-cluster__components-title">角色与端点</span>
                    <span className="sys-mgmt__form-hint">
                      全量覆盖：保存时以本列表为准替换该集群所有角色行。密码留空表示保留原值。
                    </span>
                  </div>
                  <button className="sys-mgmt__btn sys-mgmt__btn--small" onClick={addComponent}>
                    <Plus size={12} /> 添加角色
                  </button>
                </div>

                {form.components.length === 0 && (
                  <div className="sys-cluster__comp-empty">还没有角色行。至少添加一行并填写连接串，否则启用时会被拒绝。</div>
                )}

                {form.components.map((component, index) => {
                  const authHint = AUTH_TYPES.find(item => item.value === component.authType)?.hint || '';
                  return (
                    <div className="sys-cluster__comp" key={component.key}>
                      <div className="sys-cluster__comp-head">
                        <span>角色 #{index + 1}</span>
                        <button className="sys-mgmt__btn-link sys-mgmt__btn-link--danger" onClick={() => removeComponent(component.key)}>
                          <Trash2 size={12} /> 移除
                        </button>
                      </div>
                      <div className="sys-cluster__comp-grid">
                        <div className="sys-mgmt__form-group">
                          <label>角色 role</label>
                          <input
                            className="sys-mgmt__input"
                            list={datalistId}
                            value={component.role}
                            placeholder={roleOptions[0] || 'fe'}
                            onChange={event => patchComponent(component.key, { role: event.target.value })}
                          />
                        </div>
                        <div className="sys-mgmt__form-group">
                          <label>版本</label>
                          <input
                            className="sys-mgmt__input"
                            value={component.version}
                            placeholder="留空按 unknown"
                            onChange={event => patchComponent(component.key, { version: event.target.value })}
                          />
                        </div>
                        <div className="sys-mgmt__form-group">
                          <label>认证</label>
                          <select
                            className="sys-mgmt__select"
                            value={component.authType}
                            onChange={event => patchComponent(component.key, { authType: event.target.value as ClusterAuthType })}
                          >
                            {AUTH_TYPES.map(item => (
                              <option key={item.value} value={item.value}>
                                {item.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="sys-mgmt__form-group sys-cluster__comp-span-3">
                          <label>连接串 connectInfo</label>
                          <input
                            className="sys-mgmt__input"
                            value={component.connectInfo}
                            placeholder={connectExample}
                            onChange={event => patchComponent(component.key, { connectInfo: event.target.value })}
                          />
                          <div className="sys-mgmt__form-hint">
                            协议 + host:port（可带 path/库名）。不允许内联账号密码；未登记的端口无法参与端点反查。
                          </div>
                        </div>
                        <div className="sys-mgmt__form-group">
                          <label>账号</label>
                          <input
                            className="sys-mgmt__input"
                            value={component.adminUsername}
                            placeholder={component.authType === 'none' ? '当前认证不需要' : '用户名'}
                            disabled={component.authType === 'none'}
                            onChange={event => patchComponent(component.key, { adminUsername: event.target.value })}
                          />
                        </div>
                        <div className="sys-mgmt__form-group">
                          <label>密码 / 令牌</label>
                          <input
                            className="sys-mgmt__input"
                            type="password"
                            value={component.adminPassword}
                            placeholder={
                              component.hasCredential ? '已配置，留空保留原值' : component.authType === 'token' ? 'DS token' : '密码'
                            }
                            disabled={component.authType === 'none'}
                            onChange={event => patchComponent(component.key, { adminPassword: event.target.value })}
                          />
                          <div className="sys-mgmt__form-hint">{authHint}；密文落库，接口只回是否已配置。</div>
                        </div>
                        <div className="sys-mgmt__form-group sys-cluster__comp-span-4">
                          <label>扩展参数 extraParams（JSON 对象）</label>
                          <input
                            className="sys-mgmt__input"
                            value={component.extraParams}
                            placeholder='如 {"index":"dataforge-logs-*"} 或 {"project-codes":[183115978154240]}'
                            onChange={event => patchComponent(component.key, { extraParams: event.target.value })}
                          />
                          <div className="sys-mgmt__form-hint">
                            Telemetry 的非连接参数（index / mode / path-prefix / zone / api-prefix 等），留空表示不配置。
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
                {roleOptions.length > 0 && (
                  <datalist id={datalistId}>
                    {roleOptions.map(role => (
                      <option key={role} value={role} />
                    ))}
                  </datalist>
                )}
              </div>
            </div>
            <div className="sys-mgmt__modal-footer">
              <button className="sys-mgmt__btn" onClick={() => setDialogOpen(false)} disabled={submitting}>
                取消
              </button>
              <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={() => void submit()} disabled={submitting}>
                {submitting ? '保存中...' : '保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirm && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__confirm-dialog">
            <h4>{confirm.title}</h4>
            <p>{confirm.message}</p>
            <div className="sys-mgmt__confirm-actions">
              <button className="sys-mgmt__btn" onClick={() => setConfirm(null)}>
                取消
              </button>
              <button
                className={`sys-mgmt__btn ${confirm.danger ? 'sys-mgmt__btn--danger' : 'sys-mgmt__btn--primary'}`}
                onClick={() => confirm.onConfirm()}
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}

      {diagOpen && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal sys-mgmt__modal--wide sys-cluster__diag-modal">
            <div className="sys-mgmt__modal-header">
              <h3>Telemetry 连接诊断 · {diagName}</h3>
              <button className="sys-mgmt__modal-close" onClick={() => setDiagOpen(false)}>
                ×
              </button>
            </div>
            <div className="sys-mgmt__modal-body">
              <p className="sys-mgmt__form-hint">
                这里只做静态判定（地址/认证/参数是否齐备），不会真的连接目标主机；BLOCKED 项按「缺口」补齐后即可被 Telemetry 使用。
              </p>
              {diagLoading ? (
                <div className="sys-cluster__muted">检测中...</div>
              ) : !diag ? (
                <div className="sys-cluster__muted">该集群没有对应的 Telemetry 组件（该类型暂不需要后端装配）。</div>
              ) : (
                <>
                  {(diag.findings || []).length > 0 && (
                    <div className="sys-cluster__issues sys-cluster__issues--inline">
                      <ul>
                        {(diag.findings || []).map((finding, index) => (
                          <li key={index}>{finding}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <table className="sys-mgmt__table sys-cluster__diag-table">
                    <thead>
                      <tr>
                        <th>组件</th>
                        <th>状态</th>
                        <th>地址</th>
                        <th>缺口 / 待补参数</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(diag.bindings || []).map((binding: TelemetryClusterBinding, index: number) => {
                        const address = binding.jdbcUrl || (binding.baseUrls || [])[0] || '-';
                        const gaps = [...(binding.blockers || []), ...(binding.pendingSettings || [])];
                        return (
                          <tr key={`${binding.component}-${index}`}>
                            <td>
                              <div>{binding.component}</div>
                              <div className="sys-cluster__name-sub">
                                {binding.role || '-'} {binding.version ? `· ${binding.version}` : ''}
                              </div>
                            </td>
                            <td>
                              <span
                                className={`sys-mgmt__tag ${binding.status === 'CONNECTABLE' ? 'sys-mgmt__tag--success' : 'sys-mgmt__tag--danger'}`}
                              >
                                {binding.status === 'CONNECTABLE' ? '可连接' : '受阻'}
                              </span>
                            </td>
                            <td className="sys-mgmt__td-ellipsis" title={address}>
                              {address}
                            </td>
                            <td>
                              {gaps.length === 0 ? (
                                <span className="sys-cluster__muted">无</span>
                              ) : (
                                <ul className="sys-cluster__gap-list">
                                  {gaps.map((gap, gapIndex) => (
                                    <li key={gapIndex}>{gap}</li>
                                  ))}
                                </ul>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {diagFindings.length > 0 && (
                    <div className="sys-cluster__muted">注册表整体提示：{diagFindings.join('；')}</div>
                  )}
                </>
              )}
            </div>
            <div className="sys-mgmt__modal-footer">
              <button
                className="sys-mgmt__btn"
                onClick={() => void loadDiagnostics(diagName, true)}
                disabled={diagLoading}
              >
                <RefreshCw size={13} /> 重新检测
              </button>
              <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={() => setDiagOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ClusterConfigTab;
