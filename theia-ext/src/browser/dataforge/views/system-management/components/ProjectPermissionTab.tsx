import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Search, RotateCcw, Trash2 } from 'lucide-react';
import { PROJECT_PERM_TYPE_MAP, PROJECT_PERM_TYPE_TAG_MAP } from '../../../api/systemProjectPermission';
import type { ProjectPermissionVO } from '../../../api/systemProjectPermission';
import type { RoleInfo } from '../../../api/systemRole';
import type { ProjectInfo } from '../../../api/devProject';
import { projectPermissionService } from '../../../services/system-permission-service';
import { systemRoleService } from '../../../services/system-role-service';
import { projectService } from '../../../services/project-service';
import { useToast } from '../../../components/Toast';
import { renderPagination, useConfirmDialog } from './PermissionShared';

const PAGE_SIZE = 20;

/**
 * 项目权限：角色 ↔ 研发项目的访问级别。
 *
 * 这属于平台自身的项目协作权限，不是大数据组件的资源权限，
 * 因此不迁移到 Ranger（Ranger 只接管 HDFS/Hive/HBase/Kafka/YARN 等资源）。
 */
const ProjectPermissionTab: React.FC = () => {
  const toast = useToast();
  const { confirm, confirmModal } = useConfirmDialog();

  const [projectPermData, setProjectPermData] = useState<ProjectPermissionVO[]>([]);
  const [projectPermLoading, setProjectPermLoading] = useState(false);
  const [projectPermFilter, setProjectPermFilter] = useState({ roleId: null as number | null, projectId: null as number | null });
  const [projectPermPage, setProjectPermPage] = useState(1);
  const [projectPermDialogOpen, setProjectPermDialogOpen] = useState(false);
  const [projectPermForm, setProjectPermForm] = useState<{
    roleId: number | null;
    items: { projectId: number | null; permissionType: number }[];
  }>({ roleId: null, items: [{ projectId: null, permissionType: 1 }] });

  const [roleList, setRoleList] = useState<RoleInfo[]>([]);
  const [projectList, setProjectList] = useState<ProjectInfo[]>([]);
  const [submitLoading, setSubmitLoading] = useState(false);

  useEffect(() => {
    systemRoleService
      .listAll()
      .then(res => setRoleList(res.data || []))
      .catch(e => console.error('Failed to load roles:', e));
    projectService
      .list({ current: 1, size: 200 })
      .then(res => setProjectList(res.data.records || []))
      .catch(e => console.error('Failed to load projects:', e));
  }, []);

  const loadProjectPermData = useCallback(async () => {
    setProjectPermLoading(true);
    try {
      if (projectPermFilter.roleId) {
        const res = await projectPermissionService.getByRoleId(projectPermFilter.roleId);
        setProjectPermData(res.data || []);
      } else if (projectPermFilter.projectId) {
        const res = await projectPermissionService.getByProjectId(projectPermFilter.projectId);
        setProjectPermData(res.data || []);
      } else {
        const allResults: ProjectPermissionVO[] = [];
        for (const role of roleList) {
          try {
            const res = await projectPermissionService.getByRoleId(role.id);
            allResults.push(...(res.data || []));
          } catch (_) {
            /* 单个角色查询失败不影响整体列表 */
          }
        }
        setProjectPermData(allResults);
      }
      setProjectPermPage(1);
    } catch (e) {
      console.error(e);
      toast.error('项目权限加载失败');
    } finally {
      setProjectPermLoading(false);
    }
  }, [projectPermFilter, roleList, toast]);

  useEffect(() => {
    loadProjectPermData();
  }, [loadProjectPermData]);

  const pagedProjectPermData = useMemo(() => {
    const start = (projectPermPage - 1) * PAGE_SIZE;
    return projectPermData.slice(start, start + PAGE_SIZE);
  }, [projectPermData, projectPermPage]);

  const handleAddProjectPerm = () => {
    setProjectPermForm({ roleId: null, items: [{ projectId: null, permissionType: 1 }] });
    setProjectPermDialogOpen(true);
  };

  const handleDeleteProjectPerm = (row: ProjectPermissionVO) => {
    confirm({
      title: '确认删除',
      message: `确定要删除角色"${row.roleName}"对项目"${row.projectName}"的权限吗？`,
      onConfirm: async () => {
        try {
          await projectPermissionService.removePermission(row.roleId, row.projectId);
          loadProjectPermData();
          toast.info('项目权限已删除');
        } catch (e) {
          toast.error(`删除失败: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    });
  };

  const handleSubmitProjectPerm = async () => {
    if (!projectPermForm.roleId) {
      toast.warning('请选择角色');
      return;
    }
    const validItems = projectPermForm.items.filter(item => item.projectId !== null);
    if (validItems.length === 0) {
      toast.warning('请至少添加一条项目权限');
      return;
    }
    setSubmitLoading(true);
    try {
      await projectPermissionService.batchAssignPermissions({
        roleId: projectPermForm.roleId!,
        items: validItems as { projectId: number; permissionType: number }[]
      });
      setProjectPermDialogOpen(false);
      loadProjectPermData();
      toast.info('项目权限已保存');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '操作失败，请稍后重试');
    } finally {
      setSubmitLoading(false);
    }
  };

  return (
    <div className="sys-mgmt__section">
      <div className="sys-mgmt__toolbar">
        <div className="sys-mgmt__search-bar">
          <select
            className="sys-mgmt__select sys-mgmt__select--small"
            value={projectPermFilter.roleId || ''}
            onChange={e =>
              setProjectPermFilter(f => ({ ...f, roleId: e.target.value ? Number(e.target.value) : null, projectId: null }))
            }
          >
            <option value="">筛选角色</option>
            {roleList.map(r => (
              <option key={r.id} value={r.id}>
                {r.roleName}
              </option>
            ))}
          </select>
          <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={loadProjectPermData}>
            <Search size={14} /> 查询
          </button>
          <button className="sys-mgmt__btn" onClick={() => setProjectPermFilter({ roleId: null, projectId: null })}>
            <RotateCcw size={14} /> 重置
          </button>
        </div>
        <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={handleAddProjectPerm}>
          <Plus size={14} /> 批量分配
        </button>
      </div>
      <div className="sys-mgmt__table-wrap">
        <table className="sys-mgmt__table">
          <thead>
            <tr>
              <th>角色名称</th>
              <th>项目名称</th>
              <th>权限类型</th>
              <th>创建时间</th>
              <th className="sys-mgmt__th-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {projectPermLoading ? (
              <tr>
                <td colSpan={5} className="sys-mgmt__table-empty">
                  加载中...
                </td>
              </tr>
            ) : pagedProjectPermData.length === 0 ? (
              <tr>
                <td colSpan={5} className="sys-mgmt__table-empty">
                  暂无数据
                </td>
              </tr>
            ) : (
              pagedProjectPermData.map(row => (
                <tr key={`${row.roleId}-${row.projectId}`}>
                  <td>
                    <span className="sys-mgmt__tag sys-mgmt__tag--warning">{row.roleName}</span>
                  </td>
                  <td>{row.projectName}</td>
                  <td>
                    <span className={`sys-mgmt__tag sys-mgmt__tag--${PROJECT_PERM_TYPE_TAG_MAP[row.permissionType] || 'info'}`}>
                      {PROJECT_PERM_TYPE_MAP[row.permissionType] || row.permissionTypeName || '未知'}
                    </span>
                  </td>
                  <td>{row.createTime || '-'}</td>
                  <td className="sys-mgmt__td-actions">
                    <button className="sys-mgmt__btn-link sys-mgmt__btn-link--danger" onClick={() => handleDeleteProjectPerm(row)}>
                      <Trash2 size={12} /> 删除
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {renderPagination(projectPermPage, projectPermData.length, PAGE_SIZE, setProjectPermPage)}

      {projectPermDialogOpen && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal sys-mgmt__modal--wide">
            <div className="sys-mgmt__modal-header">
              <h3>批量分配项目权限</h3>
              <button className="sys-mgmt__modal-close" onClick={() => setProjectPermDialogOpen(false)}>
                ×
              </button>
            </div>
            <div className="sys-mgmt__modal-body">
              <div className="sys-mgmt__form-group">
                <label>
                  选择角色 <span className="sys-mgmt__required">*</span>
                </label>
                <select
                  className="sys-mgmt__select"
                  value={projectPermForm.roleId || ''}
                  onChange={e => setProjectPermForm(f => ({ ...f, roleId: e.target.value ? Number(e.target.value) : null }))}
                >
                  <option value="">请选择角色</option>
                  {roleList.map(r => (
                    <option key={r.id} value={r.id}>
                      {r.roleName} ({r.roleCode})
                    </option>
                  ))}
                </select>
              </div>
              <div className="sys-mgmt__form-group">
                <label>
                  项目权限项 <span className="sys-mgmt__required">*</span>
                </label>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {projectPermForm.items.map((item, idx) => (
                    <div key={idx} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <select
                        className="sys-mgmt__select"
                        value={item.projectId ?? ''}
                        onChange={e => {
                          const newItems = [...projectPermForm.items];
                          newItems[idx] = { ...newItems[idx], projectId: e.target.value ? Number(e.target.value) : null };
                          setProjectPermForm(f => ({ ...f, items: newItems }));
                        }}
                        style={{ width: 200 }}
                      >
                        <option value="">请选择项目</option>
                        {projectList.map(p => (
                          <option key={p.id} value={p.id}>
                            {p.projectName} ({p.projectCode})
                          </option>
                        ))}
                      </select>
                      <select
                        className="sys-mgmt__select"
                        value={item.permissionType}
                        onChange={e => {
                          const newItems = [...projectPermForm.items];
                          newItems[idx] = { ...newItems[idx], permissionType: Number(e.target.value) };
                          setProjectPermForm(f => ({ ...f, items: newItems }));
                        }}
                        style={{ width: 120 }}
                      >
                        {Object.entries(PROJECT_PERM_TYPE_MAP).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                      {projectPermForm.items.length > 1 && (
                        <button
                          className="sys-mgmt__btn-link sys-mgmt__btn-link--danger"
                          onClick={() => {
                            setProjectPermForm(f => ({ ...f, items: f.items.filter((_, i) => i !== idx) }));
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                  <button
                    className="sys-mgmt__btn"
                    onClick={() => setProjectPermForm(f => ({ ...f, items: [...f.items, { projectId: null, permissionType: 1 }] }))}
                  >
                    <Plus size={14} /> 添加权限项
                  </button>
                </div>
              </div>
            </div>
            <div className="sys-mgmt__modal-footer">
              <button className="sys-mgmt__btn" onClick={() => setProjectPermDialogOpen(false)}>
                取消
              </button>
              <button className="sys-mgmt__btn sys-mgmt__btn--primary" disabled={submitLoading} onClick={handleSubmitProjectPerm}>
                {submitLoading ? '提交中...' : '确定'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmModal}
    </div>
  );
};

export default ProjectPermissionTab;
