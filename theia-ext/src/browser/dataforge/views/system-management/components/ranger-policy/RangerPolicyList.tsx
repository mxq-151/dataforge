import React from 'react';
import { Edit3, Plus, RotateCcw, Search, Trash2 } from 'lucide-react';
import type { RangerPolicyView, RangerServiceView } from '../../../../api/ranger';
import { renderPagination } from '../PermissionShared';
import { PolicyResources, renderPrincipals, renderRoleRefs } from './RangerPolicyDisplay';
import { PAGE_SIZE } from './types';

interface Props {
  services: RangerServiceView[];
  serviceName: string;
  onServiceChange: (name: string) => void;
  keyword: string;
  onKeywordChange: (keyword: string) => void;
  onSearch: () => void;
  onReset: () => void;
  policies: RangerPolicyView[];
  total: number;
  page: number;
  onPageChange: (page: number) => void;
  loading: boolean;
  unavailable: boolean;
  unavailableTitle: string;
  policyCountByService: Record<string, number>;
  onCreate: () => void;
  onEdit: (row: RangerPolicyView) => void;
  onDelete: (row: RangerPolicyView) => void;
}

/** 策略列表：服务/关键字筛选、策略表格与分页。 */
const RangerPolicyList: React.FC<Props> = ({
  services,
  serviceName,
  onServiceChange,
  keyword,
  onKeywordChange,
  onSearch,
  onReset,
  policies,
  total,
  page,
  onPageChange,
  loading,
  unavailable,
  unavailableTitle,
  policyCountByService,
  onCreate,
  onEdit,
  onDelete
}) => (
  <>
    <div className="sys-mgmt__toolbar">
      <div className="sys-mgmt__search-bar">
        <select
          className="sys-mgmt__select sys-mgmt__select--small"
          value={serviceName}
          onChange={e => onServiceChange(e.target.value)}
        >
          {services.length === 0 && <option value={serviceName}>暂无可用服务</option>}
          {services.map(s => (
            <option key={s.name} value={s.name}>
              {s.displayName || s.name}（{s.name}，{policyCountByService[s.name] ?? 0} 条）
            </option>
          ))}
        </select>
        <input
          className="sys-mgmt__input"
          placeholder="搜索策略名称或描述"
          value={keyword}
          onChange={e => onKeywordChange(e.target.value)}
        />
        <button className="sys-mgmt__btn sys-mgmt__btn--primary" onClick={onSearch}>
          <Search size={14} /> 查询
        </button>
        <button className="sys-mgmt__btn" onClick={onReset}>
          <RotateCcw size={14} /> 重置
        </button>
      </div>
      <button className="sys-mgmt__btn sys-mgmt__btn--primary" disabled={unavailable} onClick={onCreate}>
        <Plus size={14} /> 新建策略
      </button>
    </div>

    <div className="sys-mgmt__table-wrap">
      <table className="sys-mgmt__table">
        <thead>
          <tr>
            <th>策略名称</th>
            <th>服务</th>
            <th>资源</th>
            <th>授权对象</th>
            <th>代理用户 / 角色</th>
            <th>效力</th>
            <th>状态</th>
            <th className="sys-mgmt__th-actions">操作</th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr>
              <td colSpan={8} className="sys-mgmt__table-empty">
                加载中...
              </td>
            </tr>
          ) : policies.length === 0 ? (
            <tr>
              <td colSpan={8} className="sys-mgmt__table-empty">
                {unavailable ? `无法加载策略：${unavailableTitle}` : '暂无数据'}
              </td>
            </tr>
          ) : (
            policies.map(row => (
              <tr key={row.id}>
                <td>
                  <div>{row.name}</div>
                  {row.description && <div style={{ color: '#888', fontSize: 11 }}>{row.description}</div>}
                </td>
                <td>
                  <span className="sys-mgmt__tag">{row.serviceName}</span>
                </td>
                <td>
                  <PolicyResources serviceType={row.serviceType} resources={row.resources} />
                </td>
                <td>{renderPrincipals(row.allowItems || [])}</td>
                <td>{renderRoleRefs(row.roles)}</td>
                <td>
                  {row.allowItems?.length > 0 && (
                    <span className="sys-mgmt__tag sys-mgmt__tag--success" style={{ margin: '1px' }}>
                      允许
                    </span>
                  )}
                  {row.denyItems?.length > 0 && (
                    <span className="sys-mgmt__tag sys-mgmt__tag--danger" style={{ margin: '1px' }}>
                      拒绝
                    </span>
                  )}
                </td>
                <td>
                  <span className={`sys-mgmt__tag sys-mgmt__tag--${row.isEnabled ? 'success' : 'info'}`}>
                    {row.isEnabled ? '启用' : '停用'}
                  </span>
                </td>
                <td className="sys-mgmt__td-actions">
                  <button className="sys-mgmt__btn-link" disabled={unavailable} onClick={() => onEdit(row)}>
                    <Edit3 size={12} /> 编辑
                  </button>
                  <button
                    className="sys-mgmt__btn-link sys-mgmt__btn-link--danger"
                    disabled={unavailable}
                    onClick={() => onDelete(row)}
                  >
                    <Trash2 size={12} /> 删除
                  </button>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
    {renderPagination(page, total, PAGE_SIZE, onPageChange)}
  </>
);

export default RangerPolicyList;
