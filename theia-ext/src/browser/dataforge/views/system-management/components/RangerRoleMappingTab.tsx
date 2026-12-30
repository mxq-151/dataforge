import React, { useCallback, useEffect, useState } from 'react';
import { Edit3, Link2, RefreshCw, Search, ShieldAlert, Unlink, Wand2 } from 'lucide-react';
import type {
  RangerConvergeResult,
  RangerFailure,
  RangerHealth,
  RangerRoleMapping,
  ProxyRoleView
} from '../../../api/ranger';
import { describeRangerError, describeRangerFailure } from '../../../api/ranger';
import { rangerService } from '../../../services/ranger-service';
import { systemRoleApi } from '../../../api/systemRole';
import { proxyApi } from '../../../api/systemProxy';
import type { RoleInfo } from '../../../api/systemRole';
import type { ProxyVO } from '../../../api/systemProxy';
import { useToast } from '../../../components/Toast';
import { renderPagination } from './PermissionShared';

const PAGE_SIZE = 20;

/** 与后端一致：^[a-zA-Z][a-zA-Z0-9._-]{0,127}$，且不允许 *。 */
const ROLE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/;

function validateRoleIdentifier(name: string): string | null {
  if (!name) return '请填写角色标识';
  if (name.includes('*')) return '角色标识不允许包含 *';
  if (!ROLE_ID_PATTERN.test(name)) {
    return '角色标识需以字母开头，仅含字母、数字、点、下划线、短横线，长度不超过 128';
  }
  return null;
}

/** 角色标识预览：后端规则为 df_<代理用户码>_<角色码>，非法字符替换为 _ 并合并连续 _。 */
function previewRoleIdentifier(proxyCode?: string, roleCode?: string): string {
  if (!proxyCode || !roleCode) return '';
  return `df_${proxyCode}_${roleCode}`
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 128);
}

interface PreviewState {
  title: string;
  message: string;
  confirmText: string;
  result: RangerConvergeResult | null;
  onConfirm: () => Promise<void>;
}

interface CreateForm {
  proxyId: number | '';
  roleId: number | '';
  rangerRole: string;
  description: string;
}

const emptyCreateForm = (): CreateForm => ({ proxyId: '', roleId: '', rangerRole: '', description: '' });

interface RangerRoleMappingTabProps {
  embedded?: boolean;
  /** 角色视角：固定角色，仅管理该角色的代理用户绑定（用于角色定义表格的「绑定代理用户」弹窗） */
  fixedRole?: RoleInfo;
}

/**
 * 代理用户与角色绑定。
 *
 * 角色属于代理用户、不能跨代理用户共享；用户是代理用户的登录身份。这里为代理用户绑定角色，
 * 平台会在 Ranger 侧登记同名角色实体，策略主体直接写该角色，因此角色加人/减人
 * 不会改动策略。改名与解绑会先收敛引用该角色的策略，执行前统一 dry-run 预览。
 *
 * 传入 fixedRole 时切换为「角色视角」：列表只展示该角色的代理用户绑定，绑定弹窗中
 * 角色固定，只需选择代理用户。
 */
