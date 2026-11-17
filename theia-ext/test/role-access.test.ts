/**
 * 平台级角色判定（utils/roleAccess）单测。
 *
 * 覆盖：matchesAnyRoleCode 的空值 / 大小写 / 带不带 ROLE_ 前缀 / 中文角色名，
 * isSuperAdminRole、canDeleteIndicator、hasPlatformAdminRole、hasDataDevEngineerRole、
 * canManageSchedule、canSubmitSchedule、canSubmitProdSchedule 的准入与拒绝。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DATA_DEV_ENGINEER_ROLE_NAMES,
  INDICATOR_DELETE_ROLE_NAMES,
  PLATFORM_ADMIN_ROLE_NAMES,
  SUPER_ADMIN_ROLE_NAMES,
  canDeleteIndicator,
  canManageSchedule,
  canSubmitProdSchedule,
  canSubmitSchedule,
  hasDataDevEngineerRole,
  hasPlatformAdminRole,
  isSuperAdminRole,
  matchesAnyRoleCode
} from '../src/browser/dataforge/utils/roleAccess';

const roles = (...codes: (string | null | undefined)[]) => codes.map(roleCode => ({ roleCode }));

describe('matchesAnyRoleCode', () => {
  test('空 roles / null / undefined 一律 false', () => {
    assert.equal(matchesAnyRoleCode(undefined, ['ADMIN']), false);
    assert.equal(matchesAnyRoleCode(null, ['ADMIN']), false);
    assert.equal(matchesAnyRoleCode([], ['ADMIN']), false);
  });

  test('角色码为空 / 空串时 false', () => {
    assert.equal(matchesAnyRoleCode(roles(undefined), ['ADMIN']), false);
    assert.equal(matchesAnyRoleCode(roles(null), ['ADMIN']), false);
    assert.equal(matchesAnyRoleCode(roles(''), ['ADMIN']), false);
  });

  test('大小写无关匹配', () => {
    assert.equal(matchesAnyRoleCode(roles('admin'), ['ADMIN']), true);
    assert.equal(matchesAnyRoleCode(roles('ROLE_ADMIN'), ['ADMIN']), false, '前缀不同不算相等');
    assert.equal(matchesAnyRoleCode(roles('ops_engineer'), ['OPS_ENGINEER']), true);
  });

  test('中文角色名按原样匹配', () => {
    assert.equal(matchesAnyRoleCode(roles('超级管理员'), ['超级管理员']), true);
    assert.equal(matchesAnyRoleCode(roles('运维工程师'), ['超级管理员']), false);
  });

  test('任一角色命中即 true，未命中为 false', () => {
    assert.equal(matchesAnyRoleCode(roles('DATA_ANALYST', 'ADMIN'), ['ADMIN']), true);
    assert.equal(matchesAnyRoleCode(roles('DATA_ANALYST', 'DATA_DEV_ENGINEER'), ['ADMIN']), false);
  });
});

describe('角色名单', () => {
  test('超级管理员名单不含运维人员', () => {
    assert.deepEqual(SUPER_ADMIN_ROLE_NAMES, ['ROLE_ADMIN', 'ADMIN', 'SUPER_ADMIN', '超级管理员']);
    assert.equal(SUPER_ADMIN_ROLE_NAMES.includes('OPS_ENGINEER'), false);
    assert.equal(SUPER_ADMIN_ROLE_NAMES.includes('运维工程师'), false);
  });

  test('平台管理名单 = 超级管理员 + 运维人员', () => {
    for (const name of SUPER_ADMIN_ROLE_NAMES) {
      assert.equal(PLATFORM_ADMIN_ROLE_NAMES.includes(name), true, name);
    }
    assert.equal(PLATFORM_ADMIN_ROLE_NAMES.includes('ROLE_OPS_ENGINEER'), true);
    assert.equal(PLATFORM_ADMIN_ROLE_NAMES.includes('运维工程师'), true);
    assert.equal(PLATFORM_ADMIN_ROLE_NAMES.includes('数据开发工程师'), false);
  });

  test('指标删除名单为超管 / 运维 / 数据架构师（数据开发工程师不可删）', () => {
    assert.deepEqual(INDICATOR_DELETE_ROLE_NAMES, ['SUPER_ADMIN', 'OPS_ENGINEER', 'DATA_ARCHITECT']);
    assert.equal(DATA_DEV_ENGINEER_ROLE_NAMES.includes('数据开发工程师'), true);
  });
});

describe('isSuperAdminRole', () => {
  test('超管写法（含 ROLE_ 前缀 / 中文）返回 true', () => {
    assert.equal(isSuperAdminRole(roles('ROLE_ADMIN')), true);
    assert.equal(isSuperAdminRole(roles('admin')), true);
    assert.equal(isSuperAdminRole(roles('SUPER_ADMIN')), true);
    assert.equal(isSuperAdminRole(roles('超级管理员')), true);
  });

  test('运维人员 / 数据开发工程师 / 空角色不是超管', () => {
    assert.equal(isSuperAdminRole(roles('ROLE_OPS_ENGINEER')), false);
    assert.equal(isSuperAdminRole(roles('运维工程师')), false);
    assert.equal(isSuperAdminRole(roles('ROLE_DATA_DEV_ENGINEER')), false);
    assert.equal(isSuperAdminRole([]), false);
    assert.equal(isSuperAdminRole(null), false);
  });
});

describe('canDeleteIndicator', () => {
  test('未登录为 false', () => {
    assert.equal(canDeleteIndicator(undefined), false);
    assert.equal(canDeleteIndicator(null), false);
  });

  test('isSuperAdmin 标记直接放行（即使 roles 为空）', () => {
    assert.equal(canDeleteIndicator({ isSuperAdmin: true }), true);
    assert.equal(canDeleteIndicator({ isSuperAdmin: true, roles: [] }), true);
  });

  test('运维 / 数据架构师角色放行，大小写无关', () => {
    assert.equal(canDeleteIndicator({ roles: roles('OPS_ENGINEER') }), true);
    assert.equal(canDeleteIndicator({ roles: roles('ops_engineer') }), true);
    assert.equal(canDeleteIndicator({ roles: roles('DATA_ARCHITECT') }), true);
    assert.equal(canDeleteIndicator({ roles: roles('SUPER_ADMIN') }), true);
  });

  test('数据开发工程师 / 数据分析师 / 空角色被拒', () => {
    assert.equal(canDeleteIndicator({ roles: roles('DATA_DEV_ENGINEER') }), false);
    assert.equal(canDeleteIndicator({ roles: roles('数据开发工程师') }), false);
    assert.equal(canDeleteIndicator({ roles: roles('DATA_ANALYST') }), false);
    assert.equal(canDeleteIndicator({ roles: roles(undefined) }), false);
    assert.equal(canDeleteIndicator({ roles: [] }), false);
    assert.equal(canDeleteIndicator({ isSuperAdmin: false, roles: [] }), false);
  });

  test('带 ROLE_ 前缀的运维 / 架构师角色码不会命中删除名单（与其他判定口径不同）', () => {
    // 现状：INDICATOR_DELETE_ROLE_NAMES 只有不带前缀的写法，故 ROLE_OPS_ENGINEER 被拒；
    // 这类用户需依赖 isSuperAdmin 标记放行。此断言固化现有行为，是否放宽需产品/后端确认。
    assert.equal(canDeleteIndicator({ roles: roles('ROLE_OPS_ENGINEER') }), false);
    assert.equal(canDeleteIndicator({ roles: roles('ROLE_DATA_ARCHITECT') }), false);
    assert.equal(canDeleteIndicator({ roles: roles('ROLE_SUPER_ADMIN') }), false);
  });
});

describe('hasPlatformAdminRole / hasDataDevEngineerRole', () => {
  test('平台管理角色：超管与运维（含 ROLE_ 前缀、中文）', () => {
    assert.equal(hasPlatformAdminRole(roles('ADMIN')), true);
    assert.equal(hasPlatformAdminRole(roles('ROLE_OPS_ENGINEER')), true);
    assert.equal(hasPlatformAdminRole(roles('运维工程师')), true);
    assert.equal(hasPlatformAdminRole(roles('ROLE_DATA_DEV_ENGINEER')), false);
    assert.equal(hasPlatformAdminRole([]), false);
  });

  test('数据开发工程师：三种写法均可', () => {
    assert.equal(hasDataDevEngineerRole(roles('ROLE_DATA_DEV_ENGINEER')), true);
    assert.equal(hasDataDevEngineerRole(roles('data_dev_engineer')), true);
    assert.equal(hasDataDevEngineerRole(roles('数据开发工程师')), true);
    assert.equal(hasDataDevEngineerRole(roles('ADMIN')), false);
    assert.equal(hasDataDevEngineerRole(null), false);
  });
});

describe('调度准入', () => {
  test('canManageSchedule：超管 / 运维放行，数据开发与分析师被拒', () => {
    assert.equal(canManageSchedule({ isSuperAdmin: true }), true);
    assert.equal(canManageSchedule({ roles: roles('ADMIN') }), true);
    assert.equal(canManageSchedule({ roles: roles('ROLE_OPS_ENGINEER') }), true);
    assert.equal(canManageSchedule({ roles: roles('运维工程师') }), true);

    assert.equal(canManageSchedule({ roles: roles('DATA_DEV_ENGINEER') }), false);
    assert.equal(canManageSchedule({ roles: roles('DATA_ANALYST') }), false);
    assert.equal(canManageSchedule({}), false);
    assert.equal(canManageSchedule(null), false);
  });

  test('canSubmitSchedule（灰度 / 测试）：数据开发、运维、超管放行', () => {
    assert.equal(canSubmitSchedule({ roles: roles('DATA_DEV_ENGINEER') }), true);
    assert.equal(canSubmitSchedule({ roles: roles('ROLE_DATA_DEV_ENGINEER') }), true);
    assert.equal(canSubmitSchedule({ roles: roles('数据开发工程师') }), true);
    assert.equal(canSubmitSchedule({ roles: roles('ROLE_OPS_ENGINEER') }), true);
    assert.equal(canSubmitSchedule({ isSuperAdmin: true }), true);

    assert.equal(canSubmitSchedule({ roles: roles('DATA_ANALYST') }), false);
    assert.equal(canSubmitSchedule({ roles: [] }), false);
    assert.equal(canSubmitSchedule(null), false);
  });

  test('canSubmitProdSchedule：仅超管 / 运维放行，数据开发被拒', () => {
    assert.equal(canSubmitProdSchedule({ roles: roles('ROLE_OPS_ENGINEER') }), true);
    assert.equal(canSubmitProdSchedule({ isSuperAdmin: true }), true);
    assert.equal(canSubmitProdSchedule({ roles: roles('ADMIN') }), true);

    assert.equal(canSubmitProdSchedule({ roles: roles('DATA_DEV_ENGINEER') }), false);
    assert.equal(canSubmitProdSchedule({ roles: roles('数据开发工程师') }), false);
    assert.equal(canSubmitProdSchedule(null), false);
  });
});
