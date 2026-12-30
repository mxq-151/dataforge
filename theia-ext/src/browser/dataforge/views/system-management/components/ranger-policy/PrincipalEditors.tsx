import React from 'react';
import { Trash2 } from 'lucide-react';
import type { RangerAccessType, RangerRoleMapping } from '../../../../api/ranger';
import MultiSelect, { type MultiSelectOption } from '../MultiSelect';
import { splitValues, type PolicyItemForm, type RoleItemForm } from './types';

interface PolicyItemEditorProps {
  item: PolicyItemForm;
  index: number;
  totalItems: number;
  accessTypes: RangerAccessType[];
  userOptions: MultiSelectOption<string>[];
  userLoadError: string | null;
  roleMappings: RangerRoleMapping[];
  rangerRoleOptions: MultiSelectOption<string>[];
  onPatch: (patch: Partial<PolicyItemForm>) => void;
  onRemove: () => void;
}

/** 显式用户 / 角色标识授权项。 */
export const PolicyItemEditor: React.FC<PolicyItemEditorProps> = ({
  item,
  index,
  totalItems,
  accessTypes,
  userOptions,
  userLoadError,
  roleMappings,
  rangerRoleOptions,
  onPatch,
  onRemove
}) => {
  const selectedUsers = splitValues(item.users);
  // 历史策略里可能有已删除用户，仍要展示出来，避免保存时被静默丢弃。
  const userSelectOptions: MultiSelectOption<string>[] = [
    ...userOptions,
    ...selectedUsers
      .filter(name => !userOptions.some(option => option.value === name))
      .map(name => ({ value: name, label: name, tag: '不在用户列表' }))
  ];
  const selectedGroups = splitValues(item.groups);
  // 已解绑/未登记的历史角色标识也要展示，避免保存时被静默丢弃。
  const groupOptions: MultiSelectOption<string>[] = [
    ...rangerRoleOptions,
    ...selectedGroups
      .filter(value => !rangerRoleOptions.some(option => option.value === value))
      .map(value => ({ value, label: value, tag: '未登记角色标识' }))
  ];

  return (
    <div key={index} className="sys-mgmt__ranger-item">
      <div className="sys-mgmt__form-row">
        <div className="sys-mgmt__form-group">
          <label>用户（多选，可空选；* 表示全部用户）</label>
          {userLoadError && (
            <div className="sys-mgmt__ranger-form-hint">
              用户列表不可用：{userLoadError}（无法选择具体用户，可改用通配 *）
            </div>
          )}
          <MultiSelect
            options={userSelectOptions}
            selectedValues={selectedUsers}
            onChange={values => onPatch({ users: values.join(', ') })}
            placeholder={userLoadError ? '用户列表不可用' : '选择用户（可搜索）'}
            enableSelectAll
            disabled={!!userLoadError}
          />
        </div>
        <div className="sys-mgmt__form-group">
          <label>角色标识（Ranger 主体；来自「代理用户-角色」绑定）</label>
          {roleMappings.length === 0 && (
            <div className="sys-mgmt__ranger-form-hint">
              暂无「代理用户-角色」绑定：只能选择通配 * 或保留历史值。请先在「用户管理 → 代理用户与角色」完成绑定。
            </div>
          )}
          <MultiSelect
            options={groupOptions}
            selectedValues={selectedGroups}
            onChange={values => onPatch({ groups: values.join(', ') })}
            placeholder="空选 = 不按角色授权"
            enableSelectAll
          />
          <div className="sys-mgmt__ranger-form-hint">
            空选表示该授权项只按上方用户生效；* 表示匹配所有 Ranger 角色。日常授权建议使用下方「允许角色授权项（代理用户 +
            角色）」，这里主要用于兼容 Ranger 既有的角色主体字段。
          </div>
        </div>
      </div>
      <div className="sys-mgmt__form-group">
        <label>
          操作 <span className="sys-mgmt__required">*</span>
        </label>
        <div className="sys-mgmt__checkbox-group">
          {accessTypes.map(access => (
            <label key={access.name} className="sys-mgmt__checkbox-item">
              <input
                type="checkbox"
                checked={item.accesses.includes(access.name)}
                onChange={e => {
                  const next = e.target.checked
                    ? [...item.accesses, access.name]
                    : item.accesses.filter(a => a !== access.name);
                  onPatch({ accesses: next });
                }}
              />
              {access.label || access.name}
            </label>
          ))}
        </div>
      </div>
      <div className="sys-mgmt__ranger-item-footer">
        <label className="sys-mgmt__checkbox-item">
          <input
            type="checkbox"
            checked={item.delegateAdmin}
            onChange={e => onPatch({ delegateAdmin: e.target.checked })}
          />
          委派管理权限（delegateAdmin）
        </label>
        {totalItems > 1 && (
          <button className="sys-mgmt__btn-link sys-mgmt__btn-link--danger" onClick={onRemove}>
            <Trash2 size={12} /> 移除
          </button>
        )}
      </div>
    </div>
  );
};