const RangerRoleMappingTab: React.FC<RangerRoleMappingTabProps> = ({ embedded = false, fixedRole }) => {
  const toast = useToast();

  const [health, setHealth] = useState<RangerHealth | null>(null);
  const [healthFailure, setHealthFailure] = useState<RangerFailure | null>(null);

  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [mappings, setMappings] = useState<RangerRoleMapping[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);

  const [proxies, setProxies] = useState<ProxyVO[]>([]);
  const [roles, setRoles] = useState<RoleInfo[]>([]);

  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState<CreateForm>(emptyCreateForm());
  const [proxyRoles, setProxyRoles] = useState<ProxyRoleView[]>([]);
  const [proxyRolesLoading, setProxyRolesLoading] = useState(false);
  const [proxyRolesError, setProxyRolesError] = useState<string | null>(null);
  const [submitLoading, setSubmitLoading] = useState(false);

  const [renameTarget, setRenameTarget] = useState<RangerRoleMapping | null>(null);
  const [renameRole, setRenameRole] = useState('');
  const [renameDescription, setRenameDescription] = useState('');

  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [bootstrapLoading, setBootstrapLoading] = useState(false);
  const [bootstrapPlan, setBootstrapPlan] = useState<RangerRoleMapping[]>([]);

  const banner: RangerFailure | null =
    healthFailure ??
    (health && !health.enabled
      ? {
          kind: 'unknown',
          title: '后端未启用 Ranger',
          detail: '后端配置 dataforge.ranger.enabled=false，角色绑定与授权能力未开启。',
          hint: '启用 Ranger 后重启 dataforge-server，再刷新本页。'
        }
      : health && !health.reachable
        ? {
            kind: 'ranger-unreachable',
            title: '权限服务不可用（Ranger 不可达）',
            detail: health.error || `无法连接 ${health.adminUrl || 'Ranger Admin'}`,
            hint: '为避免误放行，角色绑定与策略操作已禁用；请确认 Ranger Admin 正常运行（默认 http://127.0.0.1:6080）。'
          }
        : null);
  const unavailable = banner !== null;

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

  const loadMappings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await rangerService.listRoleMappings({
        keyword: fixedRole ? undefined : keyword,
        roleId: fixedRole?.id,
        current: page,
        size: PAGE_SIZE
      });
      setMappings(res.data?.records || []);
      setTotal(res.data?.total || 0);
    } catch (e) {
      setMappings([]);
      setTotal(0);
      toast.error(describeRangerError(e, { probe: true, scope: 'mapping', path: 'GET /api/ranger/role-mappings' }));
    } finally {
      setLoading(false);
    }
  }, [keyword, page, fixedRole, toast]);

  const loadOptions = useCallback(async () => {
    const [proxyRes, roleRes] = await Promise.allSettled([
      proxyApi.getList({ current: 1, size: 500 }),
      systemRoleApi.getAllRoles()
    ]);
    setProxies(proxyRes.status === 'fulfilled' ? proxyRes.value.data?.records || [] : []);
    setRoles(roleRes.status === 'fulfilled' ? roleRes.value.data || [] : []);
  }, []);

  useEffect(() => {
    void loadHealth();
    void loadOptions();
  }, [loadHealth, loadOptions]);

  useEffect(() => {
    void loadMappings();
  }, [loadMappings]);

  /** 角色列表随所选代理用户收敛：只保留尚未绑定到该代理用户的角色。 */
  const loadProxyRoles = useCallback(
    async (proxyId: number | '') => {
      if (!proxyId) {
        setProxyRoles([]);
        setProxyRolesError(null);
        return;
      }
      setProxyRolesLoading(true);
      setProxyRolesError(null);
      try {
        const res = await rangerService.listProxyRoles(Number(proxyId));
        setProxyRoles(res.data || []);
      } catch (e) {
        setProxyRoles([]);
        setProxyRolesError(describeRangerError(e, { path: `GET /api/ranger/proxies/${proxyId}/roles` }));
      } finally {
        setProxyRolesLoading(false);
      }
    },
    []
  );

  const handleProxyChange = (value: string) => {
    const proxyId = value ? Number(value) : '';
    setCreateForm(form => ({ ...form, proxyId, roleId: fixedRole ? fixedRole.id : '' }));
    void loadProxyRoles(proxyId);
  };

  const selectedProxy = proxies.find(t => t.id === createForm.proxyId);
  const selectedRole = fixedRole ?? roles.find(r => r.id === createForm.roleId);
  const generatedRoleId = previewRoleIdentifier(selectedProxy?.proxyCode, selectedRole?.roleCode);
  const boundRoleIds = new Set(proxyRoles.map(item => item.roleId));
  const fixedRoleAlreadyBound = fixedRole ? boundRoleIds.has(fixedRole.id) : false;
  const availableRoles = fixedRole
    ? fixedRoleAlreadyBound
      ? []
      : [fixedRole]
    : roles.filter(role => !boundRoleIds.has(role.id));

  const handleCreate = async () => {
    if (!createForm.proxyId) {
      toast.warning('请选择代理用户');
      return;
    }
    const roleId = fixedRole ? fixedRole.id : createForm.roleId;
    if (!roleId) {
      toast.warning('请选择角色');
      return;
    }
    if (fixedRole && fixedRoleAlreadyBound) {
      toast.warning('该代理用户已绑定该角色，无需重复绑定');
      return;
    }
    if (fixedRole && proxyRolesError) {
      toast.warning('无法确认该代理用户的绑定状态，请重试读取后再绑定');
      return;
    }
    const custom = createForm.rangerRole.trim();
    if (custom) {
      const error = validateRoleIdentifier(custom);
      if (error) {
        toast.warning(error);
        return;
      }
    }
    setSubmitLoading(true);
    try {
      const res = await rangerService.createRoleMapping({
        proxyId: Number(createForm.proxyId),
        roleId: Number(roleId),
        rangerRole: custom || undefined,
        description: createForm.description.trim() || undefined
      });
      const mapping = res.data;
      toast.info(
        mapping
          ? `角色已绑定：${mapping.proxyName} / ${mapping.roleName}（标识 ${mapping.rangerRole}）`
          : '角色已绑定'
      );
      setCreateOpen(false);
      setCreateForm(emptyCreateForm());
      setProxyRoles([]);
      await loadMappings();
      await loadHealth();
    } catch (e) {
      toast.error(
        describeRangerError(e, { scope: 'mapping', path: 'POST /api/ranger/role-mappings' })
      );
    } finally {
      setSubmitLoading(false);
    }
  };

  const openRename = (row: RangerRoleMapping) => {
    setRenameTarget(row);
    setRenameRole(row.rangerRole);
    setRenameDescription(row.description || '');
  };

  const submitRename = async () => {
    if (!renameTarget) return;
    const nextRole = renameRole.trim();
    const error = validateRoleIdentifier(nextRole);
    if (error) {
      toast.warning(error);
      return;
    }
    const description = renameDescription.trim();
    if (nextRole === renameTarget.rangerRole) {
      setSubmitLoading(true);
      try {
        await rangerService.updateRoleMapping(renameTarget.id, { description }, false);
        toast.info('绑定说明已更新');
        setRenameTarget(null);
        await loadMappings();
      } catch (e) {
        toast.error(
          describeRangerError(e, { scope: 'mapping', path: `PUT /api/ranger/role-mappings/${renameTarget.id}` })
        );
      } finally {
        setSubmitLoading(false);
      }
      return;
    }

    setSubmitLoading(true);
    try {
      // 改角色标识会收敛所有引用旧标识的策略：先 dry-run 预览。
      const res = await rangerService.updateRoleMapping(
        renameTarget.id,
        { rangerRole: nextRole, description },
        true
      );
      const previewResult = res.data;
      setRenameTarget(null);
      setPreview({
        title: '确认修改角色标识',
        message: `将把角色「${renameTarget.proxyName} / ${renameTarget.roleName}」的标识从 ${renameTarget.rangerRole} 改为 ${nextRole}，并同步更新策略中的角色主体，将影响 ${previewResult?.affectedPolicyCount ?? 0} 条策略。`,
        confirmText: '确认修改',
        result: previewResult || null,
        onConfirm: async () => {
          await rangerService.updateRoleMapping(renameTarget.id, { rangerRole: nextRole, description }, false);
          toast.info('角色标识已更新，相关策略主体已同步');
          await loadMappings();
        }
      });
    } catch (e) {
      toast.error(
        describeRangerError(e, { scope: 'mapping', path: `PUT /api/ranger/role-mappings/${renameTarget.id}?dryRun=true` })
      );
    } finally {
      setSubmitLoading(false);
    }
  };

  const openUnbind = async (row: RangerRoleMapping) => {
    setPreviewLoading(true);
    try {
      // 解绑前先预览会影响哪些策略，避免用户不清楚收敛范围。
      const res = await rangerService.roleMappingPolicies(row.id);
      const result = res.data;
      setPreview({
        title: '确认解绑角色',
        message: `解绑「${row.proxyName} / ${row.roleName}」（角色标识 ${row.rangerRole}）将影响 ${result?.affectedPolicyCount ?? 0} 条策略（移除这些策略中的该角色主体）。`,
        confirmText: '确认解绑',
        result: result || null,
        onConfirm: async () => {
          await rangerService.deleteRoleMapping(row.id, { dryRun: false, deleteRangerRole: true });
          toast.info('角色已解绑，相关策略主体已收敛');
          await loadMappings();
        }
      });
    } catch (e) {
      toast.error(
        describeRangerError(e, { scope: 'mapping', path: `GET /api/ranger/role-mappings/${row.id}/policies` })
      );
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleBootstrap = async () => {
    setBootstrapLoading(true);
    try {
      const res = await rangerService.bootstrapRoleMappings({ dryRun: true });
      const planned = res.data || [];
      if (planned.length === 0) {
        toast.info('没有待补建的角色：已分配给代理用户的角色都已登记');
        return;
      }
      setPreview({
        title: '批量补建角色绑定',
        message: `将为 ${planned.length} 个尚未登记角色实体的「代理用户角色」补建绑定，是否继续？`,
        confirmText: '确认补建',
        result: null,
        onConfirm: async () => {
          const created = await rangerService.bootstrapRoleMappings({ dryRun: false });
          toast.info(`已补建 ${created.data?.length ?? 0} 条角色绑定`);
          await loadMappings();
        }
      });
      // 补建预览复用同一弹窗，额外展示待建清单。
      setBootstrapPlan(planned);
    } catch (e) {
      toast.error(
        describeRangerError(e, { scope: 'mapping', path: 'POST /api/ranger/role-mappings/bootstrap' })
      );
    } finally {
      setBootstrapLoading(false);
    }
  };

  const handlePreviewConfirm = async () => {
    if (!preview) return;
    setPreviewLoading(true);
    try {
      await preview.onConfirm();
      setPreview(null);
      setBootstrapPlan([]);
    } catch (e) {
      toast.error(describeRangerError(e, { scope: 'mapping', path: preview.title }));
    } finally {
      setPreviewLoading(false);
    }
  };

  return (
    <div className={embedded ? undefined : 'sys-mgmt__section'}>
      {!fixedRole && (
        <div className="sys-mgmt__ranger-header">
          <div>
            <div className="sys-mgmt__section-title">
              <Link2 size={14} /> 代理用户与角色
            </div>
            <div className="sys-mgmt__ranger-subtitle">
              角色属于代理用户，不能跨代理用户共享；用户是代理用户的登录身份。为代理用户绑定角色即授予该代理用户全部用户相应权限，
              角色加人/减人无需改动策略。修改角色标识或解绑会先收敛相关策略。
            </div>
          </div>
          <button
            className="sys-mgmt__btn"
            onClick={() => {
              void loadHealth();
              void loadMappings();
              void loadOptions();
            }}
          >
            <RefreshCw size={14} /> 刷新
          </button>
        </div>
      )}

      {banner && (
        <div className="sys-mgmt__ranger-banner">
          <ShieldAlert size={16} />
          <div>
            <div className="sys-mgmt__ranger-banner-title">{banner.title}</div>
            <div className="sys-mgmt__ranger-banner-detail">{banner.detail}</div>
            <div className="sys-mgmt__ranger-banner-hint">{banner.hint}</div>
          </div>
          <button className="sys-mgmt__btn" onClick={() => void loadHealth()}>
            重试
          </button>
        </div>
      )}

      <div className="sys-mgmt__toolbar">
        {fixedRole ? (
          <div className="sys-mgmt__section-title">
            <Link2 size={14} /> 已绑定代理用户
          </div>
        ) : (
          <div className="sys-mgmt__search">
            <Search size={14} />
            <input
              placeholder="搜索代理用户 / 角色"
              value={keyword}
              onChange={e => {
                setKeyword(e.target.value);
                setPage(1);
              }}
            />
          </div>
        )}
        <div className="sys-mgmt__toolbar-actions">
          {!fixedRole && (
            <button
              className="sys-mgmt__btn"
              disabled={unavailable || bootstrapLoading}
              onClick={() => void handleBootstrap()}
              title="为已分配给代理用户但尚未登记的角色补建绑定"
            >
              <Wand2 size={14} /> {bootstrapLoading ? '补建中...' : '补建未登记角色'}
            </button>
          )}
          <button
            className="sys-mgmt__btn sys-mgmt__btn--primary"
            disabled={unavailable}
            onClick={() => {
              setCreateForm(fixedRole ? { ...emptyCreateForm(), roleId: fixedRole.id } : emptyCreateForm());
              setProxyRoles([]);
              setProxyRolesError(null);
              setCreateOpen(true);
            }}
          >
            <Link2 size={14} /> {fixedRole ? '绑定代理用户' : '绑定角色'}
          </button>
        </div>
      </div>

      <div className="sys-mgmt__table-wrap">
        <table className="sys-mgmt__table">
          <thead>
            <tr>
              <th>代理用户</th>
              <th>角色</th>
              <th>角色编码</th>
              <th>角色标识</th>
              <th>绑定方式</th>
              <th>更新时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={7} className="sys-mgmt__table-empty">
                  加载中...
                </td>
              </tr>
            ) : mappings.length === 0 ? (
              <tr>
                <td colSpan={7} className="sys-mgmt__table-empty">
                  {fixedRole
                    ? '该角色尚未绑定任何代理用户。点击「绑定代理用户」为该角色分配代理用户。'
                    : '暂无代理用户角色绑定。点击「绑定角色」为代理用户分配角色后，该代理用户用户即获得对应数据权限。'}
                </td>
              </tr>
            ) : (
              mappings.map(row => (
                <tr key={row.id}>
                  <td>
                    <span className="sys-mgmt__tag sys-mgmt__tag--info">{row.proxyName}</span>
                    <div className="sys-mgmt__cell-sub">{row.proxyCode}</div>
                  </td>
                  <td>{row.roleName}</td>
                  <td>
                    <span className="sys-mgmt__tag">{row.roleCode}</span>
                  </td>
                  <td>
                    <code className="sys-mgmt__code">{row.rangerRole}</code>
                  </td>
                  <td>{row.autoGenerated === false ? '手工指定' : '平台生成'}</td>
                  <td>{row.updateTime || row.createTime || '-'}</td>
                  <td>
                    <div className="sys-mgmt__row-actions">
                      <button className="sys-mgmt__btn sys-mgmt__btn--sm" disabled={unavailable} onClick={() => openRename(row)}>
                        <Edit3 size={12} /> 改标识
                      </button>
                      <button
                        className="sys-mgmt__btn sys-mgmt__btn--sm sys-mgmt__btn--danger"
                        disabled={unavailable || previewLoading}
                        onClick={() => void openUnbind(row)}
                      >
                        <Unlink size={12} /> 解绑
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {renderPagination(total, page, PAGE_SIZE, setPage)}

      {createOpen && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal" style={{ maxWidth: 560 }}>
            <div className="sys-mgmt__modal-header">
              <span>{fixedRole ? '绑定代理用户' : '绑定角色'}</span>
              <button className="sys-mgmt__modal-close" onClick={() => setCreateOpen(false)}>
                ✕
              </button>
            </div>
            <div className="sys-mgmt__modal-body">
              <div className="sys-mgmt__form-item">
                <label className="sys-mgmt__form-label">
                  代理用户 <span className="sys-mgmt__required">*</span>
                </label>
                <select
                  className="sys-mgmt__select"
                  value={createForm.proxyId}
                  onChange={e => handleProxyChange(e.target.value)}
                >
                  <option value="">请选择代理用户</option>
                  {proxies.map(proxy => (
                    <option key={proxy.id} value={proxy.id}>
                      {proxy.proxyName}（{proxy.proxyCode}）
                    </option>
                  ))}
                </select>
                <div className="sys-mgmt__form-hint">用户与代理用户一一对应；为该代理用户绑定角色后，其用户即继承该角色权限。</div>
              </div>

              <div className="sys-mgmt__form-item">
                <label className="sys-mgmt__form-label">
                  角色 {!fixedRole && <span className="sys-mgmt__required">*</span>}
                </label>
                {fixedRole ? (
                  <div className="sys-mgmt__form-static">
                    {fixedRole.roleName}（{fixedRole.roleCode}）
                  </div>
                ) : (
                  <select
                    className="sys-mgmt__select"
                    value={createForm.roleId}
                    disabled={!createForm.proxyId || proxyRolesLoading || !!proxyRolesError}
                    onChange={e => setCreateForm(form => ({ ...form, roleId: e.target.value ? Number(e.target.value) : '' }))}
                  >
                    <option value="">
                      {!createForm.proxyId
                        ? '请先选择代理用户'
                        : proxyRolesLoading
                          ? '加载该代理用户角色...'
                          : availableRoles.length === 0
                            ? '该代理用户已绑定全部角色'
                            : '请选择角色'}
                    </option>
                    {availableRoles.map(role => (
                      <option key={role.id} value={role.id}>
                        {role.roleName}（{role.roleCode}）
                      </option>
                    ))}
                  </select>
                )}
                {proxyRolesError && (
                  <div className="sys-mgmt__form-hint sys-mgmt__form-hint--error">
                    无法读取该代理用户已绑定角色：{proxyRolesError}
                    <button className="sys-mgmt__link" onClick={() => void loadProxyRoles(createForm.proxyId)}>
                      重试
                    </button>
                  </div>
                )}
                {!proxyRolesError && createForm.proxyId && availableRoles.length === 0 && !proxyRolesLoading && (
                  <div className="sys-mgmt__form-hint">
                    {fixedRole ? '该代理用户已绑定该角色，无需重复绑定。' : '该代理用户已绑定全部角色，无需重复绑定。'}
                  </div>
                )}
              </div>

              <div className="sys-mgmt__form-item">
                <label className="sys-mgmt__form-label">角色标识</label>
                <input
                  className="sys-mgmt__input"
                  placeholder="留空自动生成"
                  value={createForm.rangerRole}
                  onChange={e => setCreateForm(form => ({ ...form, rangerRole: e.target.value }))}
                />
                <div className="sys-mgmt__form-hint">
                  {createForm.rangerRole.trim()
                    ? `将使用手工角色标识：${createForm.rangerRole.trim()}`
                    : generatedRoleId
                      ? `留空将自动生成：${generatedRoleId}`
                      : '选择代理用户与角色后展示自动生成结果'}
                </div>
              </div>

              <div className="sys-mgmt__form-item">
                <label className="sys-mgmt__form-label">说明</label>
                <textarea
                  className="sys-mgmt__textarea"
                  rows={2}
                  placeholder="可选，例如：该角色负责仓储域数据开发"
                  value={createForm.description}
                  onChange={e => setCreateForm(form => ({ ...form, description: e.target.value }))}
                />
              </div>
            </div>
            <div className="sys-mgmt__modal-footer">
              <button className="sys-mgmt__btn" onClick={() => setCreateOpen(false)}>
                取消
              </button>
              <button
                className="sys-mgmt__btn sys-mgmt__btn--primary"
                disabled={submitLoading || unavailable || (!!fixedRole && !!createForm.proxyId && proxyRolesLoading)}
                onClick={() => void handleCreate()}
              >
                {submitLoading ? '提交中...' : '确认绑定'}
              </button>
            </div>
          </div>
        </div>
      )}

      {renameTarget && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal" style={{ maxWidth: 520 }}>
            <div className="sys-mgmt__modal-header">
              <span>修改角色标识</span>
              <button className="sys-mgmt__modal-close" onClick={() => setRenameTarget(null)}>
                ✕
              </button>
            </div>
            <div className="sys-mgmt__modal-body">
              <div className="sys-mgmt__form-item">
                <label className="sys-mgmt__form-label">绑定关系</label>
                <div className="sys-mgmt__form-static">
                  {renameTarget.proxyName} / {renameTarget.roleName}
                </div>
              </div>
              <div className="sys-mgmt__form-item">
                <label className="sys-mgmt__form-label">
                  角色标识 <span className="sys-mgmt__required">*</span>
                </label>
                <input
                  className="sys-mgmt__input"
                  value={renameRole}
                  onChange={e => setRenameRole(e.target.value)}
                />
                <div className="sys-mgmt__form-hint">
                  修改后会同步更新引用该角色的策略主体；提交前会先预览影响的策略数量。
                </div>
              </div>
              <div className="sys-mgmt__form-item">
                <label className="sys-mgmt__form-label">说明</label>
                <textarea
                  className="sys-mgmt__textarea"
                  rows={2}
                  value={renameDescription}
                  onChange={e => setRenameDescription(e.target.value)}
                />
              </div>
            </div>
            <div className="sys-mgmt__modal-footer">
              <button className="sys-mgmt__btn" onClick={() => setRenameTarget(null)}>
                取消
              </button>
              <button
                className="sys-mgmt__btn sys-mgmt__btn--primary"
                disabled={submitLoading || unavailable}
                onClick={() => void submitRename()}
              >
                {submitLoading ? '处理中...' : '保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {preview && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal" style={{ maxWidth: 620 }}>
            <div className="sys-mgmt__modal-header">
              <span>{preview.title}</span>
              <button className="sys-mgmt__modal-close" onClick={() => setPreview(null)}>
                ✕
              </button>
            </div>
            <div className="sys-mgmt__modal-body">
              <p className="sys-mgmt__preview-message">{preview.message}</p>
              {preview.result && preview.result.affectedPolicies.length > 0 && (
                <div className="sys-mgmt__table-wrap" style={{ maxHeight: 240, overflow: 'auto' }}>
                  <table className="sys-mgmt__table">
                    <thead>
                      <tr>
                        <th>策略</th>
                        <th>服务</th>
                        <th>角色主体变化</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.result.affectedPolicies.map(policy => (
                        <tr key={`${policy.serviceName}-${policy.policyId}`}>
                          <td>{policy.policyName}</td>
                          <td>{policy.serviceName}</td>
                          <td>
                            {[...(policy.allowRoles || []), ...(policy.denyRoles || [])].join('、') || '-'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {bootstrapPlan.length > 0 && (
                <div className="sys-mgmt__table-wrap" style={{ maxHeight: 240, overflow: 'auto' }}>
                  <table className="sys-mgmt__table">
                    <thead>
                      <tr>
                        <th>代理用户</th>
                        <th>角色</th>
                        <th>角色标识</th>
                      </tr>
                    </thead>
                    <tbody>
                      {bootstrapPlan.map(item => (
                        <tr key={item.id}>
                          <td>{item.proxyName}</td>
                          <td>{item.roleName}</td>
                          <td>{item.rangerRole}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <div className="sys-mgmt__modal-footer">
              <button className="sys-mgmt__btn" onClick={() => setPreview(null)}>
                取消
              </button>
              <button
                className="sys-mgmt__btn sys-mgmt__btn--primary"
                disabled={previewLoading}
                onClick={() => void handlePreviewConfirm()}
              >
                {previewLoading ? '处理中...' : preview.confirmText}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

export default RangerRoleMappingTab;
