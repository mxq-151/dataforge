import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RangerRoleMapping } from '../../../../api/ranger';
import { rangerService } from '../../../../services/ranger-service';
import { systemUserApi } from '../../../../api/systemUser';
import type { MultiSelectOption } from '../MultiSelect';

/** 用户/角色主体选择的候选项来源。 */
export function useRangerPrincipals() {
  /** 租户 + 角色绑定，用于把授权项从「写角色标识」改为「选角色」。 */
  const [roleMappings, setRoleMappings] = useState<RangerRoleMapping[]>([]);
  /** 用户主体只能从平台用户列表里选，不再允许手输。 */
  const [userOptions, setUserOptions] = useState<MultiSelectOption<string>[]>([]);
  const [userLoadError, setUserLoadError] = useState<string | null>(null);

  const loadRoleMappings = useCallback(async () => {
    try {
      const res = await rangerService.listRoleMappings({ current: 1, size: 200 });
      setRoleMappings(res.data?.records || []);
    } catch (e) {
      console.error(e);
      setRoleMappings([]);
    }
  }, []);

  const loadUsers = useCallback(async () => {
    try {
      const res = await systemUserApi.getUserList({ current: 1, size: 500 });
      const records = res.data?.records || [];
      setUserOptions([
        { value: '*', label: '全部用户（*）', tag: '通配' },
        ...records.map(user => ({
          value: user.username,
          label: user.username,
          tag: user.realName || undefined
        }))
      ]);
      setUserLoadError(null);
    } catch (e) {
      setUserOptions([{ value: '*', label: '全部用户（*）', tag: '通配' }]);
      setUserLoadError(e instanceof Error ? e.message : '用户列表读取失败');
    }
  }, []);

  useEffect(() => {
    void loadRoleMappings();
    void loadUsers();
  }, [loadRoleMappings, loadUsers]);

  /**
   * 显式授权项里的「角色标识」选项：来自「租户-角色」绑定，按 Ranger 角色标识去重。
   * 不再要求用户背标识字符串；* 单独列出表示匹配所有角色。
   */
  const rangerRoleOptions = useMemo<MultiSelectOption<string>[]>(() => {
    const byRole = new Map<string, RangerRoleMapping>();
    roleMappings.forEach(mapping => {
      if (mapping.rangerRole && !byRole.has(mapping.rangerRole)) byRole.set(mapping.rangerRole, mapping);
    });
    return [
      { value: '*', label: '全部角色（*）', tag: '通配' },
      ...Array.from(byRole.values()).map(mapping => ({
        value: mapping.rangerRole,
        label: `${mapping.tenantName} / ${mapping.roleName}`,
        tag: mapping.rangerRole
      }))
    ];
  }, [roleMappings]);

  return { roleMappings, userOptions, userLoadError, rangerRoleOptions };
}

export type RangerPrincipalsState = ReturnType<typeof useRangerPrincipals>;
