import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, RefreshCw, Search, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react';
import type {
  RangerAccessType,
  RangerAuthorizeResult,
  RangerFailure,
  RangerGrant,
  RangerHealth,
  RangerResourceDef,
  RangerRoleRef,
  RangerServiceView
} from '../../../api/ranger';
import { describeRangerError, describeRangerFailure, primaryResourceDefs } from '../../../api/ranger';
import { rangerService } from '../../../services/ranger-service';
import { useAuth } from '../../../contexts/AuthContext';
import { useToast } from '../../../components/Toast';

type QueryMode = 'user' | 'role';

function renderResources(resources: Record<string, string[]>): React.ReactNode {
  const entries = Object.entries(resources || {});
  if (entries.length === 0) return <span style={{ color: '#666' }}>-</span>;
  return entries.map(([key, values]) => (
    <span key={key} className="sys-mgmt__tag sys-mgmt__tag--info" style={{ margin: '1px' }}>
      {key}: {values?.join(', ')}
    </span>
  ));
}

function renderRoles(roles: RangerRoleRef[] | undefined): React.ReactNode {
  if (!roles?.length) return null;
  return roles.map(role => (
    <span
      key={`${role.mappingId}-${role.rangerRole}`}
      className="sys-mgmt__tag sys-mgmt__tag--success"
      style={{ margin: '1px' }}
      title={role.rangerRole}
    >
      角色 {role.proxyName} / {role.roleName}
    </span>
  ));
}

/**
 * 鉴权校验：即时试算「某用户对某服务某资源某操作」是否放行，
 * 并按用户/角色查询 Ranger 中的有效授权。
 */
