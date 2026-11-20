/**
 * Java / Scala 工程导入触发器。
 *
 * Java：JDT.LS 的 Maven 导入器（includeNested=false）在旧结构里会把 warehouse/<project>
 * 当成一个 Maven 工程，从而不再下钻导入 spark-app/flink-app 的独立 pom。
 * electron-app 的偏好设置里用 java.import.exclusions 的 `!` 反向规则放行了两个 app，
 * 但运行期新增/切换项目后需要显式让 JDT.LS 重新扫描工作区。
 *
 * Scala：Metals 的 build tool 检测只覆盖工作区根及其直接子目录，而应用工作区根固定为
 * ~/.dataforge，真实工程在 warehouse/<project>/spark-app（4 层深），因此检测不到 build tool，
 * 退化为无 classpath 的 presentation compiler，hover/definition 全部失效。
 *
 * 修复方式是多根工作区：把本项目实际存在的 spark-app / flink-app 作为独立 workspace folder
 * 加入 Theia 工作区（该工作区由目录改为固定的 <root>/.theia/dataforge.code-workspace 文件）。
 * Metals 是单进程多 folder 模型：每个 folder 会建立独立的 ProjectMetalsLspService 和
 * build target，两个 app 可同时工作、互不打断，因此不再需要 metals.customProjectRoot
 * （它是全局单值，多根下反而会造成根冲突，启动时会清掉旧值）。
 *
 * Theia 的 addRoot 要求工作区是 workspace 文件，所以首次启动时先把当前目录工作区保存为
 * 固定文件；重启后（仍以 --root-dir 启动）会从该文件恢复上次的 app folder。
 * 项目切换时只增删受管理的 app folder，保留 ~/.dataforge 作为第一个根，
 * 文件浏览器 / 脚手架 / opencode 仍使用应用自己的 workspaceRoot，不受影响。
 */
import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { CommandRegistry } from '@theia/core/lib/common/command';
import {
  PreferenceProvider,
  PreferenceProviderProvider,
  PreferenceService,
  PreferenceScope,
} from '@theia/core/lib/common/preferences';
import { URI } from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceData, WorkspaceService as TheiaWorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { EditorWidget } from '@theia/editor/lib/browser/editor-widget';

import { DataforgeService } from '../../dataforge-service';

const JAVA_IMPORT_COMMAND = 'java.project.import.command';
const METALS_IMPORT_COMMAND = 'metals.build-import';
/** 仅用于清理旧版本写入的值；多根模式下不再设置 */
const METALS_PROJECT_ROOT_PREFERENCE = 'metals.customProjectRoot';
/** 脚手架生成的 app 目录名，每个目录对应一个独立的 Metals project */
const METALS_APP_DIRS = ['spark-app', 'flink-app'];
/** 固定的多根工作区文件，放在 Theia 工作区配置目录下，不出现在业务文件树里 */
const METALS_WORKSPACE_FILE = '.theia/dataforge.code-workspace';
/** 新 folder 加入后等 Metals 建立 project service 再兜底触发导入 */
const METALS_FOLDER_SETTLE_MS = 2000;
const RETRY_DELAYS_MS = [1500, 3000, 6000, 10000, 20000, 30000];
/** Metals 首次启动要下载 mtags 并连接 Bloop，给更长的等待时间 */
const METALS_RETRY_DELAYS_MS = [2000, 5000, 10000, 15000, 30000, 60000, 60000];

@injectable()
export class LanguageSupportContribution implements FrontendApplicationContribution {
  @inject(DataforgeService)
  protected readonly dataforge: DataforgeService;

  @inject(CommandRegistry)
  protected readonly commands: CommandRegistry;

  @inject(EditorManager)
  protected readonly editors: EditorManager;

  @inject(PreferenceService)
  protected readonly preferences: PreferenceService;

  @inject(PreferenceProviderProvider)
  protected readonly preferenceProviders: PreferenceProviderProvider;

  @inject(FileService)
  protected readonly files: FileService;

  @inject(TheiaWorkspaceService)
  protected readonly theiaWorkspace: TheiaWorkspaceService;

  protected timer: number | undefined;

