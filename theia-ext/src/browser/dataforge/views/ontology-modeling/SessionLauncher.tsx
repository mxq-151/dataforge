/**
 * 新建建模会话：只能选平台已创建、元数据已同步的表（与后端 DdlContextService 的输入约束一致）。
 */

import React from 'react';
import { Loader2, X } from 'lucide-react';
import { fetchAllDataSources, fetchTablesByDataSourceId } from '../../api/datasource';
import type { DataSource, TableInfo } from '../../api/datasource';

export interface SessionCreatePayload {
  datasourceId: number;
  databaseName: string;
  tables: string[];
  title: string;
}

export interface SessionLauncherProps {
  busy: boolean;
  onCreate: (payload: SessionCreatePayload) => Promise<void>;
  onClose: () => void;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const SessionLauncher: React.FC<SessionLauncherProps> = ({ busy, onCreate, onClose }) => {
  const [datasources, setDatasources] = React.useState<DataSource[]>([]);
  const [datasourceId, setDatasourceId] = React.useState<number | null>(null);
  const [tables, setTables] = React.useState<TableInfo[]>([]);
  const [databaseName, setDatabaseName] = React.useState('');
  const [selected, setSelected] = React.useState<string[]>([]);
  const [keyword, setKeyword] = React.useState('');
  const [title, setTitle] = React.useState('');
  const [loadingSources, setLoadingSources] = React.useState(false);
  const [loadingTables, setLoadingTables] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let alive = true;
    setLoadingSources(true);
    setError(null);
    fetchAllDataSources()
      .then(res => {
        if (!alive) {
          return;
        }
        const list = res.data || [];
        setDatasources(list);
        if (list.length > 0) {
          setDatasourceId(list[0].id);
        }
      })
      .catch(err => {
        if (alive) {
          setError(`加载数据源失败：${errorText(err)}`);
        }
      })
      .finally(() => {
        if (alive) {
          setLoadingSources(false);
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  React.useEffect(() => {
    if (datasourceId === null) {
      return;
    }
    let alive = true;
    setLoadingTables(true);
    setError(null);
    setTables([]);
    setSelected([]);
    fetchTablesByDataSourceId(datasourceId)
      .then(res => {
        if (!alive) {
          return;
        }
        const list = res.data?.records || [];
        setTables(list);
        const db = list.map(table => table.databaseName).find(Boolean) || '';
        setDatabaseName(db);
        setTitle(current => current || `本体建模 ${db || ''}`.trim());
      })
      .catch(err => {
        if (alive) {
          setError(`加载表元数据失败：${errorText(err)}`);
        }
      })
      .finally(() => {
        if (alive) {
          setLoadingTables(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [datasourceId]);

  const databases = React.useMemo(() => {
    const set = new Set<string>();
    tables.forEach(table => {
      if (table.databaseName) {
        set.add(table.databaseName);
      }
    });
    return [...set].sort();
  }, [tables]);

  const visibleTables = React.useMemo(() => {
    const needle = keyword.trim().toLowerCase();
    return tables
      .filter(table => !databaseName || table.databaseName === databaseName)
      .filter(
        table => !needle || table.tableName.toLowerCase().includes(needle) || (table.tableComment || '').toLowerCase().includes(needle)
      )
      .sort((left, right) => left.tableName.localeCompare(right.tableName));
  }, [tables, databaseName, keyword]);

  const toggle = (tableName: string): void => {
    setSelected(current => (current.indexOf(tableName) === -1 ? [...current, tableName] : current.filter(name => name !== tableName)));
  };

  const allVisibleSelected = visibleTables.length > 0 && visibleTables.every(table => selected.indexOf(table.tableName) !== -1);

  const submit = (): void => {
    if (datasourceId === null || !databaseName || selected.length === 0 || !title.trim()) {
      return;
    }
    void onCreate({
      datasourceId,
      databaseName,
      tables: selected,
      title: title.trim()
    });
  };

  return (
    <div className="om-launcher">
      <div className="om-launcher__head">
        <span>新建本体建模会话</span>
        <button type="button" className="om-icon-btn" onClick={onClose} title="关闭">
          <X size={14} />
        </button>
      </div>
      <div className="om-launcher__body">
        <div className="om-field">
          <label className="om-field__label">会话名称</label>
          <input className="om-input" value={title} onChange={event => setTitle(event.target.value)} />
        </div>
        <div className="om-field">
          <label className="om-field__label">数据源</label>
          <select
            className="om-input"
            value={datasourceId ?? ''}
            onChange={event => setDatasourceId(Number(event.target.value))}
            disabled={loadingSources}
          >
            {datasources.length === 0 && <option value="">{loadingSources ? '加载中…' : '暂无数据源'}</option>}
            {datasources.map(datasource => (
              <option key={datasource.id} value={datasource.id}>
                {datasource.datasourceName}
              </option>
            ))}
          </select>
        </div>
        <div className="om-field">
          <label className="om-field__label">数据库</label>
          <select
            className="om-input"
            value={databaseName}
            onChange={event => setDatabaseName(event.target.value)}
            disabled={loadingTables || databases.length === 0}
          >
            {databases.length === 0 && <option value="">{loadingTables ? '加载中…' : '暂无库'}</option>}
            {databases.map(database => (
              <option key={database} value={database}>
                {database}
              </option>
            ))}
          </select>
        </div>
        <div className="om-field">
          <div className="om-field__label-row">
            <label className="om-field__label">选择表（已选 {selected.length}）</label>
            <div className="om-launcher__table-actions">
              <input
                className="om-input om-input--mini"
                placeholder="搜索表名/注释"
                value={keyword}
                onChange={event => setKeyword(event.target.value)}
              />
              <button
                type="button"
                className="om-btn om-btn--small"
                disabled={visibleTables.length === 0}
                onClick={() =>
                  setSelected(current => {
                    const names = visibleTables.map(table => table.tableName);
                    if (allVisibleSelected) {
                      return current.filter(name => names.indexOf(name) === -1);
                    }
                    const merged = new Set([...current, ...names]);
                    return [...merged];
                  })
                }
              >
                {allVisibleSelected ? '取消全选' : '全选当前库'}
              </button>
            </div>
          </div>
          <div className="om-launcher__tables">
            {loadingTables && (
              <div className="om-launcher__hint">
                <Loader2 size={13} className="om-spin" /> 正在加载表元数据…
              </div>
            )}
            {!loadingTables && visibleTables.length === 0 && <div className="om-empty-hint">该库没有已同步的表</div>}
            {visibleTables.map(table => (
              <label
                className={`om-table-option ${selected.indexOf(table.tableName) !== -1 ? 'om-table-option--active' : ''}`}
                key={table.tableName}
              >
                <input type="checkbox" checked={selected.indexOf(table.tableName) !== -1} onChange={() => toggle(table.tableName)} />
                <span className="om-table-option__name">{table.tableName}</span>
                {table.tableComment && <span className="om-table-option__comment">{table.tableComment}</span>}
              </label>
            ))}
          </div>
        </div>
        {error && <div className="om-error">{error}</div>}
      </div>
      <div className="om-launcher__footer">
        <button type="button" className="om-btn" onClick={onClose} disabled={busy}>
          取消
        </button>
        <button
          type="button"
          className="om-btn om-btn--primary"
          onClick={submit}
          disabled={busy || datasourceId === null || !databaseName || selected.length === 0 || !title.trim()}
        >
          {busy ? <Loader2 size={13} className="om-spin" /> : null}
          创建会话
        </button>
      </div>
    </div>
  );
};

export default SessionLauncher;
