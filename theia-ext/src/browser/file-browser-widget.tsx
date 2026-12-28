import * as React from '@theia/core/shared/react';
import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import type { Widget } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';
import { URI } from '@theia/core/lib/common/uri';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import { MessageService } from '@theia/core/lib/common/message-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { EditorWidget } from '@theia/editor/lib/browser/editor-widget';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { DataforgeService } from './dataforge-service';
import { FILE_BROWSER_WIDGET_ID } from './widget-ids';
import { FileBrowserView, FsNode, DroppedItem } from './views/file-browser-view';
import {
  FileOpResult,
  checkInsideRoot,
  copyEntries as copyEntriesOp,
  createEntry as createEntryOp,
  deleteEntries as deleteEntriesOp,
  importFromPath as importFromPathOp,
  isSameOrInside,
  moveEntries as moveEntriesOp,
  nameOf,
  stripPath,
  uniqueDest
} from './dataforge/explorer/file-operations';
import { createFileOpsAdapter } from './dataforge/explorer/file-service-adapter';
import { FileRenameService } from './dataforge/explorer/file-rename-service';
import { isHiddenEntry } from './dataforge/explorer/tree-visibility';
import { createPackage as createPackageOp, SourceLanguage } from './dataforge/explorer/package-creation';
import { CompileActionsService } from './dataforge/compile/compile-actions-service';
import { AssetsProposalService } from './dataforge/assets/assets-proposal-service';
import { ProjectInfo } from './dataforge/types/project';
import { ScheduleSubmitService } from './dataforge/schedule/schedule-submit-service';
import { isMarkdownDocument } from './dataforge/editor/markdown-path';
import { isMarkdownDocumentWidgetId } from './dataforge/editor/markdown-document-ids';
import { MarkdownDocumentService } from './dataforge/editor/markdown-document-service';
import { loadDeliveryMapFromStore, type DeliveryMapView } from './dataforge/services/delivery-map';
import { DeliveryMapDialog } from './views/delivery-map-dialog';
import { FILES_RESTORED_EVENT } from './dataforge/agent/rollback-summary';

/** 兼容文件内既有命名 */
const stripSlash = stripPath;

const now = (): string => new Date().toLocaleTimeString('zh-CN', { hour12: false });

/** 单次拖入总量上限：5 GB */
const MAX_IMPORT_TOTAL_BYTES = 5 * 1024 * 1024 * 1024;
/** 单次拖入条目上限（含目录内文件） */
const MAX_IMPORT_ENTRIES = 5000;
/** 浏览器端（无真实路径）单文件上限：200 MB，避免一次读入内存过大 */
const MAX_BROWSER_FILE_BYTES = 200 * 1024 * 1024;

interface ElectronCore {
  getPathForFile?: (file: File) => string;
}

interface DuResult {
  bytes: number;
  files: number;
  truncated: boolean;
}

interface EditorRef {
  widget: EditorWidget;
  path: string;
}

/** 文件浏览器：展示真实文件系统目录树，点击文件用 Theia 编辑器打开 */
@injectable()
export class FileBrowserWidget extends ReactWidget {
  static readonly ID = FILE_BROWSER_WIDGET_ID;

  @inject(DataforgeService)
  protected readonly service: DataforgeService;

  @inject(FileService)
  protected readonly fileService: FileService;

  @inject(EditorManager)
  protected readonly editorManager: EditorManager;

  @inject(ApplicationShell)
  protected readonly shell: ApplicationShell;

  @inject(ScheduleSubmitService)
  protected readonly scheduleService: ScheduleSubmitService;

  @inject(CompileActionsService)
  protected readonly compileService: CompileActionsService;

  @inject(AssetsProposalService)
  protected readonly assetsService: AssetsProposalService;

  @inject(FileRenameService)
  protected readonly renameService: FileRenameService;

  @inject(MarkdownDocumentService)
  protected readonly markdownService: MarkdownDocumentService;

  @inject(MessageService)
  protected readonly messages: MessageService;