  protected metalsTimer: number | undefined;
  /** Metals 导入的门控：已成功触发过导入的 app 目录；切换项目时重置 */
  protected metalsImportedRoot: string | null = null;
  /** 当前活动 Scala 文件所属的 app 目录，只用于导入门控，不写入偏好 */
  protected metalsTargetRoot: string | null = null;

  protected rootSyncTimer: number | undefined;
  /** latest-wins：异步探测期间切项目，只应用最后一次结果 */
  protected rootSyncToken = 0;
  protected metalsWorkspaceReady = false;

  onStart(): void {
    this.dataforge.onDidChangeWorkspaceRoot(() => {
      this.scheduleImport(true);
      this.scheduleMetalsRootSync();
    });
    this.editors.onCurrentEditorChanged(editor => {
      if (this.isScalaEditor(editor)) {
        this.onScalaEditor(editor);
      }
    });
    this.scheduleImport(true);
    void this.initializeMetalsWorkspace();
  }

  protected scheduleImport(retry: boolean): void {
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
    const delay = retry ? RETRY_DELAYS_MS[0] : 0;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      this.triggerImport(0);
    }, delay);
  }

  protected triggerImport(attempt: number): void {
    const command = this.commands.getCommand(JAVA_IMPORT_COMMAND);
    if (!command) {
      // root 切换后插件可能还没激活：有限次退避，避免无意义轮询
      if (attempt < RETRY_DELAYS_MS.length) {
        this.timer = window.setTimeout(() => {
          this.timer = undefined;
          this.triggerImport(attempt + 1);
        }, RETRY_DELAYS_MS[attempt]);
      }
      return;
    }
    this.commands.executeCommand(JAVA_IMPORT_COMMAND).catch(error => {
      console.warn('[language-support] java.project.import.command 执行失败', error);
    });
  }

  protected isScalaEditor(editor: EditorWidget | undefined): boolean {
    return editor?.getResourceUri()?.path.ext === '.scala';
  }

  /** 首次启动：把目录工作区固化为 workspace 文件，恢复上次的 app folder，并清掉旧的 customProjectRoot */
  protected async initializeMetalsWorkspace(): Promise<void> {
    try {
      await this.theiaWorkspace.ready;
      const savedRoots = await this.readSavedAppRoots();
      await this.ensureWorkspaceFile();
      const existing: URI[] = [];
      for (const appRoot of savedRoots) {
        if (await this.exists(appRoot)) {
          existing.push(URI.fromFilePath(appRoot));
        }
      }
      if (existing.length) {
        await this.theiaWorkspace.addRoot(existing);
      }
      this.metalsWorkspaceReady = true;
      // 多根模式下工程根由各 folder 自己决定；清掉旧版本遗留的全局值
      window.setTimeout(() => void this.clearLegacyMetalsProjectRoot(), 1000);
      await this.syncMetalsRoots();
    } catch (error) {
      console.warn('[language-support] 初始化 Metals 多根工作区失败', error);
      this.metalsWorkspaceReady = true;
    }
  }

  /** 目录工作区无法直接 addRoot，先保存为固定文件，避免每次启动生成新的 untitled workspace */
  protected async ensureWorkspaceFile(): Promise<void> {
    const target = this.workspaceFileUri();
    if (!target) {
      return;
    }
    const workspace = this.theiaWorkspace.workspace;
    if (workspace?.isFile && workspace.resource.isEqual(target)) {
      return;
    }
    const folder = target.parent;
    if (!(await this.files.exists(folder))) {
      await this.files.createFolder(folder);
    }
    await this.theiaWorkspace.save(target);
    await this.refreshWorkspacePreferenceProvider(target);
  }

  /**
   * Theia 1.77 的 WorkspacePreferenceProvider 只在初始化时创建一次 delegate：目录工作区用
   * FoldersPreferencesProvider，workspace 文件才用 WorkspaceFilePreferenceProvider，之后不监听
   * 工作区类型变化。这里在把目录工作区保存成文件后手动触发重建，否则 Workspace 作用域仍会写到
   * 旧的 folder provider（`setPreference(..., undefined)` 返回 false），表现为
   * "Unable to write to Workspace Settings."，同时 workspace 文件里的 settings 也读不到。
   * Theia 未提供公开的刷新 API，只能调用其内部方法；升级 Theia 后若方法改名会在下面告警。
   */
  protected async refreshWorkspacePreferenceProvider(target: URI): Promise<void> {
    const provider = this.preferenceProviders(PreferenceScope.Workspace) as
      | (PreferenceProvider & {
          ensureDelegateUpToDate?: () => void;
          _delegate?: PreferenceProvider;
        })
      | undefined;
    if (typeof provider?.ensureDelegateUpToDate !== 'function') {
      console.warn(
        '[language-support] WorkspacePreferenceProvider.ensureDelegateUpToDate 不可用，workspace 级配置可能无法写入',
        target.toString()
      );
      return;
    }
    provider.ensureDelegateUpToDate();
    await provider._delegate?.ready;
    const configUri = provider.getConfigUri?.();
    if (!configUri?.isEqual(target)) {
      console.warn(
        '[language-support] workspace 偏好 provider 未切换到 workspace 文件',
        configUri?.toString() ?? '<undefined>',
        target.toString()
      );
    }
  }

  protected workspaceFileUri(): URI | undefined {
    const baseRoot = this.theiaWorkspace.tryGetRoots()[0]?.resource;
    return baseRoot?.resolve(METALS_WORKSPACE_FILE);
  }

  /** 读取上一次保存的 app folder（workspace 文件里的相对路径需要按文件位置还原） */
  protected async readSavedAppRoots(): Promise<string[]> {
    const target = this.workspaceFileUri();
    if (!target || !(await this.files.exists(target))) {
      return [];
    }
    try {
      const stat = await this.files.resolve(target);
      const { value } = await this.files.read(target);
      const data: unknown = JSON.parse(value);
      if (!WorkspaceData.is(data)) {
        return [];
      }
      // transformToAbsolute 返回的是 file:// URI 字符串，这里还原成文件系统路径
      return WorkspaceData.transformToAbsolute(data, stat).folders
        .map(folder => new URI(folder.path).path.toString())
        .filter(path => this.isManagedAppRoot(path));
    } catch (error) {
      console.warn('[language-support] 读取已保存的工作区根失败', error);
      return [];
    }
  }

  /** 打开 Scala 文件时记录目标 app，并在需要时兜底触发一次 Metals 导入 */
  protected onScalaEditor(editor: EditorWidget | undefined): void {
    const appRoot = this.getMetalsProjectRoot(editor?.getResourceUri()?.path.toString());
    if (appRoot && appRoot !== this.metalsTargetRoot) {
      this.metalsTargetRoot = appRoot;
      this.metalsImportedRoot = null;
    }
    this.scheduleMetalsImport();
  }

  /** 从文件路径里取 spark-app / flink-app 目录 */
  protected getMetalsProjectRoot(filePath: string | undefined): string | undefined {
    if (!filePath) {
      return undefined;
    }
    const segments = filePath.split('/');
    for (let i = segments.length - 1; i >= 0; i--) {
      if (METALS_APP_DIRS.indexOf(segments[i]) >= 0) {
        return segments.slice(0, i + 1).join('/');
      }
    }
    return undefined;
  }

  /** 只识别本应用脚手架产生的 app 目录，避免误删用户自己添加的 workspace folder */
  protected isManagedAppRoot(path: string): boolean {
    const normalized = path.endsWith('/') ? path.slice(0, -1) : path;
    const base = normalized.slice(normalized.lastIndexOf('/') + 1);
    return METALS_APP_DIRS.indexOf(base) >= 0;
  }

  protected scheduleMetalsRootSync(): void {
    if (this.rootSyncTimer !== undefined) {
      window.clearTimeout(this.rootSyncTimer);
      this.rootSyncTimer = undefined;
    }
    this.rootSyncTimer = window.setTimeout(() => {
      this.rootSyncTimer = undefined;
      void this.syncMetalsRoots();
    }, 100);
  }

  /** 把 spark-app / flink-app 同步为 workspace folder；项目关闭时只移除受管理的 app folder */
  protected async syncMetalsRoots(): Promise<void> {
    if (!this.metalsWorkspaceReady) {
      return;
    }
    const projectRoot = this.dataforge.projectWorkspaceRoot;
    // 启动后停在项目列表时没有项目根：保留上次恢复的 app folder，等真正打开项目再同步
    if (!projectRoot) {
      return;
    }
    const token = ++this.rootSyncToken;
    const desired = await this.findAppRoots(projectRoot);
    if (token !== this.rootSyncToken) {
      return;
    }
    const roots = this.theiaWorkspace.tryGetRoots();
    const current = roots.map(root => root.resource.path.toString());
    const toRemove = roots
      .filter(root => this.isManagedAppRoot(root.resource.path.toString()) && desired.indexOf(root.resource.path.toString()) < 0)
      .map(root => root.resource);
    const missing = desired
      .filter(path => current.indexOf(path) < 0)
      .map(path => URI.fromFilePath(path));
    try {
      if (toRemove.length) {
        await this.theiaWorkspace.removeRoots(toRemove);
      }
      if (missing.length) {
        await this.theiaWorkspace.addRoot(missing);
      }
    } catch (error) {
      console.warn('[language-support] 同步 Metals workspace folder 失败', error);
    }
    if (token !== this.rootSyncToken) {
      return;
    }
    this.metalsImportedRoot = null;
    if (missing.length && this.isScalaEditor(this.editors.currentEditor)) {
      this.scheduleMetalsImport(METALS_FOLDER_SETTLE_MS);
    }
  }

  /** 当前项目里实际存在（有 pom.xml）的 app 目录 */
  protected async findAppRoots(projectRoot: string | undefined): Promise<string[]> {
    if (!projectRoot) {
      return [];
    }
    const result: string[] = [];
    for (const app of METALS_APP_DIRS) {
      const appRoot = `${projectRoot}/${app}`;
      if (await this.exists(`${appRoot}/pom.xml`)) {
        result.push(appRoot);
      }
    }
    return result;
  }

  /**
   * 旧版本把工程根写进 metals.customProjectRoot（全局单值），多根下会造成根冲突。
   * 只在确有残留值时清理；工作区刚转成文件时偏好提供方还在重绑，这里延迟并容错。
   */
  protected async clearLegacyMetalsProjectRoot(): Promise<void> {
    try {
      const inspection = this.preferences.inspect(METALS_PROJECT_ROOT_PREFERENCE);
      if (!inspection) {
        return;
      }
      if (inspection.workspaceValue !== undefined) {
        await this.preferences.set(METALS_PROJECT_ROOT_PREFERENCE, undefined, PreferenceScope.Workspace);
      }
      if (inspection.globalValue !== undefined) {
        await this.preferences.set(METALS_PROJECT_ROOT_PREFERENCE, undefined, PreferenceScope.User);
      }
    } catch (error) {
      console.debug('[language-support] 清理旧 metals.customProjectRoot 未完成，下次启动会重试', error);
    }
  }

  protected async exists(path: string): Promise<boolean> {
    try {
      return await this.files.exists(URI.fromFilePath(path));
    } catch {
      return false;
    }
  }

  /**
   * 串行化 Metals 导入：Metals 命令只有在语言服务器启动完成后才注册，
   * 启动/项目切换时命令大概率还不存在，需要退避等待。
   */
  protected scheduleMetalsImport(delay = 0): void {
    if (this.metalsTimer !== undefined) {
      window.clearTimeout(this.metalsTimer);
      this.metalsTimer = undefined;
    }
    this.metalsTimer = window.setTimeout(() => {
      this.metalsTimer = undefined;
      this.triggerMetalsImport(0);
    }, delay);
  }

  protected triggerMetalsImport(attempt: number): void {
    const root = this.metalsTargetRoot;
    if (!root || this.metalsImportedRoot === root) {
      return;
    }
    const command = this.commands.getCommand(METALS_IMPORT_COMMAND);
    if (!command) {
      if (attempt < METALS_RETRY_DELAYS_MS.length) {
        this.metalsTimer = window.setTimeout(() => {
          this.metalsTimer = undefined;
          this.triggerMetalsImport(attempt + 1);
        }, METALS_RETRY_DELAYS_MS[attempt]);
      }
      return;
    }
    // 记录本次导入的目标 folder，避免同一 app 内切换 Scala 标签页时重复导入
    this.metalsImportedRoot = root;
    this.commands.executeCommand(METALS_IMPORT_COMMAND).catch(error => {
      this.metalsImportedRoot = null;
      console.warn('[language-support] metals.build-import 执行失败', error);
    });
  }
}
