import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import Editor, { useMonaco } from '@monaco-editor/react';
import { AlertTriangle, ClipboardCopy, ClipboardPaste, ClipboardX, Play, ChevronDown, Square, Save, SaveAll } from 'lucide-react';
import ExecutionResultTabs from '../../features/execHistory';
import type { ResultItem, HistoryItem, TabKey } from '../../features/execHistory';
import TabBar from '../../components/editor/TabBar';
import { useDataSourceCache } from '../../contexts/DataSourceContext';
import { dataExploreService } from '../../services/data-explore-service';
import type { CodeExecutionResult } from '../../api/codeExecution';
import { useSqlCompletion } from '../../hooks/useSqlCompletion';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../components/Toast';
import { initFileSystemAPI } from '../../hooks/useFileSystem';
import { TaskExecutionService, parseSqlStatements } from '../../features/execHistory';
import type { TaskDefinition, TaskItem } from '../../features/execHistory';
import type { ExecutionHistoryItem, SqlHistoryStore } from './sql-history';
import type { NotebookTab, NotebookSaveResult } from './notebook-model';
import { normalizeNotebookName, validateNotebookName } from '../../agent/data-explore-session';
import { PromptDialog } from '../../../views/explorer-dialogs';
import { registerAllTextmateLanguages } from '../../services/textmate';
import './DataExploreEditor.css';

interface QueryResult {
  columns: string[];
  rows: string[][];
  duration: number;
  rowCount: number;
  outputLog?: string;
  sqlSnippet?: string;
}

interface DataExploreEditorProps {
  selectedDataSourceId: number | null;
  onDataSourceChange: (id: number | null) => void;
  /** Notebook 列表：每个 Notebook 对应右侧一个标签页 */
  notebooks: NotebookTab[];
  /** 当前激活 Notebook ID */
  activeNotebookId: string | null;
  /** 切换 Notebook 标签页 */
  onSelectNotebook: (id: string) => void;
  /** 关闭 Notebook 标签页（不删除已保存文件） */
  onCloseNotebook: (id: string) => void;
  /** 新建空白 Notebook 草稿标签页 */
  onCreateNotebook: () => void | Promise<void>;
  /** 保存已保存 Notebook（覆盖原文件） */
  onSaveNotebook: (tabId: string, sql: string) => Promise<NotebookSaveResult>;
  /** 命名保存 Notebook（草稿绑定保存 / 已保存 Notebook 另存为） */
  onSaveNotebookAs: (tabId: string, name: string, sql: string) => Promise<NotebookSaveResult>;
  /** 与底部执行历史共用的历史存储 */
  historyStore: SqlHistoryStore;
}

// ─── 工具函数 ────────────────────────────────────────────────

/** 未保存 Notebook 草稿的默认 SQL */
const DEFAULT_SQL = '-- 输入 SQL 查询语句\nSELECT * FROM users LIMIT 10;';

/**
 * 从任务结果中解析查询结果（无结果集的语句返回 null）。
 *
 * 判定依据只看后端返回的结果集（columns/rows 或 resultData），不按 SQL 首关键字
 * 预判：SHOW / DESC / EXPLAIN 等语句同样会返回结果集，按关键字丢弃会导致
 * 「执行成功但结果不展示」。
 */
function deriveQueryResult(task: TaskItem): QueryResult | null {
  const result = task.result;
  if (!result || !result.success) return null;

  const duration = result.durationMs ?? 0;
  const sqlSnippet = task.definition.sqlSnippet || task.definition.code;

  if (result.columns && Array.isArray(result.columns) && result.rows && Array.isArray(result.rows)) {
    return {
      columns: result.columns,
      rows: result.rows.map(row => row.map(cell => String(cell ?? ''))),
      duration,
      rowCount: result.affectedRows ?? result.rows.length,
      outputLog: result.outputLog || undefined,
      sqlSnippet
    };
  }

  if (result.resultData) {
    const parsedData = dataExploreService.parseResultData(result.resultData);
    if (parsedData) {
      return {
        columns: parsedData.columns,
        rows: parsedData.rows,
        duration,
        rowCount: parsedData.rowCount,
        sqlSnippet
      };
    }
  }

  return null;
}

/** 计算结果行数 */
function computeRowCount(result: CodeExecutionResult): number | null {
  if (result.columns && result.rows) {
    return result.affectedRows ?? result.rows.length;
  }
  if (result.resultData) {
    const parsed = dataExploreService.parseResultData(result.resultData);
    return parsed?.rowCount ?? null;
  }
  return result.affectedRows ?? null;
}

/** 将服务端 TaskItem 映射为 UI 层 ExecutionHistoryItem */
function mapTaskToHistoryItem(task: TaskItem): ExecutionHistoryItem {
  const isRunning = task.status === 'RUNNING' || task.status === 'PENDING';
  const snippet = task.definition.sqlSnippet || task.definition.code;
  return {
    id: task.id,
    executionId: task.executionId,
    timestamp: new Date(),
    duration: isRunning ? 0 : (task.result?.durationMs ?? -1),
    success: task.status === 'SUCCESS',
    errorMessage: task.result?.errorMessage ?? null,
    sqlSnippet: snippet.length > 100 ? snippet.slice(0, 100) + '...' : snippet,
    sql: task.definition.code,
    affectedRows: task.result?.affectedRows ?? null,
    rowCount: task.result ? computeRowCount(task.result) : null
  };
}

