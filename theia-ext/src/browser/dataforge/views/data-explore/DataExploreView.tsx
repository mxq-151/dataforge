import React, { useState, useEffect, useMemo } from 'react';
import DataExploreEditor from './DataExploreEditor';
import DBTableBrowser from './DBTableBrowser';
import TableDetail from './TableDetail';
import NotebookPanel from './NotebookPanel';
import type { NotebookTab, NotebookSaveResult } from './notebook-model';
import { useDataSourceCache } from '../../contexts/DataSourceContext';
import { useSqlHistoryStore } from './sql-history';

interface DataExploreViewProps {
  /** 数据源选择框当前选中项 */
  selectedDataSourceId: number | null;
  onDataSourceChange: (id: number | null) => void;
  /** Notebook 列表：每个 Notebook 对应右侧 SQL 编辑器一个标签页 */
  notebooks: NotebookTab[];
  /** 当前激活 Notebook ID */
  activeNotebookId: string | null;
  /** 点击 Notebook 切换对应标签页 */
  onSelectNotebook: (id: string) => void;
  /** 关闭 Notebook 标签页 */
  onCloseNotebook: (id: string) => void;
  /** 新建空白 Notebook 草稿 */
  onCreateNotebook: () => void | Promise<void>;
  /** 保存已保存 Notebook（覆盖原文件） */
  onSaveNotebook: (tabId: string, sql: string) => Promise<NotebookSaveResult>;
  /** 命名保存 Notebook（草稿绑定保存 / 已保存 Notebook 另存为） */
  onSaveNotebookAs: (tabId: string, name: string, sql: string) => Promise<NotebookSaveResult>;
}

/**
 * 数据探索模块视图：左侧 Notebook 列表（每个 Notebook 对应右侧一个标签页），中间 SQL 编辑器，右侧库表浏览器。
 */
const DataExploreView: React.FC<DataExploreViewProps> = ({
  selectedDataSourceId,
  onDataSourceChange,
  notebooks,
  activeNotebookId,
  onSelectNotebook,
  onCloseNotebook,
  onCreateNotebook,
  onSaveNotebook,
  onSaveNotebookAs
}) => {
  const { refresh } = useDataSourceCache();
  const [selectedDetailDatasourceId, setSelectedDetailDatasourceId] = useState<number | null>(null);
  const [selectedStorageEngine, setSelectedStorageEngine] = useState<string>('');
  const [selectedDatabaseName, setSelectedDatabaseName] = useState<string>('');
  const [selectedTableName, setSelectedTableName] = useState<string>('');

  // 打开数据探索模块时加载库表信息
  useEffect(() => {
    refresh();
  }, [refresh]);

  const historyStore = useSqlHistoryStore();

  // 当前激活 Notebook（与右侧激活标签页保持一致）
  const activeId = useMemo(() => {
    if (activeNotebookId && notebooks.some(n => n.id === activeNotebookId)) return activeNotebookId;
    return notebooks[0]?.id ?? null;
  }, [activeNotebookId, notebooks]);

  const notebookItems = useMemo(
    () => notebooks.map(n => ({ id: n.id, title: n.name, saved: n.filePath !== null })),
    [notebooks]
  );

  const handleTableDetail = (datasourceId: number, storageEngine: string, databaseName: string, tableName: string) => {
    setSelectedDetailDatasourceId(datasourceId);
    setSelectedStorageEngine(storageEngine);
    setSelectedDatabaseName(databaseName);
    setSelectedTableName(tableName);
  };

  const handleCloseDetail = () => {
    setSelectedDetailDatasourceId(null);
    setSelectedStorageEngine('');
    setSelectedDatabaseName('');
    setSelectedTableName('');
  };

  return (
    <>
      <NotebookPanel
        notebooks={notebookItems}
        activeId={activeId}
        onSelect={onSelectNotebook}
        onCreate={() => {
          void onCreateNotebook();
        }}
        onClose={onCloseNotebook}
      />
      <DataExploreEditor
        selectedDataSourceId={selectedDataSourceId}
        onDataSourceChange={onDataSourceChange}
        notebooks={notebooks}
        activeNotebookId={activeId}
        onSelectNotebook={onSelectNotebook}
        onCloseNotebook={onCloseNotebook}
        onCreateNotebook={onCreateNotebook}
        onSaveNotebook={onSaveNotebook}
        onSaveNotebookAs={onSaveNotebookAs}
        historyStore={historyStore}
      />
      <DBTableBrowser dataSourceId={selectedDataSourceId} onTableDetail={handleTableDetail} />
      <TableDetail
        datasourceId={selectedDetailDatasourceId}
        storageEngine={selectedStorageEngine}
        databaseName={selectedDatabaseName}
        tableName={selectedTableName}
        onClose={handleCloseDetail}
      />
    </>
  );
};

export default DataExploreView;
