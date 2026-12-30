import React, { useState } from 'react';
import { FolderLock, List, ShieldAlert, ShieldCheck } from 'lucide-react';
import MenuPermissionTab from './MenuPermissionTab';
import ProjectPermissionTab from './ProjectPermissionTab';
import RangerPolicyTab from './RangerPolicyTab';
import RangerAuthorizationTab from './RangerAuthorizationTab';

type PermSubTab = 'menu' | 'ranger' | 'authorize' | 'project';

/**
 * 权限管理。
 *
 * - 菜单权限：平台自身的角色-菜单绑定，保留。
 * - 数据权限 / 鉴权校验：统一对接 Apache Ranger（/api/ranger/**），
 *   原先本地的文件权限、库表权限配置入口已移除（后端返回 410）。
 * - 项目权限：平台研发项目的协作权限，不属于大数据资源权限，保持本地模型。
 *
 * 代理用户与角色绑定统一在「用户管理 → 代理用户与角色」维护，这里不再重复提供入口。
 */
const PermissionManageTab: React.FC = () => {
  const [activeSubTab, setActiveSubTab] = useState<PermSubTab>('menu');

  const subTabs: { id: PermSubTab; label: string; icon: React.ReactNode }[] = [
    { id: 'menu', label: '菜单权限', icon: <List size={14} /> },
    { id: 'ranger', label: '数据权限（Ranger）', icon: <ShieldAlert size={14} /> },
    { id: 'authorize', label: '鉴权校验', icon: <ShieldCheck size={14} /> },
    { id: 'project', label: '项目权限', icon: <FolderLock size={14} /> }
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

      {activeSubTab === 'menu' && <MenuPermissionTab />}
      {activeSubTab === 'ranger' && <RangerPolicyTab />}
      {activeSubTab === 'authorize' && <RangerAuthorizationTab />}
      {activeSubTab === 'project' && <ProjectPermissionTab />}
    </div>
  );
};

export default PermissionManageTab;
