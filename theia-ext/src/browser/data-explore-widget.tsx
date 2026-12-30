import * as React from '@theia/core/shared/react';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { DataforgeModuleHost } from './dataforge-module-host';
import { DataSourceProvider } from './dataforge/contexts/DataSourceContext';
import { useAuth } from './dataforge/contexts/AuthContext';
import { buildDeBaseDir, createNotebookService } from './dataforge/agent/data-explore-session';
import type { NotebookTab, NotebookSaveResult } from './dataforge/views/data-explore/notebook-model';
import DataExploreView from './dataforge/views/data-explore/DataExploreView';
import { getPlatformDefaultWorkspace } from './dataforge/utils/workspacePath';

type Phase =
  | { kind: 'starting' }
  | { kind: 'ready'; deBaseDir: string | null }
  | { kind: 'error'; message: string };

/**
 * 数据探索模块（Theia 主区 widget）。
 *
 * 页面由左侧 Notebook 列表 + 中间 SQL 编辑器 + 右侧库表浏览器组成：
 * 每个 Notebook 对应右侧一个标签页，已保存 Notebook 落地为 individual/<名称>.sql，
 * 草稿通过编辑器右键菜单命名保存。
 */
@injectable()
export class DataExploreWidget extends ReactWidget {
  static readonly ID = 'dataforge.widget.data-explore.view';

  constructor() {
    super();
    this.id = DataExploreWidget.ID;
    this.title.label = '数据探索';
    this.title.caption = '数据探索 · SQL 查询';
    this.title.iconClass = codicon('database');
    this.title.closable = false;
    this.addClass('df-widget');
    this.addClass('df-widget--data-explore');
  }

  @postConstruct()
  protected init(): void {
    this.update();
  }

  protected render(): React.ReactNode {
    return (
      <DataforgeModuleHost>
        <DataExploreHost />
      </DataforgeModuleHost>
    );
  }
}