  protected project: ProjectInfo | undefined;

  /** 交付映射弹层状态：只读，数据来自 req-doc/handoff.json v2 */
  protected deliveryMap: { open: false } | { open: true; loading: boolean; view?: DeliveryMapView; error?: string } = { open: false };

  /** 工作页 header 刷新按钮触发的重新加载序号 */
  protected reloadSeq = 0;

  constructor() {
    super();
    this.id = FileBrowserWidget.ID;
    this.title.label = '文件浏览器';
    this.title.caption = '项目文件浏览器';
    this.title.iconClass = codicon('files');
    this.title.closable = false;
    this.addClass('df-widget');
    this.addClass('df-widget--explorer');
  }

  @postConstruct()
  protected init(): void {
    this.toDispose.push(
      this.service.onDidChangeProject(project => {
        this.project = project;
        this.update();
      })
    );
    this.toDispose.push(
      this.service.onDidRequestTreeReload(() => {
        this.reloadSeq += 1;
        this.update();
      })
    );
    // 回滚恢复磁盘文件后刷新文件树
    const onFilesRestored = (): void => {
      this.reloadSeq += 1;
      this.update();
    };
    window.addEventListener(FILES_RESTORED_EVENT, onFilesRestored);
    this.toDispose.push({ dispose: () => window.removeEventListener(FILES_RESTORED_EVENT, onFilesRestored) });
    this.toDispose.push(this.service.onDidChangeWorkspaceRoot(() => this.update()));
    this.project = this.service.selectedProject;
    this.update();
  }

  /**
   * 树中打开目录 → 工作目录跟随。
   * 只允许在项目根内切换：越界（含 ../、绝对路径穿越）时写入日志说明，不静默忽略。
   */
  protected openDir = (path: string): void => {
    const root = this.service.projectWorkspaceRoot;
    const target = path.replace(/[/\\]+$/, '');
    if (!root) {
      return;
    }
    const base = root.replace(/[/\\]+$/, '');
    if (target !== base && !target.startsWith(`${base}/`)) {
      this.service.appendLog({
        time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        level: 'WARN',
        text: `[workspace] 拒绝切换工作目录：${path} 不在项目根 ${root} 下`
      });
      return;
    }
    this.service.setWorkspaceRoot(target);
  };

  /** 右键节点 → 单任务（文件）/ 批量（文件夹）提交调度 */
  protected submitSchedule = (node: FsNode): void => {
    void this.scheduleService.open(node.type === 'folder' ? 'folder' : 'file', node.path);
  };