const RangerAuthorizationTab: React.FC = () => {
  const toast = useToast();
  const { user } = useAuth();

  const [health, setHealth] = useState<RangerHealth | null>(null);
  /** health 接口本身失败时的分类结果（后端连不上 / 缺接口 / 未登录…） */
  const [healthFailure, setHealthFailure] = useState<RangerFailure | null>(null);
  const [services, setServices] = useState<RangerServiceView[]>([]);

  const [username, setUsername] = useState(user?.username || '');
  const [serviceName, setServiceName] = useState('');
  const [action, setAction] = useState('');
  const [resourceDefs, setResourceDefs] = useState<RangerResourceDef[]>([]);
  const [accessTypes, setAccessTypes] = useState<RangerAccessType[]>([]);
  const [resources, setResources] = useState<Record<string, string>>({});
  const [resourceValues, setResourceValues] = useState<Record<string, string[]>>({});
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<RangerAuthorizeResult | null>(null);

  const [grantMode, setGrantMode] = useState<QueryMode>('user');
  const [grantPrincipal, setGrantPrincipal] = useState(user?.username || '');
  const [grantService, setGrantService] = useState('');
  const [grants, setGrants] = useState<RangerGrant[]>([]);
  const [grantsLoading, setGrantsLoading] = useState(false);

  /** 区分「后端连不上 / 后端缺 Ranger 接口 / Ranger 不可达」，不再一律报成 Ranger 不可达。 */
  const banner: RangerFailure | null =
    healthFailure ??
    (health && !health.enabled
      ? {
          kind: 'unknown',
          title: '后端未启用 Ranger',
          detail: '后端配置 dataforge.ranger.enabled=false，鉴权校验不可用。',
          hint: '启用 Ranger 后重启 dataforge-server，再刷新本页。'
        }
      : health && !health.reachable
        ? {
            kind: 'ranger-unreachable',
            title: '权限服务不可用（Ranger 不可达）',
            detail: health.error || `无法连接 ${health.adminUrl || 'Ranger Admin'}`,
            hint: '为避免误放行，鉴权校验已禁用；请确认 Ranger Admin 正常运行（默认 http://127.0.0.1:6080）。'
          }
        : null);
  const unavailable = banner !== null;

  useEffect(() => {
    if (user?.username) {
      setUsername(prev => prev || user.username);
      setGrantPrincipal(prev => prev || user.username);
    }
  }, [user?.username]);

  const loadHealth = useCallback(async () => {
    try {
      const res = await rangerService.health();
      setHealth(res.data);
      setHealthFailure(null);
    } catch (e) {
      setHealth(null);
      setHealthFailure(describeRangerFailure(e, { probe: true, path: 'GET /api/ranger/health' }));
    }
  }, []);

  const loadServices = useCallback(async () => {
    try {
      const res = await rangerService.listServices();
      const list = res.data || [];
      setServices(list);
      setServiceName(prev => (prev && list.some(s => s.name === prev) ? prev : list[0]?.name || ''));
    } catch (e) {
      console.error(e);
      setServices([]);
    }
  }, []);

  useEffect(() => {
    void loadHealth();
    void loadServices();
  }, [loadHealth, loadServices]);

  useEffect(() => {
    if (!serviceName) {
      setResourceDefs([]);
      setAccessTypes([]);
      return;
    }
    let cancelled = false;
    rangerService
      .getResources(serviceName)
      .then(res => {
        if (cancelled) return;
        const defs = primaryResourceDefs(res.data?.resourceDefs || []);
        setResourceDefs(defs);
        setAccessTypes(res.data?.accessTypes || []);
        setResourceValues(res.data?.resourceValues || {});
        setResources(prev => {
          const next: Record<string, string> = {};
          defs.forEach(def => {
            if (prev[def.name] !== undefined) next[def.name] = prev[def.name];
          });
          return next;
        });
        setAction(prev => {
          const list = res.data?.accessTypes || [];
          return prev && list.some(a => a.name === prev) ? prev : list[0]?.name || '';
        });
      })
      .catch(e => {
        if (cancelled) return;
        setResourceDefs([]);
        setAccessTypes([]);
        setResourceValues({});
        toast.error(describeRangerError(e, { path: `GET /api/ranger/services/${serviceName}/resources` }));
      });
    return () => {
      cancelled = true;
    };
  }, [serviceName, toast]);

  const handleAuthorize = async () => {
    if (!serviceName) {
      toast.warning('请选择 Ranger 服务');
      return;
    }
    if (!action) {
      toast.warning('请选择操作');
      return;
    }
    const normalized: Record<string, string> = {};
    Object.entries(resources).forEach(([key, value]) => {
      if (value.trim()) normalized[key] = value.trim();
    });
    if (Object.keys(normalized).length === 0) {
      toast.warning('请至少填写一个资源值');
      return;
    }
    setChecking(true);
    setResult(null);
    try {
      const res = await rangerService.authorize({
        username: username.trim() || undefined,
        serviceName,
        action,
        resources: normalized
      });
      setResult(res.data);
    } catch (e) {
      toast.error(describeRangerError(e, { path: 'POST /api/ranger/authorize' }));
    } finally {
      setChecking(false);
    }
  };

  const handleQueryGrants = async () => {
    const principal = grantPrincipal.trim();
    if (!principal) {
      toast.warning(grantMode === 'user' ? '请填写用户名' : '请填写角色标识');
      return;
    }
    setGrantsLoading(true);
    try {
      const res = await rangerService.grants({
        username: grantMode === 'user' ? principal : undefined,
        role: grantMode === 'role' ? principal : undefined,
        serviceName: grantService || undefined
      });
      setGrants(res.data || []);
    } catch (e) {
      setGrants([]);
      toast.error(describeRangerError(e, { path: 'GET /api/ranger/grants' }));
    } finally {
      setGrantsLoading(false);
    }
  };

  const proxyLabel = (data: RangerAuthorizeResult): string => {
    if (!data.proxyName && !data.proxyCode) return '无';
    if (data.proxyName && data.proxyCode) return `${data.proxyName}（${data.proxyCode}）`;
    return data.proxyName || data.proxyCode || '无';
  };

  /** 代理用户闸门：用户未归属代理用户、或代理用户下没有角色绑定，都会被显式拒绝，即使策略里有 * 也不放行。 */
  const gateText = (data: RangerAuthorizeResult): string => {
    if (data.rolesOverridden) return '调试覆盖：已跳过代理用户解析（仅管理员可用）';
    if (data.proxyBound === false) return '未通过：用户未归属代理用户';
    if (!data.roles || data.roles.length === 0) return '未通过：该代理用户下没有已绑定的角色';
    return '通过：已按「用户 → 代理用户 → 角色」解析出生效角色';
  };

  const gateDenied = (data: RangerAuthorizeResult): boolean =>
    !data.rolesOverridden && (data.proxyBound === false || !data.roles || data.roles.length === 0);

  return (
    <div className="sys-mgmt__section">
      <div className="sys-mgmt__ranger-header">
        <div>
          <div className="sys-mgmt__section-title">
            <ShieldCheck size={14} /> 鉴权校验与授权查询
          </div>
          <div className="sys-mgmt__ranger-subtitle">
            {health?.reachable
              ? `已连接 ${health.adminUrl || 'Ranger Admin'}，判定结果实时取自 Ranger 策略`
              : banner
                ? banner.title
                : '正在检查 Ranger 连接...'}
          </div>
        </div>
        <button className="sys-mgmt__btn" onClick={() => { void loadHealth(); void loadServices(); }}>
          <RefreshCw size={14} /> 刷新
        </button>
      </div>

      {banner && (
        <div className="sys-mgmt__ranger-banner">
          <ShieldAlert size={14} />
          <div>
            <div className="sys-mgmt__ranger-banner-title">{banner.title}</div>
            {banner.detail && <div className="sys-mgmt__ranger-banner-detail">{banner.detail}</div>}
            {banner.hint && <div className="sys-mgmt__ranger-banner-hint">处理建议：{banner.hint}</div>}
          </div>
        </div>
      )}

      <div className="sys-mgmt__ranger-scroll">
        <div className="sys-mgmt__ranger-card">
          <div className="sys-mgmt__section-title">即时鉴权</div>
        <div className="sys-mgmt__form-row">
          <div className="sys-mgmt__form-group">
            <label>用户</label>
            <input
              className="sys-mgmt__input"
              value={username}
              placeholder="留空则校验当前登录用户"
              onChange={e => setUsername(e.target.value)}
            />
          </div>
          <div className="sys-mgmt__form-group">
            <label>Ranger 服务</label>
            <select className="sys-mgmt__select" value={serviceName} onChange={e => setServiceName(e.target.value)}>
              {services.length === 0 && <option value="">暂无可用服务</option>}
              {services.map(s => (
                <option key={s.name} value={s.name}>
                  {s.displayName || s.name}（{s.name}）
                </option>
              ))}
            </select>
          </div>
          <div className="sys-mgmt__form-group">
            <label>操作</label>
            <select className="sys-mgmt__select" value={action} onChange={e => setAction(e.target.value)}>
              {accessTypes.length === 0 && <option value="">暂无操作</option>}
              {accessTypes.map(a => (
                <option key={a.name} value={a.name}>
                  {a.label || a.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="sys-mgmt__form-row">
          {resourceDefs.map(def => (
            <div key={def.name} className="sys-mgmt__form-group">
              <label>{def.label || def.name}</label>
              <input
                className="sys-mgmt__input"
                list={`ranger-auth-${def.name}`}
                value={resources[def.name] || ''}
                placeholder={def.name === 'path' ? '/data/dw/orders' : def.name === 'column' ? '*' : '资源值'}
                onChange={e => setResources(prev => ({ ...prev, [def.name]: e.target.value }))}
              />
              <datalist id={`ranger-auth-${def.name}`}>
                {(resourceValues[def.name] || []).map(value => (
                  <option key={value} value={value} />
                ))}
              </datalist>
            </div>
          ))}
        </div>
        <button className="sys-mgmt__btn sys-mgmt__btn--primary" disabled={checking || unavailable} onClick={handleAuthorize}>
          <Search size={14} /> {checking ? '校验中...' : '执行校验'}
        </button>

        {result && (
          <div className={`sys-mgmt__ranger-result sys-mgmt__ranger-result--${result.allowed ? 'allow' : 'deny'}`}>
            <div className="sys-mgmt__ranger-result-title">
              {result.allowed ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
              {result.allowed ? '允许' : '拒绝'}
              {result.explicitlyDenied && <span className="sys-mgmt__tag sys-mgmt__tag--danger">显式拒绝</span>}
            </div>
            <div className="sys-mgmt__ranger-result-rows">
              <div>
                <span>原因</span>
                <strong>{result.reason || '-'}</strong>
              </div>
              <div>
                <span>用户</span>
                <strong>{result.username}</strong>
              </div>
              <div>
                <span>效力</span>
                <strong>
                  <span className={`sys-mgmt__tag ${result.allowed ? 'sys-mgmt__tag--success' : 'sys-mgmt__tag--danger'}`}>
                    {result.allowed ? '允许' : '拒绝'}
                  </span>
                  {result.explicitlyDenied ? '（策略显式拒绝）' : ''}
                </strong>
              </div>
              <div>
                <span>所属代理用户</span>
                <strong>{proxyLabel(result)}</strong>
              </div>
              <div>
                <span>代理用户闸门</span>
                <strong>
                  <span className={`sys-mgmt__tag ${gateDenied(result) ? 'sys-mgmt__tag--danger' : 'sys-mgmt__tag--success'}`}>
                    {gateDenied(result) ? '未通过' : '通过'}
                  </span>{' '}
                  {gateText(result)}
                </strong>
              </div>
              <div>
                <span>生效角色</span>
                <strong>{result.roles?.length ? result.roles.join(', ') : '无（该代理用户下没有已绑定角色）'}</strong>
              </div>
              <div>
                <span>命中策略</span>
                <strong>{result.matchedPolicyName ? `${result.matchedPolicyName}（id=${result.matchedPolicyId}）` : '-'}</strong>
              </div>
              <div>
                <span>服务 / 操作</span>
                <strong>{result.serviceName} / {result.action}</strong>
              </div>
              <div>
                <span>资源</span>
                <strong>{Object.entries(result.resources || {}).map(([k, v]) => `${k}=${v}`).join(', ') || '-'}</strong>
              </div>
              <div>
                <span>判定时间</span>
                <strong>{result.evaluatedAt}</strong>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="sys-mgmt__ranger-card">
        <div className="sys-mgmt__section-title">按用户 / 角色查询授权</div>
        <div className="sys-mgmt__toolbar" style={{ padding: 0, border: 'none' }}>
          <div className="sys-mgmt__search-bar">
            <div className="sys-mgmt__switch">
              <button
                className={`sys-mgmt__switch-btn ${grantMode === 'user' ? 'sys-mgmt__switch-btn--active' : ''}`}
                onClick={() => {
                  setGrantMode('user');
                  setGrantPrincipal(user?.username || '');
                }}
              >
                按用户
              </button>
              <button
                className={`sys-mgmt__switch-btn ${grantMode === 'role' ? 'sys-mgmt__switch-btn--active' : ''}`}
                onClick={() => {
                  setGrantMode('role');
                  setGrantPrincipal('');
                }}
              >
                按角色
              </button>
            </div>
            <input
              className="sys-mgmt__input"
              value={grantPrincipal}
              placeholder={grantMode === 'user' ? '用户名，如 alice' : '角色标识，如 df_proxy_a_ops_engineer'}
              onChange={e => setGrantPrincipal(e.target.value)}
            />
            <select className="sys-mgmt__select sys-mgmt__select--small" value={grantService} onChange={e => setGrantService(e.target.value)}>
              <option value="">全部服务</option>
              {services.map(s => (
                <option key={s.name} value={s.name}>
                  {s.name}
                </option>
              ))}
            </select>
            <button className="sys-mgmt__btn sys-mgmt__btn--primary" disabled={grantsLoading || unavailable} onClick={handleQueryGrants}>
              <Search size={14} /> {grantsLoading ? '查询中...' : '查询'}
            </button>
          </div>
        </div>

        <div className="sys-mgmt__table-wrap" style={{ marginTop: 12 }}>
          <table className="sys-mgmt__table">
            <thead>
              <tr>
                <th>效果</th>
                <th>策略</th>
                <th>服务</th>
                <th>资源</th>
                <th>操作</th>
                <th>授权对象</th>
              </tr>
            </thead>
            <tbody>
              {grantsLoading ? (
                <tr>
                  <td colSpan={6} className="sys-mgmt__table-empty">
                    加载中...
                  </td>
                </tr>
              ) : grants.length === 0 ? (
                <tr>
                  <td colSpan={6} className="sys-mgmt__table-empty">
                    暂无授权记录
                  </td>
                </tr>
              ) : (
                grants.map((grant, idx) => (
                  <tr key={`${grant.policyId}-${idx}`}>
                    <td>
                      <span className={`sys-mgmt__tag sys-mgmt__tag--${grant.effect === 'deny' ? 'danger' : 'success'}`}>
                        {grant.effect === 'deny' ? '拒绝' : '允许'}
                      </span>
                    </td>
                    <td>
                      {grant.policyName}
                      <span style={{ color: '#888', fontSize: 11 }}>（id={grant.policyId}）</span>
                    </td>
                    <td>{grant.serviceName}</td>
                    <td>{renderResources(grant.resources)}</td>
                    <td>
                      {grant.accesses?.map(a => (
                        <span key={a} className="sys-mgmt__tag" style={{ margin: '1px', color: '#75beff' }}>
                          {a}
                        </span>
                      ))}
                    </td>
                    <td>
                      {grant.users?.map(u => (
                        <span key={`u-${u}`} className="sys-mgmt__tag sys-mgmt__tag--warning" style={{ margin: '1px' }}>
                          用户 {u}
                        </span>
                      ))}
                      {renderRoles(grant.roles)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        </div>
      </div>
    </div>
  );
};

export default RangerAuthorizationTab;