const DataExploreHost: React.FC = () => {
  const { user } = useAuth();
  const [phase, setPhase] = React.useState<Phase>({ kind: 'starting' });
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    let alive = true;
    setPhase({ kind: 'starting' });
    void (async () => {
      try {
        // 基础目录根为 $HOME/.dataforge（其下为 <username>/individual/）
        const base = await getPlatformDefaultWorkspace();
        if (!alive) return;
        setPhase({ kind: 'ready', deBaseDir: buildDeBaseDir(base, user?.username) });
      } catch (error) {
        if (!alive) return;
        setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [attempt, user?.username]);

  if (phase.kind === 'starting') {
    return (
      <div className="df-placeholder">
        <div className="df-placeholder__title">正在初始化数据探索</div>
        <div className="df-placeholder__desc">正在读取本地工作目录…</div>
      </div>
    );
  }
  if (phase.kind === 'error') {
    return (
      <div className="df-placeholder">
        <div className="df-placeholder__title">数据探索初始化失败</div>
        <div className="df-placeholder__desc" style={{ whiteSpace: 'pre-wrap', textAlign: 'left' }}>
          {phase.message}
        </div>
        <button className="df-btn df-btn--primary" onClick={() => setAttempt(value => value + 1)}>
          重试
        </button>
      </div>
    );
  }

  return (
    <DataSourceProvider>
      <DataExploreSlot deBaseDir={phase.deBaseDir} />
    </DataSourceProvider>
  );
};

const DataExploreSlot: React.FC<{ deBaseDir: string | null }> = ({ deBaseDir }) => {
  const notebookService = React.useMemo(() => createNotebookService(deBaseDir), [deBaseDir]);
  const draftSeqRef = React.useRef(0);
  const [notebooks, setNotebooks] = React.useState<NotebookTab[]>([]);
  const [activeNotebookId, setActiveNotebookId] = React.useState<string | null>(null);
  const [notebooksReady, setNotebooksReady] = React.useState(false);
  const [selectedDataSourceId, setSelectedDataSourceId] = React.useState<number | null>(null);
  const notebooksRef = React.useRef<NotebookTab[]>([]);
  notebooksRef.current = notebooks;

  const makeDraft = React.useCallback((): NotebookTab => {
    draftSeqRef.current += 1;
    return {
      id: `draft-${Date.now()}-${draftSeqRef.current}`,
      name: '未命名',
      filePath: null
    };
  }, []);

  // 进入模块：恢复 individual/ 下已保存的 Notebook；没有时打开一个未保存草稿
  React.useEffect(() => {
    let alive = true;
    setNotebooksReady(false);
    void (async () => {
      const files = await notebookService.list();
      const tabs: NotebookTab[] = files.map(file => ({
        id: file.filePath,
        name: file.name,
        filePath: file.filePath
      }));
      if (tabs.length === 0) {
        tabs.push(makeDraft());
      }
      if (!alive) return;
      setNotebooks(tabs);
      setActiveNotebookId(tabs[0]?.id ?? null);
      setNotebooksReady(true);
    })();
    return () => {
      alive = false;
    };
  }, [notebookService, makeDraft]);

  // 新建空白 Notebook 草稿标签页（尚未落盘，需在编辑器右键命名保存）
  const createNotebook = React.useCallback(() => {
    const draft = makeDraft();
    setNotebooks(prev => [draft, ...prev]);
    setActiveNotebookId(draft.id);
  }, [makeDraft]);

  const selectNotebook = React.useCallback((id: string) => {
    setActiveNotebookId(id);
  }, []);

  const closeNotebook = React.useCallback(
    (id: string) => {
      setNotebooks(prev => {
        const next = prev.filter(item => item.id !== id);
        return next.length > 0 ? next : [makeDraft()];
      });
      setActiveNotebookId(current => (current === id ? null : current));
    },
    [makeDraft]
  );

  // 保存已保存 Notebook（覆盖原文件）
  const saveNotebook = React.useCallback(
    async (tabId: string, sql: string): Promise<NotebookSaveResult> => {
      const target = notebooksRef.current.find(item => item.id === tabId);
      if (!target) return { ok: false, error: 'Notebook 不存在' };
      if (!target.filePath) return { ok: false, error: '请先为 Notebook 命名保存' };
      return notebookService.update(target.filePath, sql);
    },
    [notebookService]
  );

  // 命名保存：草稿绑定为已保存 Notebook；已保存 Notebook 另存为新 Notebook 标签页
  const saveNotebookAs = React.useCallback(
    async (tabId: string, name: string, sql: string): Promise<NotebookSaveResult> => {
      const target = notebooksRef.current.find(item => item.id === tabId);
      const result = await notebookService.create(name, sql);
      if (!result.ok) return result;
      const saved = result.notebook;
      if (!target || target.filePath === null) {
        setNotebooks(prev =>
          prev.map(item =>
            item.id === tabId ? { ...item, name: saved.name, filePath: saved.filePath } : item
          )
        );
      } else {
        const newTab: NotebookTab = { id: saved.filePath, name: saved.name, filePath: saved.filePath };
        setNotebooks(prev => [newTab, ...prev.filter(item => item.id !== newTab.id)]);
        setActiveNotebookId(newTab.id);
      }
      return { ok: true };
    },
    [notebookService]
  );

  if (!notebooksReady) {
    return (
      <div className="df-placeholder">
        <div className="df-placeholder__title">正在加载 Notebook</div>
        <div className="df-placeholder__desc">正在读取个人 Notebook 目录…</div>
      </div>
    );
  }

  return (
    <DataExploreView
      selectedDataSourceId={selectedDataSourceId}
      onDataSourceChange={setSelectedDataSourceId}
      notebooks={notebooks}
      activeNotebookId={activeNotebookId}
      onSelectNotebook={selectNotebook}
      onCloseNotebook={closeNotebook}
      onCreateNotebook={createNotebook}
      onSaveNotebook={saveNotebook}
      onSaveNotebookAs={saveNotebookAs}
    />
  );
};