  /** 通过 Theia FileService 读取真实目录（屏蔽语言服务 / 工作区缓存 / .git / .gitignore / sandbox / 旧版 etl 等内部条目） */
  protected readDir = async (path: string): Promise<FsNode[]> => {
    const uri = URI.fromFilePath(path);
    const root = this.root();
    const normalize = (value: string): string => stripSlash(value).replace(/\\/g, '/').toLowerCase();
    const atRoot = !!root && normalize(path) === normalize(root);
    // 项目根目录被外部删除后刷新：自动重建，避免停在 "Unable to resolve nonexistent file"
    if (atRoot && !(await this.fileService.exists(uri))) {
      try {
        await this.fileService.createFolder(uri, { fromUserGesture: false });
      } catch {
        // 创建失败继续走常规读取，由下方 resolve 抛出可读错误
      }
    }
    const stat = await this.fileService.resolve(uri);
    const children = stat.children ?? [];
    return children
      .filter(child => !isHiddenEntry(child.name, child.isDirectory, atRoot))
      .map(
        child =>
          ({
            name: child.name,
            path: child.resource.path.toString(),
            type: child.isDirectory ? 'folder' : 'file'
          }) as FsNode
      )
      .sort((a, b) => {
        if (a.type !== b.type) {
          return a.type === 'folder' ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });
  };

  /**
   * 点击文件：Markdown 走专用的文档视图（默认效果预览，可在同一标签内切到编辑），
   * 其余文件用 Theia 原生编辑器（Monaco）打开，LSP 能力随语言服务生效。
   */
  protected openFile = (path: string): void => {
    if (isMarkdownDocument(path)) {
      void this.markdownService.open(path, 'preview').catch(err => {
        this.log('ERROR', `[explorer] 打开 Markdown 文档失败：${err instanceof Error ? err.message : String(err)}`);
        this.messages.error('打开 Markdown 文档失败，详见「执行结果」面板');
      });
      return;
    }
    const uri = URI.fromFilePath(path);
    const groupHost = this.documentGroupHost();
    if (!groupHost) {
      // 主区当前只有文件浏览器：分栏到右侧打开，目录树保持可见
      void this.editorManager.open(uri, { mode: 'activate', widgetOptions: { mode: 'split-right' } });
      return;
    }
    // Markdown 文档与编辑器同组共存：无论当前焦点在目录树还是文档标签上，
    // 都作为同组标签打开，不再因为已有文档分组而额外分栏（避免把已加宽的文档挤成窄列）
    void this.editorManager.open(uri, {
      mode: 'activate',
      widgetOptions: { area: 'main', ref: groupHost, mode: 'tab-after' }
    });
  };

  /** 已有编辑器 / Markdown 文档所在分组的宿主 widget，用于把新文件并成同组标签 */
  protected documentGroupHost(): Widget | undefined {
    const current = this.shell.currentWidget;
    const editors = this.editorManager.all;
    if (current && (isMarkdownDocumentWidgetId(current.id) || editors.includes(current as never))) {
      return current;
    }
    const currentEditor = this.editorManager.currentEditor;
    if (currentEditor?.isAttached) {
      return currentEditor;
    }
    const attachedEditor = editors.find(editor => editor.isAttached);
    if (attachedEditor) {
      return attachedEditor;
    }
    return this.markdownService.attachedWidget();
  }

  // ============================== 文件操作 ==============================

  protected root(): string | undefined {
    return this.service.projectWorkspaceRoot ?? this.service.workspaceRoot;
  }

  protected openDeliveryMap = (): void => {
    this.deliveryMap = { open: true, loading: true };
    this.update();
    void this.loadDeliveryMap();
  };

  protected loadDeliveryMap = async (): Promise<void> => {
    const projectRoot = this.root();
    if (!projectRoot) {
      this.deliveryMap = { open: true, loading: false, error: '尚未解析出项目工作区，无法定位交付映射。' };
      this.update();
      return;
    }
    try {
      // 中间产物只存 SQLite：走控制端口后端读取，不再用 FileService 读 handoff/delivery-map 文件。
      const view = await loadDeliveryMapFromStore({
        projectRoot,
        projectCode: this.project?.code
      });
      this.deliveryMap = { open: true, loading: false, view };
    } catch (error) {
      this.deliveryMap = {
        open: true,
        loading: false,
        error: `读取交付映射失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
    this.update();
  };

  protected closeDeliveryMap = (): void => {
    this.deliveryMap = { open: false };
    this.update();
  };

  protected log(level: 'INFO' | 'WARN' | 'ERROR' | 'OK', text: string): void {
    this.service.appendLog({ time: now(), level, text });
  }

  protected openEditors(): EditorRef[] {
    const result: EditorRef[] = [];
    for (const widget of this.editorManager.all) {
      const uri = widget.getResourceUri();
      if (uri) {
        result.push({ widget, path: uri.path.toString() });
      }
    }
    return result;
  }

  protected editorsUnder(paths: string[]): EditorRef[] {
    return this.openEditors().filter(editor => paths.some(path => isSameOrInside(editor.path, path)));
  }

  /** 删除/移动前检查未保存修改：脏编辑器与脏 Markdown 文档都拒绝操作，避免磁盘与编辑器内容互相覆盖 */
  protected dirtyUnder(paths: string[]): string[] {
    const dirty = this.editorsUnder(paths)
      .filter(editor => editor.widget.saveable.dirty)
      .map(editor => editor.path);
    for (const path of this.markdownService.dirtyPaths()) {
      if (!dirty.includes(path) && paths.some(target => isSameOrInside(path, target))) {
        dirty.push(path);
      }
    }
    return dirty;
  }

  protected closeEditors(editors: EditorRef[]): void {
    for (const editor of editors) {
      editor.widget.close();
    }
  }

  protected async reopenEditors(editors: EditorRef[]): Promise<void> {
    for (const editor of editors) {
      try {
        await this.editorManager.open(URI.fromFilePath(editor.path), { mode: 'activate' });
      } catch {
        // 原路径已不可打开时忽略：文件本身未发生移动
      }
    }
  }

  /** 移动/重命名后把已打开的编辑器标签跟随到新路径 */
  protected async reopenMoved(editors: EditorRef[], moves: { from: string; to: string }[]): Promise<void> {
    for (const editor of editors) {
      const hit = moves.find(move => isSameOrInside(editor.path, move.from));
      if (!hit) {
        continue;
      }
      const suffix = stripSlash(editor.path).slice(stripSlash(hit.from).length);
      const nextPath = `${stripSlash(hit.to)}${suffix}`;
      try {
        await this.editorManager.open(URI.fromFilePath(nextPath), { mode: 'activate' });
      } catch (err) {
        this.log('WARN', `[explorer] 重新打开 ${nextPath} 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** 若当前工作目录被移动/删除，把它收敛回项目根或新路径，避免 cwd 指向不存在的目录 */
  protected syncWorkspaceRootAfter(moves: { from: string; to: string }[]): void {
    const cwd = this.service.workspaceRoot;
    const root = this.root();
    if (!cwd || !root) {
      return;
    }
    for (const move of moves) {
      if (isSameOrInside(cwd, move.from)) {
        const suffix = stripSlash(cwd).slice(stripSlash(move.from).length);
        this.service.setWorkspaceRoot(`${stripSlash(move.to)}${suffix}`);
        return;
      }
    }
  }

  /** 把 Theia FileService 适配给纯逻辑层；文件操作/拖入都走这一份实现，便于单测覆盖 */
  protected ops(): ReturnType<typeof createFileOpsAdapter> {
    return createFileOpsAdapter(this.fileService, path => this.measureDir(path));
  }

  protected async createEntry(parentDir: string, name: string, kind: 'file' | 'folder'): Promise<FileOpResult> {
    const result = await createEntryOp(this.ops(), { root: this.root(), parentDir, name, kind });
    if (result.ok && result.path) {
      this.log('INFO', `[explorer] 已创建${kind === 'file' ? '文件' : '文件夹'} ${result.path}`);
      // 新建后在文件浏览器中定位（树里展开并选中），不抢占编辑器标签
    }
    return result;
  }

  /** 右键 → 新建 Java / Scala 包：按源码根 + 当前包前缀解析出目标目录 */
  protected async createPackage(parentDir: string, language: SourceLanguage, packageName: string): Promise<FileOpResult> {
    const result = await createPackageOp(this.ops(), {
      rootPath: this.root() ?? '',
      anchorDir: parentDir,
      language,
      input: packageName
    });
    if (result.ok) {
      this.log('INFO', `[explorer] ${result.message ?? `已创建包 ${result.packageName}`}（${result.path}）`);
    } else {
      this.log('WARN', `[explorer] 新建包失败：${result.error ?? '未知原因'}`);
    }
    return result;
  }

  /** 右键 → 编译程序：与编辑器右键菜单走同一份编译动作 */
  protected compileFile = (node: FsNode): void => {
    void this.compileService.compile(node.path);
  };

  /** 重命名：跨组件的完整流程（脏编辑器拦截 / 标签跟随 / cwd 收敛）都在 FileRenameService 里 */
  protected async renameEntry(path: string, newName: string): Promise<FileOpResult> {
    // 文件树自己会重读父目录并定位新名字，不需要再广播一次全量刷新
    return this.renameService.rename(path, newName, { notifyTree: false });
  }

  protected async deleteEntries(paths: string[]): Promise<FileOpResult> {
    const dirty = this.dirtyUnder(paths);
    if (dirty.length > 0) {
      return { ok: false, error: `以下文件有未保存修改，请先保存或关闭再删除：${dirty.join('、')}` };
    }
    const editors = this.editorsUnder(paths);
    this.closeEditors(editors);
    // Markdown 文档视图同样按路径关闭：留着会让标签指向已删除的文件
    this.markdownService.closeUnder(paths);
    const root = this.root();
    const result = await deleteEntriesOp(this.ops(), { root, paths });
    if (!result.ok) {
      this.log('ERROR', `[explorer] 删除失败：${result.error ?? '未知原因'}`);
    } else {
      paths.forEach(path => this.log('INFO', `[explorer] 已删除 ${path}`));
    }
    this.syncWorkspaceRootAfter(paths.map(path => ({ from: path, to: root ?? path })));
    return result;
  }

  protected async moveEntries(paths: string[], targetDir: string): Promise<FileOpResult> {
    const dirty = this.dirtyUnder(paths);
    if (dirty.length > 0) {
      return { ok: false, error: `以下文件有未保存修改，请先保存或关闭再移动：${dirty.join('、')}` };
    }
    const editors = this.editorsUnder(paths);
    this.closeEditors(editors);
    const result = await moveEntriesOp(this.ops(), { root: this.root(), paths, targetDir });
    const moves = result.moves ?? [];
    if (!result.ok && moves.length === 0) {
      // 预检失败（同名冲突 / 目标非法）时没有发生移动，把标签原样恢复
      await this.reopenEditors(editors);
      return result;
    }
    // 包目录被挪到别的包下面时，包名会跟着变：先把 package / import 同步掉再打开标签
    const refactorNotes: string[] = [];
    for (const move of moves) {
      try {
        const note = await this.renameService.refactorAfterMove(move.from, move.to);
        if (note) {
          refactorNotes.push(note);
        }
      } catch (err) {
        this.log('ERROR', `[explorer] 包移动联动失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await this.reopenMoved(editors, moves);
    await this.markdownService.followMoves(moves);
    this.syncWorkspaceRootAfter(moves);
    if (result.ok) {
      moves.forEach(move => this.log('INFO', `[explorer] 已移动 ${move.from} → ${move.to}`));
    } else {
      this.log('ERROR', `[explorer] 移动失败：${result.error ?? '未知原因'}`);
    }
    if (refactorNotes.length > 0) {
      result.message = [`已移动 ${moves.length} 项`, ...refactorNotes].join('；');
    }
    return result;
  }

  protected async copyEntries(paths: string[], targetDir: string): Promise<FileOpResult> {
    const result = await copyEntriesOp(this.ops(), { root: this.root(), paths, targetDir });
    if (result.ok) {
      paths.forEach(path => this.log('INFO', `[explorer] 已复制 ${path} → ${targetDir}`));
      if (result.message) {
        this.log('WARN', `[explorer] ${result.message}`);
      }
    } else {
      this.log('ERROR', `[explorer] 复制失败：${result.error ?? '未知原因'}`);
    }
    return result;
  }

  // ============================== 系统拖入 ==============================

  protected electronCore(): ElectronCore | undefined {
    return (window as unknown as { electronTheiaCore?: ElectronCore }).electronTheiaCore;
  }

  protected async measureDir(path: string): Promise<DuResult> {
    const bridge = (window as unknown as { dataforge?: { fs?: (op: string, args: Record<string, unknown>) => Promise<unknown> } })
      .dataforge;
    if (typeof bridge?.fs !== 'function') {
      return { bytes: 0, files: 0, truncated: false };
    }
    try {
      return (await bridge.fs('du', { path, maxEntries: MAX_IMPORT_ENTRIES })) as DuResult;
    } catch {
      return { bytes: 0, files: 0, truncated: false };
    }
  }

  /** 拖入的外部真实路径：目录判定、重名改名、大小/条目限制都在纯逻辑层完成 */
  protected importFromPath(sourcePath: string, targetDir: string): Promise<FileOpResult> {
    return importFromPathOp(this.ops(), { root: this.root(), sourcePath, targetDir });
  }

  protected entryFile(entry: FileSystemFileEntry): Promise<File> {
    return new Promise((resolve, reject) => entry.file(resolve, reject));
  }

  protected readDirectoryEntries(entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
    return new Promise((resolve, reject) => {
      const reader = entry.createReader();
      const all: FileSystemEntry[] = [];
      const readBatch = (): void => {
        reader.readEntries(batch => {
          if (batch.length === 0) {
            resolve(all);
            return;
          }
          all.push(...batch);
          readBatch();
        }, reject);
      };
      readBatch();
    });
  }

  /** 浏览器端（无真实路径）：按 webkitGetAsEntry 的目录结构逐文件读取并落盘 */
  protected async importBrowserEntry(
    entry: FileSystemEntry,
    targetDir: string,
    limits: { bytes: number; files: number }
  ): Promise<string[]> {
    const name = entry.name || '未命名';
    if (entry.isDirectory) {
      const dirPath = await uniqueDest(this.ops(), targetDir, name, true);
      await this.fileService.createFolder(URI.fromFilePath(dirPath));
      const children = await this.readDirectoryEntries(entry as FileSystemDirectoryEntry);
      const created: string[] = [];
      for (const child of children) {
        created.push(...(await this.importBrowserEntry(child, dirPath, limits)));
      }
      return created;
    }
    if (!entry.isFile) {
      return [];
    }
    const file = await this.entryFile(entry as FileSystemFileEntry);
    if (file.size > MAX_BROWSER_FILE_BYTES) {
      throw new Error(`${file.name} 超过浏览器端 ${Math.round(MAX_BROWSER_FILE_BYTES / 1024 / 1024)} MB 单文件上限，请在桌面端拖入`);
    }
    limits.bytes += file.size;
    limits.files += 1;
    if (limits.bytes > MAX_IMPORT_TOTAL_BYTES || limits.files > MAX_IMPORT_ENTRIES) {
      throw new Error(`本次导入超过 ${MAX_IMPORT_ENTRIES} 个文件或 ${Math.round(MAX_IMPORT_TOTAL_BYTES / 1024 / 1024 / 1024)} GB 上限`);
    }
    const dest = await uniqueDest(this.ops(), targetDir, name, false);
    const bytes = new Uint8Array(await file.arrayBuffer());
    await this.fileService.writeFile(URI.fromFilePath(dest), BinaryBuffer.wrap(bytes));
    return [nameOf(dest)];
  }

  protected importDropped = async (items: DroppedItem[], targetDir: string): Promise<FileOpResult> => {
    const invalid = checkInsideRoot(this.root(), targetDir);
    if (invalid) {
      return { ok: false, error: invalid };
    }
    if (!(await this.fileService.exists(URI.fromFilePath(targetDir)))) {
      return { ok: false, error: `目标目录不存在：${targetDir}` };
    }
    const core = this.electronCore();
    const electron = typeof core?.getPathForFile === 'function';
    const names: string[] = [];
    const renamedNames: string[] = [];
    const errors: string[] = [];
    const limits = { bytes: 0, files: 0 };

    for (const item of items) {
      try {
        if (electron) {
          const sourcePath = core!.getPathForFile!(item.file);
          if (!sourcePath) {
            errors.push(`${item.file.name}：无法从系统拖拽事件中获取真实路径`);
            continue;
          }
          const result = await this.importFromPath(sourcePath, targetDir);
          if (result.ok && result.path) {
            names.push(nameOf(result.path));
            if (result.renamedTo) {
              renamedNames.push(`${item.file.name} → ${result.renamedTo}`);
            }
          } else {
            errors.push(`${item.file.name}：${result.error ?? '导入失败'}`);
          }
        } else if (item.dirEntry) {
          names.push(...(await this.importBrowserEntry(item.dirEntry, targetDir, limits)));
        } else if (item.file.size > MAX_BROWSER_FILE_BYTES) {
          errors.push(`${item.file.name} 超过浏览器端 ${Math.round(MAX_BROWSER_FILE_BYTES / 1024 / 1024)} MB 单文件上限，请在桌面端拖入`);
        } else {
          const dest = await uniqueDest(this.ops(), targetDir, item.file.name, false);
          const bytes = new Uint8Array(await item.file.arrayBuffer());
          await this.fileService.writeFile(URI.fromFilePath(dest), BinaryBuffer.wrap(bytes));
          names.push(nameOf(dest));
        }
      } catch (err) {
        errors.push(`${item.file.name}：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (names.length === 0) {
      const message = errors.length > 0 ? errors.join('；') : '没有可导入的文件';
      this.messages.error(`导入失败：${message}`);
      this.log('ERROR', `[explorer] 拖入 ${targetDir} 失败：${message}`);
      return { ok: false, error: message };
    }
    const summary =
      `已导入 ${names.length} 项到 ${nameOf(targetDir) || targetDir}` +
      (renamedNames.length > 0 ? `（同名自动改名：${renamedNames.slice(0, 5).join('、')}${renamedNames.length > 5 ? ' 等' : ''}）` : '') +
      (errors.length > 0 ? `；${errors.length} 项失败：${errors.slice(0, 3).join('；')}` : '');
    this.messages.info(summary);
    this.log(errors.length > 0 ? 'WARN' : 'OK', `[explorer] ${summary}`);
    return { ok: true, message: summary };
  };

  protected onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg);
    trace('widget.attach', { widgetId: this.id });
  }

  protected onBeforeDetach(msg: Message): void {
    trace('widget.detach', { widgetId: this.id });
    super.onBeforeDetach(msg);
  }

  protected render(): React.ReactNode {
    if (!this.project) {
      return (
        <div className="df-placeholder">
          <div className="df-placeholder__desc">尚未选择项目</div>
        </div>
      );
    }
    // 树根固定为项目根；工作目录（cwd）由树中打开的目录驱动
    const projectRoot = this.service.projectWorkspaceRoot ?? this.service.workspaceRoot;
    if (!projectRoot) {
      return (
        <div className="df-placeholder">
          <div className="df-placeholder__desc">正在准备项目目录…</div>
        </div>
      );
    }
    const currentDir = this.service.workspaceRoot ?? projectRoot;
    const deliveryMap = this.deliveryMap;
    return (
      <>
        <FileBrowserView
          key={`${this.project.id}::${projectRoot}`}
          rootPath={projectRoot}
          currentDir={currentDir}
          reloadSeq={this.reloadSeq}
          readDir={this.readDir}
          onOpenFile={this.openFile}
          onOpenDir={this.openDir}
          onSubmitSchedule={this.submitSchedule}
          onCompile={this.compileFile}
          onPreviewAssets={node => this.assetsService.preview(node.path)}
          onSubmitAssets={node => this.assetsService.submit(node.path)}
          onOpenDeliveryMap={this.openDeliveryMap}
          onCreateEntry={(parentDir, name, kind) => this.createEntry(parentDir, name, kind)}
          onCreatePackage={(parentDir, language, name) => this.createPackage(parentDir, language, name)}
          onRenameEntry={(path, newName) => this.renameEntry(path, newName)}
          onDeleteEntries={paths => this.deleteEntries(paths)}
          onMoveEntries={(paths, targetDir) => this.moveEntries(paths, targetDir)}
          onCopyEntries={(paths, targetDir) => this.copyEntries(paths, targetDir)}
          onImportDrop={this.importDropped}
        />
        {deliveryMap.open && (
          <DeliveryMapDialog
            view={deliveryMap.view}
            loading={deliveryMap.loading}
            error={deliveryMap.error}
            onClose={this.closeDeliveryMap}
            onReload={() => void this.loadDeliveryMap()}
          />
        )}
      </>
    );
  }
}
