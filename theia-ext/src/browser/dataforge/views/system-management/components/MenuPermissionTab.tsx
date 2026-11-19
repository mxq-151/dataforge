import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Search, RotateCcw, Trash2 } from 'lucide-react';
import type { MenuPermission, MenuRoleBindDTO, MenuRoleBindVO } from '../../../api/systemPermission';
import { systemPermissionService } from '../../../services/system-permission-service';
import { systemRoleService } from '../../../services/system-role-service';
import type { RoleInfo } from '../../../api/systemRole';
import { useToast } from '../../../components/Toast';
import { renderPagination, useConfirmDialog } from './PermissionShared';

const PAGE_SIZE = 20;

/**
 * 菜单权限：本地角色 ↔ 菜单的绑定关系。
 *
 * Ranger 只接管大数据组件的资源权限，菜单权限仍由平台自身维护
 * （契约第 4 节：/api/system/permission/role/{id}/assign 仍承载菜单权限）。
 */
const MenuPermissionTab: React.FC = () => {
  const toast = useToast();
  const { confirm, confirmModal } = useConfirmDialog();

  const [menuData, setMenuData] = useState<MenuRoleBindVO[]>([]);
  const [menuLoading, setMenuLoading] = useState(false);
  const [menuFilter, setMenuFilter] = useState({ keyword: '' });
  const [menuPage, setMenuPage] = useState(1);
  const [menuDialogOpen, setMenuDialogOpen] = useState(false);
  const [menuForm, setMenuForm] = useState<{ roleId: number | null; items: { menuId: number | null }[] }>({
    roleId: null,
    items: [{ menuId: null }]
  });

  const [roleList, setRoleList] = useState<RoleInfo[]>([]);
  const [menuTreeList, setMenuTreeList] = useState<MenuPermission[]>([]);
  const [submitLoading, setSubmitLoading] = useState(false);

  const loadMenuData = useCallback(async () => {
    setMenuLoading(true);
    try {
      const res = await systemPermissionService.getBinds();
      setMenuData(res.data || []);
      setMenuPage(1);
    } catch (e) {
      console.error(e);
      toast.error('菜单权限加载失败');
    } finally {
      setMenuLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    loadMenuData();
  }, [loadMenuData]);

  useEffect(() => {
    systemRoleService
      .listAll()
      .then(res => setRoleList(res.data || []))
      .catch(e => console.error('Failed to load roles:', e));
    systemPermissionService
      .getMenuTree()
      .then(res => setMenuTreeList(res.data || []))
      .catch(e => console.error('Failed to load menu tree:', e));
  }, []);

  const filteredMenuData = useMemo(() => {
    const kw = menuFilter.keyword.toLowerCase();
    if (!kw) return menuData;
    return menuData.filter(
      item =>
        item.menuName?.toLowerCase().includes(kw) ||
        item.menuCode?.toLowerCase().includes(kw) ||
        item.roleName?.toLowerCase().includes(kw)
    );
  }, [menuData, menuFilter]);

  const pagedMenuData = useMemo(() => {
    const start = (menuPage - 1) * PAGE_SIZE;
    return filteredMenuData.slice(start, start + PAGE_SIZE);
  }, [filteredMenuData, menuPage]);

  const handleAddMenuPerm = () => {
    setMenuForm({ roleId: null, items: [{ menuId: null }] });
    setMenuDialogOpen(true);
  };

  const handleDeleteMenuPerm = (row: MenuRoleBindVO) => {
    confirm({
      title: '确认删除',
      message: `确定要删除角色"${row.roleName}"对菜单"${row.menuName}"的权限吗？`,
      onConfirm: async () => {
        try {
          await systemPermissionService.removeMenuPermission(row.id);
          loadMenuData();
          toast.info('菜单权限已删除');
        } catch (e) {
          toast.error(`删除失败: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    });
  };

  const handleSubmitMenuPerm = async () => {
    if (!menuForm.roleId) {
      toast.warning('请选择角色');
      return;
    }
    const validItems = menuForm.items.filter(item => item.menuId !== null);
    if (validItems.length === 0) {
      toast.warning('请至少添加一条菜单权限');
      return;
    }
    setSubmitLoading(true);
    try {
      const bindData: MenuRoleBindDTO[] = validItems.map(item => ({
        menuId: item.menuId!,
        roleId: menuForm.roleId!
      }));
      await systemPermissionService.bindMenuRoles(bindData);
      setMenuDialogOpen(false);
      loadMenuData();
      toast.info('菜单权限已保存');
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
          <input
            className="sys-mgmt__input"
            placeholder="搜索菜单名称或角色名称"
            value={menuFilter.keyword}
            onChange={e => setMenuFilter(f => ({ ...f, keyword: e.target.value }))}
          />
          <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={loadMenuData}>
            <Search size={14} /> 查询
          </button>
          <button
            className="sys-mgmt__btn"
            onClick={() => {
              setMenuFilter({ keyword: '' });
              loadMenuData();
            }}
          >
            <RotateCcw size={14} /> 重置
          </button>
        </div>
        <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={handleAddMenuPerm}>
          <Plus size={14} /> 批量分配
        </button>
      </div>
      <div className="sys-mgmt__table-wrap">
        <table className="sys-mgmt__table">
          <thead>
            <tr>
              <th>角色名称</th>
              <th>菜单名称</th>
              <th>菜单编码</th>
              <th>是否可见</th>
              <th>是否可用</th>
              <th className="sys-mgmt__th-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {menuLoading ? (
              <tr>
                <td colSpan={6} className="sys-mgmt__table-empty">
                  加载中...
                </td>
              </tr>
            ) : pagedMenuData.length === 0 ? (
              <tr>
                <td colSpan={6} className="sys-mgmt__table-empty">
                  暂无数据
                </td>
              </tr>
            ) : (
              pagedMenuData.map(row => (
                <tr key={row.id}>
                  <td>
                    <span className="sys-mgmt__tag sys-mgmt__tag--warning">{row.roleName}</span>
                  </td>
                  <td>{row.menuName}</td>
                  <td>{row.menuCode || '-'}</td>
                  <td>
                    <span className={`sys-mgmt__tag sys-mgmt__tag--${row.visible === 1 ? 'success' : 'info'}`}>
                      {row.visible === 1 ? '是' : '否'}
                    </span>
                  </td>
                  <td>
                    <span className={`sys-mgmt__tag sys-mgmt__tag--${row.status === 1 ? 'success' : 'danger'}`}>
                      {row.status === 1 ? '启用' : '禁用'}
                    </span>
                  </td>
                  <td className="sys-mgmt__td-actions">
                    <button className="sys-mgmt__btn-link sys-mgmt__btn-link--danger" onClick={() => handleDeleteMenuPerm(row)}>
                      <Trash2 size={12} /> 删除
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {renderPagination(menuPage, filteredMenuData.length, PAGE_SIZE, setMenuPage)}

      {menuDialogOpen && (
        <div className="sys-mgmt__modal-overlay">
          <div className="sys-mgmt__modal sys-mgmt__modal--wide">
            <div className="sys-mgmt__modal-header">
              <h3>批量分配菜单权限</h3>
              <button className="sys-mgmt__modal-close" onClick={() => setMenuDialogOpen(false)}>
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
                  value={menuForm.roleId || ''}
                  onChange={e => setMenuForm(f => ({ ...f, roleId: e.target.value ? Number(e.target.value) : null }))}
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
                  菜单权限项 <span className="sys-mgmt__required">*</span>
                </label>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {menuForm.items.map((item, idx) => (
                    <div key={idx} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <select
                        className="sys-mgmt__select"
                        value={item.menuId ?? ''}
                        onChange={e => {
                          const newItems = [...menuForm.items];
                          newItems[idx] = { ...newItems[idx], menuId: e.target.value ? Number(e.target.value) : null };
                          setMenuForm(f => ({ ...f, items: newItems }));
                        }}
                        style={{ width: 250 }}
                      >
                        <option value="">请选择菜单</option>
                        {menuTreeList.map(menu => (
                          <option key={menu.id} value={menu.id}>
                            {menu.menuName} ({menu.menuCode})
                          </option>
                        ))}
                      </select>
                      {menuForm.items.length > 1 && (
                        <button
                          className="sys-mgmt__btn-link sys-mgmt__btn-link--danger"
                          onClick={() => {
                            setMenuForm(f => ({ ...f, items: f.items.filter((_, i) => i !== idx) }));
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                  <button className="sys-mgmt__btn" onClick={() => setMenuForm(f => ({ ...f, items: [...f.items, { menuId: null }] }))}>
                    <Plus size={14} /> 添加菜单
                  </button>
                </div>
              </div>
            </div>
            <div className="sys-mgmt__modal-footer">
              <button className="sys-mgmt__btn" onClick={() => setMenuDialogOpen(false)}>
                取消
              </button>
              <button className="sys-mgmt__btn sys-mgmt__btn--primary" disabled={submitLoading} onClick={handleSubmitMenuPerm}>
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

export default MenuPermissionTab;