interface RoleItemEditorProps {
  item: RoleItemForm;
  index: number;
  totalItems: number;
  accessTypes: RangerAccessType[];
  roleMappings: RangerRoleMapping[];
  onPatch: (patch: Partial<RoleItemForm>) => void;
  onRemove: () => void;
}

/** 代理用户 + 角色授权项（按 roleMappingIds 提交）。 */
export const RoleItemEditor: React.FC<RoleItemEditorProps> = ({
  item,
  index,
  totalItems,
  accessTypes,
  roleMappings,
  onPatch,
  onRemove
}) => (
  <div key={index} className="sys-mgmt__ranger-item">
    <div className="sys-mgmt__form-group">
      <label>
        角色（多选，可搜索；显示 代理用户 / 角色 / 角色标识） <span className="sys-mgmt__required">*</span>
      </label>
      {roleMappings.length === 0 ? (
        <div className="sys-mgmt__ranger-form-hint">
          暂无代理用户角色绑定。请先在「用户管理 → 代理用户与角色」完成绑定后，再按角色授权。
        </div>
      ) : (
        <>
          <MultiSelect<number>
            options={[
              ...roleMappings.map(mapping => ({
                value: mapping.id,
                label: `${mapping.proxyName} / ${mapping.roleName}`,
                tag: mapping.rangerRole
              })),
              ...item.roleMappingIds
                .filter(id => !roleMappings.some(mapping => mapping.id === id))
                .map(id => ({ value: id, label: `未知绑定 #${id}`, tag: '不在绑定列表' }))
            ]}
            selectedValues={item.roleMappingIds}
            onChange={ids => onPatch({ roleMappingIds: ids })}
            placeholder="选择角色（提交时由后端解析为代理用户角色）"
            enableSelectAll
          />
          <div className="sys-mgmt__ranger-form-hint">
            选中的角色仍按 roleMappingIds 提交，鉴权链路按「用户 → 代理用户 → 角色」解析。
          </div>
        </>
      )}
    </div>
    <div className="sys-mgmt__form-group">
      <label>
        操作 <span className="sys-mgmt__required">*</span>
      </label>
      <div className="sys-mgmt__checkbox-group">
        {accessTypes.map(access => (
          <label key={access.name} className="sys-mgmt__checkbox-item">
            <input
              type="checkbox"
              checked={item.accesses.includes(access.name)}
              onChange={e => {
                const next = e.target.checked
                  ? [...item.accesses, access.name]
                  : item.accesses.filter(a => a !== access.name);
                onPatch({ accesses: next });
              }}
            />
            {access.label || access.name}
          </label>
        ))}
      </div>
    </div>
    <div className="sys-mgmt__ranger-item-footer">
      <label className="sys-mgmt__checkbox-item">
        <input
          type="checkbox"
          checked={item.delegateAdmin}
          onChange={e => onPatch({ delegateAdmin: e.target.checked })}
        />
        委派管理权限（delegateAdmin）
      </label>
      {totalItems > 1 && (
        <button className="sys-mgmt__btn-link sys-mgmt__btn-link--danger" onClick={onRemove}>
          <Trash2 size={12} /> 移除
        </button>
      )}
    </div>
  </div>
);
