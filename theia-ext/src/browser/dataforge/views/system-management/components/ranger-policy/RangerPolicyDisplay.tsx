import React, { useEffect, useState } from 'react';
import type { RangerPolicyItem, RangerRoleRef } from '../../../../api/ranger';
import { datasourceService } from '../../../../services/datasource-service';
import { tableFieldKey, type ColumnMeta, type TableFieldMode } from './types';

export function renderResources(resources: Record<string, string[]>): React.ReactNode {
  const entries = Object.entries(resources || {});
  if (entries.length === 0) return <span style={{ color: '#666' }}>-</span>;
  return entries.map(([key, values]) => (
    <span key={key} className="sys-mgmt__tag sys-mgmt__tag--info" style={{ margin: '1px' }}>
      {key}: {values?.join(', ')}
    </span>
  ));
}

/**
 * 列表页的字段元数据缓存：按「库::表」共享，避免同一张表被多行重复请求。
 * 失败结果同样缓存，界面如实展示「元数据不可用」而不是空列表。
 */
const columnMetaCache = new Map<string, ColumnMeta>();
const columnMetaSubscribers = new Set<() => void>();

function useSharedColumnMeta(databaseName: string, tableName: string): ColumnMeta | null {
  const key = tableFieldKey(databaseName, tableName);
  const [, setTick] = useState(0);
  useEffect(() => {
    const notify = () => setTick(tick => tick + 1);
    columnMetaSubscribers.add(notify);
    return () => {
      columnMetaSubscribers.delete(notify);
    };
  }, []);
  useEffect(() => {
    if (!tableName || columnMetaCache.has(key)) return;
    columnMetaCache.set(key, { status: 'loading', columns: [] });
    datasourceService
      .listColumnsByName(databaseName, tableName)
      .then(res => {
        if (res.code === 200) {
          columnMetaCache.set(key, {
            status: 'ready',
            columns: (res.data || []).map(column => column.columnName).filter(Boolean)
          });
        } else {
          columnMetaCache.set(key, {
            status: 'error',
            columns: [],
            error: res.message || '字段元数据接口返回失败'
          });
        }
      })
      .catch(e => {
        columnMetaCache.set(key, {
          status: 'error',
          columns: [],
          error: e instanceof Error ? e.message : '字段元数据读取失败'
        });
      })
      .finally(() => columnMetaSubscribers.forEach(notify => notify()));
  }, [key, databaseName, tableName]);
  return columnMetaCache.get(key) || null;
}

/** 单个表分组：表名 + 该表下的字段（或「全部字段」「表级授权」）。 */
const TableFieldGroup: React.FC<{
  databaseName: string;
  tableName: string;
  mode: TableFieldMode;
  columns: string[];
}> = ({ databaseName, tableName, mode, columns }) => {
  const meta = useSharedColumnMeta(databaseName, tableName);
  const known = new Set(meta?.status === 'ready' ? meta.columns : []);
  const missing = mode === 'specific' ? columns.filter(column => !known.has(column)) : [];
  return (
    <div className="sys-mgmt__ranger-res-group">
      <div className="sys-mgmt__ranger-res-group-head">
        <span className="sys-mgmt__ranger-res-table">表 {tableName}</span>
        {mode === 'all' && <span className="sys-mgmt__ranger-res-note">全部字段</span>}
        {mode === 'none' && <span className="sys-mgmt__ranger-res-note">表级授权（未指定字段）</span>}
      </div>
      {mode === 'specific' && (
        <>
          <div className="sys-mgmt__ranger-res-columns">
            {columns.map(column => (
              <span key={column} className="sys-mgmt__tag sys-mgmt__tag--info">
                {column}
              </span>
            ))}
          </div>
          {meta?.status === 'error' && (
            <div className="sys-mgmt__ranger-form-hint">
              字段元数据不可用：{meta.error}（以下字段按策略原样展示）
            </div>
          )}
          {meta?.status === 'ready' && missing.length > 0 && (
            <div className="sys-mgmt__ranger-form-hint">元数据未收录：{missing.join('、')}</div>
          )}
        </>
      )}
    </div>
  );
};

/**
 * 策略资源回显：表与字段按「表 x：字段 a、字段 b」分组，
 * 通配字段标注「全部字段」，表级主体单独成组。
 */
export const PolicyResources: React.FC<{ serviceType: string; resources: Record<string, string[]> }> = ({
  serviceType,
  resources
}) => {
  const tables = resources?.table || [];
  const columns = resources?.column || [];
  if (serviceType !== 'hive' || tables.length === 0) return <>{renderResources(resources)}</>;
  const database = resources?.database?.[0] || '';
  const mode: TableFieldMode = columns.length === 0 ? 'none' : columns.includes('*') ? 'all' : 'specific';
  const extras = Object.entries(resources || {}).filter(
    ([key]) => key !== 'database' && key !== 'table' && key !== 'column'
  );
  return (
    <div className="sys-mgmt__ranger-res-groups">
      {database && (
        <span className="sys-mgmt__tag sys-mgmt__tag--info" style={{ margin: '1px' }}>
          库 {database}
        </span>
      )}
      {tables.map(table => (
        <TableFieldGroup
          key={table}
          databaseName={database}
          tableName={table}
          mode={mode}
          columns={mode === 'specific' ? columns : []}
        />
      ))}
      {extras.map(([key, values]) => (
        <span key={key} className="sys-mgmt__tag sys-mgmt__tag--info" style={{ margin: '1px' }}>
          {key}: {values?.join(', ')}
        </span>
      ))}
      {tables.length > 1 && mode !== 'none' && (
        <div className="sys-mgmt__ranger-form-hint">字段维度对该策略下所有表生效</div>
      )}
    </div>
  );
};

export function renderPrincipals(items: RangerPolicyItem[]): React.ReactNode {
  if (!items?.length) return <span style={{ color: '#666' }}>-</span>;
  return items.map((item, idx) => (
    <div key={idx} style={{ marginBottom: 2 }}>
      <span className="sys-mgmt__tag sys-mgmt__tag--warning" style={{ margin: '1px' }}>
        用户 {item.users?.length ? item.users.join(', ') : '—'}
      </span>
      {item.groups?.length > 0 && (
        <span className="sys-mgmt__tag sys-mgmt__tag--success" style={{ margin: '1px' }}>
          角色 {item.groups.join(', ')}
        </span>
      )}
      <span className="sys-mgmt__tag" style={{ margin: '1px', color: '#75beff' }}>
        {item.accesses?.join(', ')}
      </span>
    </div>
  ));
}

/** 策略主体 → 代理用户/角色回显（未绑定代理用户的原始主体不会出现在这里）。 */
export function renderRoleRefs(refs: RangerRoleRef[] | undefined): React.ReactNode {
  if (!refs?.length) return <span style={{ color: '#666' }}>-</span>;
  return refs.map(ref => (
    <span
      key={`${ref.mappingId}-${ref.rangerRole}`}
      className="sys-mgmt__tag sys-mgmt__tag--success"
      style={{ margin: '1px' }}
      title={ref.rangerRole}
    >
      {ref.proxyName} / {ref.roleName}
    </span>
  ));
}