// ─── 组件 ────────────────────────────────────────────────────

const DataExploreEditor: React.FC<DataExploreEditorProps> = ({
  selectedDataSourceId,
  onDataSourceChange,
  notebooks,
  activeNotebookId,
  onSelectNotebook,
  onCloseNotebook,
  onCreateNotebook,
  onSaveNotebook,
  onSaveNotebookAs,
  historyStore
}) => {
  const { user } = useAuth();
  const toast = useToast();

  const canExecuteNonSelectSql = useMemo(() => {
    if (!user) return false;
    if (user.isSuperAdmin) return true;
    const allowedRoleTypes = ['OPS_ENGINEER', 'DATA_DEV_ENGINEER'];
    return user.roles.some(r => allowedRoleTypes.includes(r.roleType));
  }, [user]);
  // 每个 Notebook 标签页的编辑器内容（tabId → SQL）
  const [sqlContents, setSqlContents] = useState<Record<string, string>>({});
  // 每个 Notebook 最近一次已保存/初始加载内容（tabId → SQL），用于未保存标记
  const lastSavedRef = useRef<Record<string, string>>({});
  const [notebookDialog, setNotebookDialog] = useState<{
    tabId: string;
    mode: 'draft' | 'saveAs';
    initialName: string;
  } | null>(null);
  const [isExecuting, setIsExecuting] = useState(false);
  const [activeResultTab, setActiveResultTab] = useState<TabKey>('results');
  const [queryResults, setQueryResults] = useState<QueryResult[]>([]);
  const [runningLogs, setRunningLogs] = useState('');
  const [_currentStatementIndex, setCurrentStatementIndex] = useState(-1);
  // 本地闸口（角色/单语句限制）错误：红色条
  const [localGateError, setLocalGateError] = useState<string | null>(null);
  const editorRef = useRef<any>(null);
  const [editorReady, setEditorReady] = useState(false);
  const [cursorPosition, setCursorPosition] = useState({ line: 1, column: 1 });
  // 编辑器当前是否存在非空选区：存在时执行按钮切换为「执行选中」
  const [hasSelection, setHasSelection] = useState(false);
  const ctrlEnterBoundRef = useRef(false);
  const handleExecuteRef = useRef<() => void>(() => {});

  // 任务执行服务
  const serviceRef = useRef<TaskExecutionService | null>(null);
  const toastRef = useRef(toast);
  toastRef.current = toast;
  // 服务订阅回调只注册一次，用 ref 读取最新历史存储句柄
  const historyStoreRef = useRef(historyStore);
  historyStoreRef.current = historyStore;

  const { dataSources, getTablesByDataSourceId, updateTableColumns } = useDataSourceCache();

  const [tables, setTables] = useState<any[]>([]);
  const monaco = useMonaco();

  // ── 多标签：激活标签与左侧 Notebook 选中项保持一致 ──
  const activeDir = useMemo(() => {
    if (activeNotebookId && notebooks.some(n => n.id === activeNotebookId)) return activeNotebookId;
    return notebooks[0]?.id || null;
  }, [activeNotebookId, notebooks]);

  const activeNotebook = useMemo(
    () => notebooks.find(n => n.id === activeDir) ?? null,
    [notebooks, activeDir]
  );

  // 切换标签后旧选区失效，重置选中态
  useEffect(() => {
    setHasSelection(false);
  }, [activeDir]);

  // TabBar 标签模型
  const tabs = useMemo(
    () =>
      notebooks.map(n => {
        const content = sqlContents[n.id];
        const isModified = content !== undefined && content !== lastSavedRef.current[n.id];
        return { id: n.id, name: n.name, path: n.filePath ?? '未保存', isModified };
      }),
    [notebooks, sqlContents]
  );

  // 加载指定 Notebook 内容（尚未加载时）
  const loadNotebookContent = useCallback(async (id: string, filePath: string | null) => {
    if (!filePath) {
      setSqlContents(prev => (prev[id] === DEFAULT_SQL ? prev : { ...prev, [id]: DEFAULT_SQL }));
      lastSavedRef.current[id] = DEFAULT_SQL;
      return;
    }
    try {
      const api = await initFileSystemAPI();
      let text = '';
      if (await api.exists(filePath)) {
        const buf = await api.readFile(filePath);
        text = new TextDecoder().decode(buf);
      }
      const content = text || DEFAULT_SQL;
      setSqlContents(prev => (prev[id] === content ? prev : { ...prev, [id]: content }));
      lastSavedRef.current[id] = content;
    } catch (error) {
      console.error('[DataExploreEditor] 加载 Notebook 文件失败:', error);
      setSqlContents(prev => (prev[id] === DEFAULT_SQL ? prev : { ...prev, [id]: DEFAULT_SQL }));
      lastSavedRef.current[id] = DEFAULT_SQL;
    }
  }, []);

  // 激活 Notebook 变化：尚未加载内容时读盘 / 初始化草稿
  useEffect(() => {
    if (!activeDir || !activeNotebook) return;
    if (sqlContents[activeDir] !== undefined) return;
    void loadNotebookContent(activeDir, activeNotebook.filePath);
  }, [activeDir, activeNotebook, sqlContents, loadNotebookContent]);

  // Notebook 列表变化：清理已关闭 Notebook 的内存缓存
  useEffect(() => {
    const ids = new Set(notebooks.map(n => n.id));
    setSqlContents(prev => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const k of Object.keys(prev)) {
        if (ids.has(k)) {
          next[k] = prev[k];
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const k of Object.keys(lastSavedRef.current)) {
      if (!ids.has(k)) delete lastSavedRef.current[k];
    }
  }, [notebooks]);

  // SQL 补全（统一使用 useSqlCompletion hook）
  const { setupSQLCompletion, disposeCompletion } = useSqlCompletion({
    dataSources,
    tables,
    userId: user?.id ?? null,
    onColumnsLoaded: useCallback(
      (databaseName: string, tableName: string, columns: any[]) => {
        if (selectedDataSourceId) {
          updateTableColumns(selectedDataSourceId, databaseName, tableName, columns);
        }
      },
      [selectedDataSourceId, updateTableColumns]
    )
  });

  useEffect(() => {
    if (dataSources.length > 0 && !selectedDataSourceId) {
      onDataSourceChange(dataSources[0].id);
    }
  }, [dataSources, selectedDataSourceId, onDataSourceChange]);

  useEffect(() => {
    if (!selectedDataSourceId) {
      setTables([]);
      return;
    }

    const fetchedTables = getTablesByDataSourceId(selectedDataSourceId);
    setTables(fetchedTables);
  }, [selectedDataSourceId, dataSources, getTablesByDataSourceId]);

  useEffect(() => {
    if (monaco) {
      setupSQLCompletion(monaco);
    }
  }, [tables, setupSQLCompletion, monaco]);

  useEffect(() => {
    return () => {
      disposeCompletion();
    };
  }, [disposeCompletion]);

  const handleBeforeMount = useCallback(
    (monacoInstance: any) => {
      setupSQLCompletion(monacoInstance);
      // 自定义主题的 colors 覆盖（inactiveSelectionBackground / wordHighlight /
      // hoverHighlight）已统一在 bootstrapVscode.ts 通过 workbench.colorCustomizations
      // 注入；扩展运行时下 monaco.editor.defineTheme 不可用，故此处不再调用。
      // 与 EditorArea 一致（VS Code 方式）：fire-and-forget 触发 TextMate grammar 注册，
      // 不阻塞编辑器挂载去等预热。语法高亮由 main.tsx 启动阶段后台注册+预热，这里仅作
      // 兜底；grammar 就绪后 Monaco 对可见区增量补色。
      registerAllTextmateLanguages(monacoInstance).catch(e => {
        console.warn('[DataExploreEditor] TextMate 语言注册失败:', e);
      });
    },
    [setupSQLCompletion, tables]
  );

  // ─── 任务执行服务初始化 ──────────────────────────────────────

  useEffect(() => {
    const service = new TaskExecutionService();
    serviceRef.current = service;

    const unsubscribe = service.subscribe(taskSet => {
      setIsExecuting(service.isActive());
      setRunningLogs(taskSet.logs);
      setCurrentStatementIndex(taskSet.currentTaskIndex);

      // 执行中只展示已开始的任务（PENDING 任务等开始执行后再展示，避免一次显示 N 条"执行中"）
      const visibleTasks = service.isActive() ? taskSet.tasks.filter(t => t.status !== 'PENDING') : taskSet.tasks;
      // 将当前任务集映射为历史条目
      const currentItems = visibleTasks.map(mapTaskToHistoryItem);

      if (service.isActive()) {
        // 执行中：历史面板实时显示当前任务 + 已累积历史
        historyStoreRef.current.showLive(currentItems);

        // 从已成功的任务中派生查询结果
        const results: QueryResult[] = [];
        for (const task of taskSet.tasks) {
          if (task.status === 'SUCCESS' && task.result) {
            const qr = deriveQueryResult(task);
            if (qr) results.push(qr);
          }
        }
        setQueryResults(results);
      } else if (taskSet.status !== 'IDLE') {
        // 执行结束：把当前任务合并到累积历史并落盘（同一 taskSetId 只合并一次）
        historyStoreRef.current.commit(taskSet.id, currentItems);

        // 根据结果切换标签页
        if (taskSet.tasks.length === 1) {
          setActiveResultTab(taskSet.tasks[0].status === 'SUCCESS' ? 'results' : 'history');
        } else {
          setActiveResultTab('results');
        }

        // 多语句执行出错时弹出提示（与原 handleExecuteLineByLine 行为一致）
        if (taskSet.tasks.length > 1 && (taskSet.status === 'FAILED' || taskSet.status === 'PARTIAL')) {
          const failedTask = taskSet.tasks.find(t => t.status === 'FAILED');
          if (failedTask) {
            toastRef.current.warning(`语句执行失败，已停止后续执行 (${failedTask.result?.errorMessage || '未知错误'})`);
          }
        }
      }
    });

    return () => {
      unsubscribe();
      service.destroy();
      serviceRef.current = null;
    };
  }, []);

  // ─── SQL 校验 ───────────────────────────────────────────────

  const validateSingleStatement = useCallback(
    (sql: string): { valid: boolean; error?: string } => {
      const cleanedSql = sql
        .replace(/--.*$/gm, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .trim();

      if (!cleanedSql) {
        return { valid: false, error: 'SQL 语句为空' };
      }

      const statements = cleanedSql
        .split(';')
        .map(s => s.trim())
        .filter(s => s.length > 0);

      if (statements.length === 0) {
        return { valid: false, error: '未检测到有效的 SQL 语句' };
      }

      if (statements.length > 1) {
        const statementTypes = statements.map(s => {
          const firstWord = s.split(/\s+/)[0]?.toUpperCase() || '';
          return firstWord;
        });

        const selectCount = statementTypes.filter(t => t === 'SELECT').length;

        if (selectCount > 1) {
          return {
            valid: false,
            error: `检测到 ${selectCount} 个 SELECT 语句，数据探索模式每次只允许执行单个 SELECT 查询。请拆分为多条单独的 SQL 语句后分别执行。`
          };
        }

        const nonSelectTypes = statementTypes.filter(t => t !== 'SELECT');
        if (!canExecuteNonSelectSql && nonSelectTypes.length > 0) {
          return {
            valid: false,
            error: `检测到多个 SQL 语句（包含 ${nonSelectTypes.join(', ')} 等非 SELECT 语句），当前角色仅支持执行单个 SELECT 查询。如需执行其他操作，请联系管理员分配数据开发工程师或运维工程师角色。`
          };
        }
      }

      const firstKeyword = statements[0].split(/\s+/)[0]?.toUpperCase() || '';
      if (!canExecuteNonSelectSql && firstKeyword !== 'SELECT') {
        return {
          valid: false,
          error: `当前角色仅支持执行 SELECT 查询语句，当前语句类型为 ${firstKeyword}。如需执行 ${firstKeyword} 操作，请联系管理员分配数据开发工程师或运维工程师角色。`
        };
      }

      return { valid: true };
    },
    [canExecuteNonSelectSql]
  );

  // ─── 执行 / 停止 ────────────────────────────────────────────

  /** 获取编辑器中选区文本或全部文本（执行用：有选区执行选区） */
  const getEditorSql = useCallback((): string => {
    if (editorRef.current) {
      const selection = editorRef.current.getSelection();
      const model = editorRef.current.getModel();
      if (selection && !selection.isEmpty()) {
        return model?.getValueInRange(selection) || '';
      }
      return model?.getValue()?.trim() || '';
    }
    return ((activeDir && sqlContents[activeDir]) || '').trim();
  }, [sqlContents, activeDir]);

  /** 获取编辑器完整内容（保存 Notebook 用，不受选区影响） */
  const getFullEditorSql = useCallback((): string => {
    if (editorRef.current) {
      const model = editorRef.current.getModel();
      if (model) return model.getValue() || '';
    }
    return (activeDir && sqlContents[activeDir]) || '';
  }, [sqlContents, activeDir]);

  /** 保存当前 Notebook（未保存草稿会弹出命名对话框） */
  const handleSaveCurrentNotebook = useCallback(async () => {
    if (!activeDir) return;
    if (!activeNotebook?.filePath) {
      setNotebookDialog({ tabId: activeDir, mode: 'draft', initialName: '' });
      return;
    }
    const sql = getFullEditorSql();
    const result = await onSaveNotebook(activeDir, sql);
    if (!result.ok) {
      toast.error(result.error || '保存 Notebook 失败');
      return;
    }
    lastSavedRef.current[activeDir] = sql;
    // 触发重渲染，刷新标签的未保存标记
    setSqlContents(prev => ({ ...prev }));
  }, [activeDir, activeNotebook, getFullEditorSql, onSaveNotebook, toast]);

  /** 打开命名保存对话框（草稿为保存，已保存 Notebook 为另存为） */
  const openSaveAsDialog = useCallback(() => {
    if (!activeDir) return;
    setNotebookDialog({
      tabId: activeDir,
      mode: activeNotebook?.filePath ? 'saveAs' : 'draft',
      initialName: activeNotebook?.filePath ? activeNotebook.name : ''
    });
  }, [activeDir, activeNotebook]);

  const handleNotebookDialogConfirm = useCallback(
    async (name: string): Promise<{ ok: boolean; error?: string }> => {
      const dialog = notebookDialog;
      if (!dialog) return { ok: false, error: '保存参数缺失' };
      const sql = getFullEditorSql();
      const result = await onSaveNotebookAs(dialog.tabId, name, sql);
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      if (dialog.mode === 'draft') {
        // 草稿绑定为已保存 Notebook：清除未保存标记
        lastSavedRef.current[dialog.tabId] = sql;
        setSqlContents(prev => ({ ...prev }));
      }
      setNotebookDialog(null);
      return { ok: true };
    },
    [notebookDialog, getFullEditorSql, onSaveNotebookAs]
  );

  /** 关闭标签页 = 仅关闭该 Notebook 标签页（不删磁盘文件） */
  const handleTabClose = useCallback(
    (id: string) => {
      onCloseNotebook(id);
    },
    [onCloseNotebook]
  );

  /** 关闭除指定 Notebook 外的所有标签页 */
  const handleTabCloseOthers = useCallback(
    (id: string) => {
      notebooks.forEach(n => {
        if (n.id !== id) onCloseNotebook(n.id);
      });
    },
    [notebooks, onCloseNotebook]
  );

  /** 关闭全部标签页 */
  const handleTabCloseAll = useCallback(() => {
    notebooks.forEach(n => onCloseNotebook(n.id));
  }, [notebooks, onCloseNotebook]);

  /** 统一执行入口：单条/多条语句均通过 TaskExecutionService 提交 */
  const handleExecute = useCallback(async () => {
    const service = serviceRef.current;
    if (!service || service.isActive()) return;

    const sqlToExecute = getEditorSql();
    if (!sqlToExecute) return;

    setLocalGateError(null);

    // 本地闸口：角色/单语句限制
    const statements = parseSqlStatements(sqlToExecute);
    if (statements.length === 0) {
      toast.warning('未检测到有效的 SQL 语句');
      return;
    }

    if (statements.length === 1) {
      const validation = validateSingleStatement(sqlToExecute);
      if (!validation.valid) {
        const message = validation.error || 'SQL 语句校验失败';
        setLocalGateError(message);
        toast.warning(message);
        return;
      }
    }

    // 校验数据源
    const selectedDataSource = dataSources.find(ds => ds.id === selectedDataSourceId);
    if (!selectedDataSource) {
      toast.warning('未选择数据源或数据源不存在，请先选择一个数据源');
      return;
    }

    const engineType = dataExploreService.resolveEngineType(selectedDataSource.datasourceType);
    const remark = `数据探索 - ${selectedDataSource.datasourceName}`;

    // 构建任务定义列表
    const tasks: TaskDefinition[] = statements.map(stmt => ({
      code: stmt,
      codeType: 'sql',
      engineType,
      datasources: [selectedDataSource.datasourceName],
      sqlSnippet: stmt.length > 100 ? stmt.slice(0, 100) + '...' : stmt,
      remark
    }));

    // 清空旧查询结果，提交任务集
    setQueryResults([]);
    service.submitTaskSet(tasks, logs => setRunningLogs(logs));
  }, [getEditorSql, selectedDataSourceId, dataSources, validateSingleStatement, toast]);

  /** 停止执行 */
  const handleCancelExecution = useCallback(() => {
    serviceRef.current?.stop();
    setIsExecuting(false);
  }, []);

  // 保持 ref 始终指向最新的 handleExecute，避免 Ctrl+Enter 快捷键闭包过期
  useEffect(() => {
    handleExecuteRef.current = handleExecute;
  }, [handleExecute]);

  const handleEditorMount = useCallback(
    (editor: any) => {
      editorRef.current = editor;
      setEditorReady(true);

      // 监听光标位置变化
      editor.onDidChangeCursorPosition((e: any) => {
        setCursorPosition({ line: e.position.lineNumber, column: e.position.column });
      });

      // 监听选区变化：刷新「执行选中」按钮状态
      editor.onDidChangeCursorSelection((e: any) => {
        setHasSelection(!!e?.selection && !e.selection.isEmpty());
      });
    },
    []
  );

  // Ctrl/Cmd+Enter 执行：monaco 实例与编辑器挂载完成顺序不固定，两者都就绪后注册一次
  useEffect(() => {
    const editor = editorRef.current;
    if (!monaco || !editor || ctrlEnterBoundRef.current) return;
    try {
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
        handleExecuteRef.current();
      });
      ctrlEnterBoundRef.current = true;
    } catch {
      // monaco 尚未完全就绪时忽略，等待下次依赖变化重试
    }
  }, [monaco, editorReady]);

  // ─── 右键菜单 ─────────────────────────────────────────────────

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const editorAreaRef = useRef<HTMLDivElement>(null);

  // 在 capture 阶段拦截 contextmenu，阻止全局 security.ts 的 preventDefault 生效
  // 使用 editorAreaRef 容器判断而非 editorRef.getDomNode()，避免 Monaco 内部 DOM 重建
  // 导致 contains() 检查失效，右键菜单弹不出来的问题
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const editorArea = editorAreaRef.current;
      if (!editorArea || !editorArea.contains(target)) return;

      // 自定义菜单包含 剪切/复制/粘贴（Electron 下没有原生右键菜单可依赖），
      // 所以无论是否有选区都拦截并弹出
      e.preventDefault();
      e.stopPropagation();
      setContextMenu({ x: e.pageX, y: e.pageY });
    };
    document.addEventListener('contextmenu', handler, true); // capture 阶段
    return () => document.removeEventListener('contextmenu', handler, true);
  }, []);

  // 关闭右键菜单
  useEffect(() => {
    const closeMenu = () => setContextMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenu();
    };
    document.addEventListener('click', closeMenu);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('click', closeMenu);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  // ─── 剪贴板：粘贴 / 复制 / 剪切 ─────────────────────────────
  //
  // Theia 在 document capture 阶段把 Cmd/Ctrl+V/C/X 拦截为 core.paste/copy/cut
  // （走 execCommand 路径），独立 Monaco 的 textarea 收不到原生剪贴板事件，
  // 导致 SQL 编辑器无法粘贴。这里在 **window capture**（早于 Theia 的 document
  // 监听）拦截：事件目标在 SQL 编辑器内时 preventDefault（Theia 的 keybinding
  // 处理器会检查 event.defaultPrevented 并跳过），改走异步剪贴板 API + executeEdits。
  const performPaste = useCallback(async (): Promise<void> => {
    const editor = editorRef.current;
    if (!editor) {
      return;
    }
    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch {
      // 剪贴板 API 不可用（权限/非安全上下文）：退回 execCommand（多数环境为 no-op）
      document.execCommand('paste');
      return;
    }
    if (!text) {
      return;
    }
    const selection = editor.getSelection();
    if (!selection) {
      return;
    }
    editor.executeEdits('data-explore', [{ range: selection, text, forceMoveMarkers: true }]);
    editor.focus();
  }, []);

  const performCopy = useCallback(async (): Promise<void> => {
    const editor = editorRef.current;
    const selection = editor?.getSelection();
    if (!editor || !selection || selection.isEmpty()) {
      return;
    }
    const text = editor.getModel()?.getValueInRange(selection) ?? '';
    if (!text) {
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      document.execCommand('copy');
    }
  }, []);

  const performCut = useCallback(async (): Promise<void> => {
    const editor = editorRef.current;
    const selection = editor?.getSelection();
    if (!editor || !selection || selection.isEmpty()) {
      return;
    }
    const text = editor.getModel()?.getValueInRange(selection) ?? '';
    if (!text) {
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      document.execCommand('copy');
    }
    editor.executeEdits('data-explore', [{ range: selection, text: '' }]);
    editor.focus();
  }, []);

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const area = editorAreaRef.current;
      if (!area || !target || !area.contains(target)) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === 'v') {
        e.preventDefault();
        e.stopPropagation();
        void performPaste();
      } else if (key === 'c') {
        e.preventDefault();
        e.stopPropagation();
        void performCopy();
      } else if (key === 'x') {
        e.preventDefault();
        e.stopPropagation();
        void performCut();
      }
    };
    // window capture：先于 Theia 挂在 document capture 上的 keybinding 处理器
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [performPaste, performCopy, performCut]);

  const handleClearResults = useCallback(() => {
    setQueryResults([]);
  }, []);

  const handleClearHistory = useCallback(() => {
    historyStore.clear();
  }, [historyStore]);

  const editorOptions = useMemo(
    () => ({
      fontSize: 14,
      fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      automaticLayout: true,
      tabSize: 2,
      wordWrap: 'on' as const,
      lineNumbers: 'on' as const,
      // 隐藏 glyph margin（断点/错误标记列）：本应用不需要调试断点，
      // 默认启用会在行号旁多占一列宽度，使 gutter 过宽
      glyphMargin: false,
      // 缩小行号区最小字符宽度：默认 5 字符，多数文件行数<1000，
      // 3 字符足够，可减少约 2 字符宽度的 gutter 占用
      lineNumbersMinChars: 3,
      // 行高亮仅在内容区渲染，不贯穿整个 gutter 列
      renderLineHighlight: 'line' as const,
      selectOnLineNumbers: true,
      roundedSelection: false,
      cursorBlinking: 'smooth' as const,
      cursorSmoothCaretAnimation: 'on' as const,
      smoothScrolling: true,
      contextmenu: false, // 由 capture 阶段拦截 contextmenu 事件弹出自定义菜单
      folding: true,
      foldingStrategy: 'auto' as const,
      // 折叠控件仅在悬停时显示，而非常驻显示，减少 gutter 占位
      showFoldingControls: 'mouseover' as const,
      bracketPairColorization: { enabled: true },
      guides: {
        bracketPairs: true,
        indentation: true
      },
      padding: { top: 12, bottom: 12 },
      suggestOnTriggerCharacters: true,
      quickSuggestions: true,
      parameterHints: { enabled: true },
      formatOnPaste: true,
      formatOnType: true,
      autoClosingBrackets: 'always' as const,
      autoClosingQuotes: 'always' as const,
      autoSurround: 'languageDefined' as const,
      snippetSuggestions: 'inline' as const,
      wordBasedSuggestions: 'off' as const,
      occurrencesHighlight: 'off' as const,
      // 与 EditorArea 一致：关闭“光标所在词”的全篇复现高亮（selectionHighlight /
      // wordHighlight），否则多行选区内光标落到某个词时会把该词所有复现处染色，
      // 造成选区不同行颜色不一、相邻未选中行开头被染色。
      selectionHighlight: false,
      wordHighlight: false
    }),
    []
  );

  return (
    <main className="de-editor">
      <div className="de-editor__toolbar">
        <div className="de-editor__toolbar-left">
          <div className="de-editor__datasource-selector">
            <select
              className="de-editor__datasource-select"
              value={selectedDataSourceId || ''}
              onChange={e => onDataSourceChange(Number(e.target.value))}
              disabled={dataSources.length === 0}
            >
              {dataSources.length === 0 && <option value="">加载中...</option>}
              {dataSources.map(ds => (
                <option key={ds.id} value={ds.id}>
                  {ds.datasourceName}
                </option>
              ))}
            </select>
            <ChevronDown size={14} className="de-editor__datasource-select-icon" />
          </div>
        </div>
        <div className="de-editor__toolbar-right">
          {isExecuting ? (
            <button
              className="de-editor__stop-btn"
              onMouseDown={e => {
                e.preventDefault();
                handleCancelExecution();
              }}
              title="停止执行"
            >
              <Square size={14} />
              <span>停止</span>
            </button>
          ) : (
            <button
              className="de-editor__run-btn"
              onMouseDown={e => {
                e.preventDefault();
                handleExecute();
              }}
              title={hasSelection ? '执行选中的 SQL (Ctrl+Enter)' : '执行全部 SQL (Ctrl+Enter)'}
            >
              <Play size={14} />
              <span>{hasSelection ? '执行选中' : '执行'}</span>
            </button>
          )}
        </div>
      </div>

      <TabBar
        tabs={tabs}
        activeTabId={activeDir}
        onTabSelect={id => {
          onSelectNotebook(id);
          // 【临时定位】切换文件名后 300ms 内逐帧采样编辑器区域的白色元素并输出到 console，
          // 用于定位"点击文件名闪白"。定位完成后请删除本段代码。
          const diagStart = performance.now();
          const diagTimer = window.setInterval(() => {
            if (performance.now() - diagStart > 300) {
              window.clearInterval(diagTimer);
              return;
            }
            const area = editorAreaRef.current;
            if (!area) return;
            const rect = area.getBoundingClientRect();
            for (let x = rect.left + 4; x < rect.right - 4; x += 20) {
              for (let y = rect.top + 4; y < rect.bottom - 4; y += 20) {
                const el = document.elementFromPoint(x, y);
                if (!el) continue;
                const cs = getComputedStyle(el);
                const m = cs?.backgroundColor?.match(/\d+/g);
                if (!m || m.length < 3) continue;
                const r = +m[0],
                  g = +m[1],
                  b = +m[2];
                if (r > 235 && g > 235 && b > 235) {
                  const cls = typeof el.className === 'string' ? el.className.trim().replace(/\s+/g, '.') : '';
                  const path = (() => {
                    const a: string[] = [];
                    let n: any = el;
                    while (n && n !== document.body) {
                      a.unshift(
                        n.tagName + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\s+/).join('.') : '')
                      );
                      n = n.parentElement;
                    }
                    return a.join(' -> ');
                  })();
                  console.log('[白色闪元素] bg=', cs.backgroundColor, 'tag.class=', el.tagName + (cls ? '.' + cls : ''), 'path=', path);
                  window.clearInterval(diagTimer);
                  return;
                }
              }
            }
          }, 16);
        }}
        onTabClose={handleTabClose}
        onTabCloseOthers={handleTabCloseOthers}
        onTabCloseAll={handleTabCloseAll}
        onNewTab={onCreateNotebook ? () => void onCreateNotebook() : undefined}
        rootPath=""
      />

      <div className="de-editor__editor-area" ref={editorAreaRef}>
        {/* 必须用 Monaco 内置主题 ID：Default Dark Modern 是 VS Code 主题，
            独立 Monaco（@monaco-editor/react）未注册，会回退到浅色 vs，
            导致深色背景上出现黑字/浅色选区。 */}
        <Editor
          height="100%"
          language="sql"
          theme="vs-dark"
          value={activeDir ? (sqlContents[activeDir] ?? DEFAULT_SQL) : DEFAULT_SQL}
          onChange={val => {
            if (activeDir) {
              setSqlContents(prev => ({ ...prev, [activeDir]: val || '' }));
            }
          }}
          beforeMount={handleBeforeMount}
          onMount={handleEditorMount}
          options={editorOptions}
        />
      </div>

      {/* 本地闸口（角色/单语句限制）错误提示 */}
      {localGateError && (
        <div className="de-editor__gate-error" role="alert">
          <AlertTriangle size={13} />
          <span>{localGateError}</span>
        </div>
      )}

      <ExecutionResultTabs
        isExecuting={isExecuting}
        runningLogs={runningLogs}
        activeTab={activeResultTab}
        onTabChange={(tab: TabKey) => setActiveResultTab(tab)}
        resultItems={queryResults.map((r, idx): ResultItem => ({
          id: `result_${idx}`,
          columns: r.columns,
          rows: r.rows,
          rowCount: r.rowCount,
          sqlSnippet: r.sqlSnippet,
          outputLog: r.outputLog,
          success: true
        }))}
        onClearResults={handleClearResults}
        historyItems={historyStore.history.map((item): HistoryItem => ({
          id: item.id,
          executionId: item.executionId,
          timestamp: item.timestamp,
          duration: item.duration,
          success: item.success,
          errorMessage: item.errorMessage,
          sqlSnippet: item.sqlSnippet,
          affectedRows: item.affectedRows,
          rowCount: item.rowCount
        }))}
        onClearHistory={handleClearHistory}
        onCancelExecution={handleCancelExecution}
        statusBarInfo={{
          line: cursorPosition.line,
          column: cursorPosition.column,
          language: 'SQL',
          encoding: 'UTF-8',
          spaces: 2,
          eol: 'LF',
          showJavaLsp: false,
          showScalaLsp: false
        }}
      />

      {/* 自定义右键菜单 */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="de-editor__context-menu"
          onClick={e => e.stopPropagation()}
          style={{
            position: 'fixed',
            left: contextMenu.x,
            top: contextMenu.y,
            zIndex: 9999,
            backgroundColor: '#252526',
            border: '1px solid #454545',
            borderRadius: 6,
            padding: '4px 0',
            minWidth: 160,
            boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
            fontSize: 13,
            color: '#cccccc'
          }}
        >
          {(() => {
            const selection = editorRef.current?.getSelection();
            const hasSelection = !!(selection && !selection.isEmpty());
            const menuItemStyle = { padding: '6px 16px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8 };
            const menuItemHover = {
              onMouseEnter: (e: React.MouseEvent<HTMLDivElement>) => (e.currentTarget.style.backgroundColor = '#094771'),
              onMouseLeave: (e: React.MouseEvent<HTMLDivElement>) => (e.currentTarget.style.backgroundColor = 'transparent')
            };
            return (
              <>
                <div
                  className="de-editor__context-item"
                  onMouseDown={e => {
                    e.preventDefault();
                    void performPaste();
                    setContextMenu(null);
                  }}
                  style={menuItemStyle}
                  {...menuItemHover}
                >
                  <ClipboardPaste size={14} />
                  <span>粘贴</span>
                </div>
                <div
                  className="de-editor__context-item"
                  onMouseDown={e => {
                    e.preventDefault();
                    void performCopy();
                    setContextMenu(null);
                  }}
                  style={{ ...menuItemStyle, opacity: hasSelection ? 1 : 0.5 }}
                  {...menuItemHover}
                >
                  <ClipboardCopy size={14} />
                  <span>复制</span>
                </div>
                <div
                  className="de-editor__context-item"
                  onMouseDown={e => {
                    e.preventDefault();
                    void performCut();
                    setContextMenu(null);
                  }}
                  style={{ ...menuItemStyle, opacity: hasSelection ? 1 : 0.5 }}
                  {...menuItemHover}
                >
                  <ClipboardX size={14} />
                  <span>剪切</span>
                </div>
                <div style={{ height: 1, backgroundColor: '#454545', margin: '4px 0' }} />
                {hasSelection && (
                  <div
                    className="de-editor__context-item"
                    onMouseDown={e => {
                      e.preventDefault();
                      // 有选区时 handleExecute 自动执行选中文本
                      handleExecuteRef.current();
                      setContextMenu(null);
                    }}
                    style={{ padding: '6px 16px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8 }}
                    onMouseEnter={e => (e.currentTarget.style.backgroundColor = '#094771')}
                    onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'transparent')}
                  >
                    <Play size={14} />
                    <span>选中执行</span>
                  </div>
                )}
                <div style={{ height: 1, backgroundColor: '#454545', margin: '4px 0' }} />
                {activeNotebook?.filePath ? (
                  <>
                    <div
                      className="de-editor__context-item"
                      onMouseDown={e => {
                        e.preventDefault();
                        setContextMenu(null);
                        void handleSaveCurrentNotebook();
                      }}
                      style={menuItemStyle}
                      {...menuItemHover}
                    >
                      <Save size={14} />
                      <span>保存 Notebook</span>
                    </div>
                    <div
                      className="de-editor__context-item"
                      onMouseDown={e => {
                        e.preventDefault();
                        setContextMenu(null);
                        openSaveAsDialog();
                      }}
                      style={menuItemStyle}
                      {...menuItemHover}
                    >
                      <SaveAll size={14} />
                      <span>另存为 Notebook…</span>
                    </div>
                  </>
                ) : (
                  <div
                    className="de-editor__context-item"
                    onMouseDown={e => {
                      e.preventDefault();
                      setContextMenu(null);
                      openSaveAsDialog();
                    }}
                    style={menuItemStyle}
                    {...menuItemHover}
                  >
                    <Save size={14} />
                    <span>保存 Notebook…</span>
                  </div>
                )}
              </>
            );
          })()}
        </div>
      )}

      {notebookDialog && (
        <PromptDialog
          title={notebookDialog.mode === 'saveAs' ? '另存为 Notebook' : '保存 Notebook'}
          label="Notebook 名称"
          initialValue={notebookDialog.initialName}
          confirmText="保存"
          placeholder="请输入 Notebook 名称"
          validate={validateNotebookName}
          renderHint={value => `保存为：individual/${normalizeNotebookName(value)}.sql`}
          onConfirm={handleNotebookDialogConfirm}
          onCancel={() => setNotebookDialog(null)}
        />
      )}
    </main>
  );
};

export default DataExploreEditor;
