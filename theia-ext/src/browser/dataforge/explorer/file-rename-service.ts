/**
 * 文件重命名的共享实现：文件树与编辑器标签（原地重命名）都走这里。
 *
 * 重命名不只是 move 一次：已打开的编辑器要跟随到新路径、未保存的修改必须先拦住、
 * 当前工作目录落在被改名的目录里时要同步收敛、底部「执行结果」要留下记录。
 * 因此把这些跨组件的事情收在一个可注入的服务里，避免两处入口各写一份。
 *
 * Java / Scala 包目录改名时还要联动源码：目录下所有文件的 package 声明、
 * 整个 <module>/src 里的 import 语句一起改（见 package-rename.ts）。
 */
import { injectable, inject } from '@theia/core/shared/inversify';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { EditorWidget } from '@theia/editor/lib/browser/editor-widget';
import { URI } from '@theia/core/lib/common/uri';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import { DataforgeService } from '../../dataforge-service';
import { MarkdownDocumentService } from '../editor/markdown-document-service';
import { captureTabPlacement, placementToOptions } from '../editor/editor-tab-placement';
import { createFileOpsAdapter } from './file-service-adapter';
import { FileOpResult, MovePair, isSameOrInside, renameEntry as renameEntryOp, stripPath } from './file-operations';
import {
  PackageDirPair,
  PackageRenamePlan,
  PackageRenamePlanResult,
  isSourceFilePath,
  planPackageMove,
  planPackageRename,
  siblingPackageDirs
} from './package-rename';
import { PackageRefactorFs, PackageRefactorReport, describeRefactorReport, refactorPackageSources } from './package-refactor';

interface EditorRef {
  widget: EditorWidget;
  path: string;
}

/** import 扫描时跳过的目录：构建产物与工具 / 工作区缓存 */
const SKIP_SCAN_DIRS = new Set([
  'target',
  'node_modules',
  '.git',
  '.idea',
  '.gradle',
  'dist',
  'out',
  '.metals',
  '.bloop',
  '.vds',
  '.semspec-cache',
  '.schema-cache',
  '.ontology-cache'
]);

/** 单次包改名最多扫多少个源文件（防御超大仓库把主线程卡住） */
const MAX_SCAN_FILES = 2000;

/** 逐字节比较：判断文本解码后能否原样编码回同样的字节 */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

export interface RenameOptions {
  /**
   * 是否广播文件树刷新。
   * 文件树自己调用时传 false（它会就地重读父目录并定位到新名字），
   * 从编辑器标签改名时传 true（树可能不在前台）。
   */
  notifyTree?: boolean;
}

@injectable()
export class FileRenameService {
  @inject(FileService)
  protected readonly fileService: FileService;

  @inject(EditorManager)
  protected readonly editorManager: EditorManager;

  @inject(ApplicationShell)
  protected readonly shell: ApplicationShell;

  @inject(DataforgeService)
  protected readonly dataforge: DataforgeService;

  @inject(MarkdownDocumentService)
  protected readonly markdownService: MarkdownDocumentService;

  protected root(): string | undefined {
    return this.dataforge.projectWorkspaceRoot ?? this.dataforge.workspaceRoot;
  }

  /** 目标是不是目录（包联动只在目录上生效，文件路径的形态和包目录一样） */
  protected async isDirectory(path: string): Promise<boolean> {
    try {
      const stat = await this.fileService.resolve(URI.fromFilePath(path));
      return stat.isDirectory;
    } catch {
      return false;
    }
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

  /** 目录（或文件）下的所有已打开编辑器，重命名/移动时统一跟随 */
  protected editorsUnder(paths: string[]): EditorRef[] {
    return this.openEditors().filter(editor => paths.some(path => isSameOrInside(editor.path, path)));
  }

  /** 若当前工作目录被改名，把它收敛到新路径，避免 cwd 指向不存在的目录 */
  protected syncWorkspaceRootAfter(from: string, to: string): void {
    const cwd = this.dataforge.workspaceRoot;
    if (!cwd || !isSameOrInside(cwd, from)) {
      return;
    }
    const suffix = stripPath(cwd).slice(stripPath(from).length);
    this.dataforge.setWorkspaceRoot(`${stripPath(to)}${suffix}`);
  }

  /**
   * 重命名一个文件 / 目录（原地重命名的公共入口）。
   *
   * 有未保存修改时直接拒绝：编辑器内容与磁盘上的新名字必须保持一致，
   * 否则关闭再打开会丢掉改动。
   */
  async rename(path: string, newName: string, options: RenameOptions = {}): Promise<FileOpResult> {
    // 包目录改名要先确认新名字是合法包段，否则代码改完也编译不了。
    // 文件路径同样满足「源码根之下」的形态，因此先确认它确实是目录。
    const packagePlan: PackageRenamePlanResult = (await this.isDirectory(path))
      ? planPackageRename(path, newName)
      : { kind: 'not-package' };
    if (packagePlan.kind === 'invalid') {
      return { ok: false, error: packagePlan.error };
    }

    // 包改名时，同模块其它源码根里的同名包（java ⇄ scala、main ⇄ test）也要一起改名，
    // 否则会出现「目录还叫 ods、包里却写着 dwd」的错位。
    const siblingPairs: PackageDirPair[] = packagePlan.kind === 'ok' ? siblingPackageDirs(packagePlan.plan) : [];
    const scopePaths = [path, ...siblingPairs.map(pair => pair.from)];
    const editors = this.uniqueEditors([
      ...this.editorsUnder([path]),
      ...(siblingPairs.length > 0 ? this.editorsUnder(siblingPairs.map(pair => pair.from)) : [])
    ]);
    const dirty = editors.filter(editor => editor.widget.saveable.dirty).map(editor => editor.path);
    for (const docPath of this.markdownService.dirtyPaths()) {
      if (!dirty.includes(docPath) && scopePaths.some(target => isSameOrInside(docPath, target))) {
        dirty.push(docPath);
      }
    }
    if (dirty.length > 0) {
      return { ok: false, error: `以下文件有未保存修改，请先保存或关闭再重命名：${dirty.join('、')}` };
    }

    // 联动改写前先记下所有脏编辑器：这些文件不能直接覆盖
    const dirtyEditors = new Set(
      this.openEditors()
        .filter(editor => editor.widget.saveable.dirty)
        .map(editor => editor.path)
    );

    // 已打开的编辑器不在这里手动关闭 / 重开：FileService.move 会触发 Theia 的文件操作事件，
    // 由 FileSystemFrontendContribution 在原分组、原标签位置重建标签并关闭旧标签
    // （保留分栏与标签顺序；手动「关闭再打开」会因默认落位取主区当前标签条而跳进文件浏览器分组）。
    const result = await renameEntryOp(createFileOpsAdapter(this.fileService), { root: this.root(), path, newName });
    if (!result.ok || !result.path) {
      // 预检失败（同名 / 非法名称）时磁盘与已打开的标签都没有变化
      this.log('WARN', `[explorer] 重命名失败：${result.error ?? '未知原因'}`);
      return result;
    }

    const moves: MovePair[] = [{ from: path, to: result.path }];

    // 包目录改名：目录已经在磁盘上换名，接下来把 package / import 一起改掉
    let report: PackageRefactorReport | undefined;
    let refactorPlan: PackageRenamePlan | undefined;
    if (packagePlan.kind === 'ok') {
      refactorPlan = { ...packagePlan.plan, targetDir: result.path };
      const relocated = await this.relocateSiblingPackages(refactorPlan);
      moves.push(...relocated.moves);
      report = await this.refactorPackage(refactorPlan, dirtyEditors);
      if (relocated.skipped.length > 0) {
        this.log('WARN', `[explorer] 以下同包目录已存在，未合并：${relocated.skipped.join('、')}`);
      }
    }

    await this.markdownService.followMoves(moves);
    for (const move of moves) {
      this.syncWorkspaceRootAfter(move.from, move.to);
    }
    this.log('INFO', `[explorer] 已重命名 ${path} → ${result.path}`);
    if (report && refactorPlan) {
      this.logRefactorReport(refactorPlan, report);
    }
    if (options.notifyTree !== false) {
      // 文件树可能不在前台（从编辑器标签改名），统一广播一次刷新
      this.dataforge.reloadFileTree();
    }
    return { ...result, message: this.describeResult(report) };
  }

  /** 编辑器引用去重（同一个 widget 只处理一次） */
  protected uniqueEditors(list: EditorRef[]): EditorRef[] {
    const seen = new Set<string>();
    const result: EditorRef[] = [];
    for (const editor of list) {
      if (!seen.has(editor.widget.id)) {
        seen.add(editor.widget.id);
        result.push(editor);
      }
    }
    return result;
  }

  /**
   * 同模块其它源码根里的同名包目录：存在就一起改名。
   * 目标已存在（已有同名包）时保守跳过，只记日志，不做合并。
   */
  protected async relocateSiblingPackages(plan: PackageRenamePlan): Promise<{ moves: MovePair[]; skipped: string[] }> {
    const moves: MovePair[] = [];
    const skipped: string[] = [];
    for (const pair of siblingPackageDirs(plan)) {
      try {
        if (!(await this.fileService.exists(URI.fromFilePath(pair.from)))) {
          continue;
        }
        const editors = this.editorsUnder([pair.from]);
        if (editors.some(editor => editor.widget.saveable.dirty)) {
          skipped.push(pair.from);
          continue;
        }
        if (await this.fileService.exists(URI.fromFilePath(pair.to))) {
          skipped.push(pair.from);
          continue;
        }
        // 同目录改名同样由 Theia 的文件操作事件跟随编辑器标签，这里只负责移动磁盘目录
        await this.fileService.move(URI.fromFilePath(pair.from), URI.fromFilePath(pair.to));
        moves.push({ from: pair.from, to: pair.to });
        this.log('INFO', `[explorer] 同包目录同步改名 ${pair.from} → ${pair.to}`);
      } catch (err) {
        skipped.push(pair.from);
        this.log('WARN', `[explorer] 同包目录改名失败 ${pair.from}：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { moves, skipped };
  }

  // ============================== 包改名联动 ==============================

  /**
   * 目录被移动后的包联动（拖拽 / 移动到… 都会走到）。
   *
   * 包目录被拖到另一个包下面时，包名会跟着父路径变：源码里的 package / import
   * 必须一起改。不是包移动（普通目录、或目标不在源码根内）返回 undefined。
   */
  async refactorAfterMove(from: string, to: string): Promise<string | undefined> {
    // 只有目录才谈得上「包移动」：文件路径也满足源码根路径的形态
    if (!(await this.isDirectory(from)) || !(await this.isDirectory(to))) {
      return undefined;
    }
    const plan = planPackageMove(from, to);
    if (!plan) {
      return undefined;
    }
    // 同模块其它源码根里的同名包也要跟着挪，保持「包名 = 目录」一致
    const relocated = await this.relocateSiblingPackages(plan);
    const dirtyEditors = new Set(
      this.openEditors()
        .filter(editor => editor.widget.saveable.dirty)
        .map(editor => stripPath(editor.path))
    );
    const report = await this.refactorPackage(plan, dirtyEditors);
    this.logRefactorReport(plan, report);
    if (relocated.skipped.length > 0) {
      this.log('WARN', `[explorer] 以下同包目录已存在，未合并：${relocated.skipped.join('、')}`);
    }
    return this.describeResult(report);
  }

  /**
   * 包改名联动：真正的改写流程在 package-refactor.ts（可用真实目录单测），
   * 这里只提供 Theia FileService 的适配，并在写盘后刷新已打开的标签。
   */
  protected async refactorPackage(plan: PackageRenamePlan, dirtyEditors: Set<string>): Promise<PackageRefactorReport> {
    const report = await refactorPackageSources(this.packageRefactorFs(), plan, dirtyEditors);
    // 改完的磁盘内容要立刻反映到已打开的标签上（有未保存修改的已在流程里被跳过）
    await this.refreshEditors(report.changed);
    return report;
  }

  /** 把 Theia FileService 适配成 package-refactor 需要的最小接口 */
  protected packageRefactorFs(): PackageRefactorFs {
    return {
      listSourceFiles: root => this.collectSourceFiles(root),
      readText: path => this.readText(path),
      writeText: async (path, content) => {
        await this.fileService.writeFile(URI.fromFilePath(path), BinaryBuffer.fromString(content));
      }
    };
  }

  /** 递归收集源文件（跳过构建产物与工具缓存目录，并对总量设上限） */
  protected async collectSourceFiles(root: string, limit = MAX_SCAN_FILES): Promise<{ files: string[]; truncated: boolean }> {
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      if (files.length >= limit) {
        return;
      }
      let stat;
      try {
        stat = await this.fileService.resolve(URI.fromFilePath(dir));
      } catch {
        return;
      }
      for (const child of stat.children ?? []) {
        if (files.length >= limit) {
          return;
        }
        if (child.isDirectory) {
          if (!SKIP_SCAN_DIRS.has(child.name)) {
            await walk(child.resource.path.toString());
          }
          continue;
        }
        if (isSourceFilePath(child.name)) {
          files.push(child.resource.path.toString());
        }
      }
    };
    await walk(stripPath(root));
    return { files, truncated: files.length >= limit };
  }

  /**
   * 读文本：UTF-8 往返校验，GBK 等编码的源码解码后无法原样编回，
   * 这里返回 undefined 让调用方跳过，避免写坏文件。
   */
  protected async readText(path: string): Promise<string | undefined> {
    const original = (await this.fileService.readFile(URI.fromFilePath(path))).value;
    const text = original.toString();
    const roundTrip = BinaryBuffer.fromString(text);
    if (roundTrip.byteLength !== original.byteLength || !sameBytes(roundTrip.buffer, original.buffer)) {
      return undefined;
    }
    return text;
  }

  /** 磁盘内容已变化的标签：关掉再按原分组位置打开，避免编辑器里还是旧的 package / import */
  protected async refreshEditors(paths: string[]): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    const changed = new Set(paths.map(stripPath));
    const targets = this.openEditors().filter(editor => changed.has(stripPath(editor.path)) && !editor.widget.isDisposed);
    for (const editor of targets) {
      if (editor.widget.saveable.dirty) {
        continue;
      }
      const placement = captureTabPlacement(this.shell, editor.widget);
      await Promise.resolve(editor.widget.close() as unknown);
      try {
        const widgetOptions = placementToOptions(placement);
        await this.editorManager.open(URI.fromFilePath(editor.path), {
          mode: 'activate',
          ...(widgetOptions ? { widgetOptions } : {})
        });
      } catch (err) {
        this.log('WARN', `[explorer] 刷新 ${editor.path} 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  protected describeResult(report: PackageRefactorReport | undefined): string | undefined {
    return report ? describeRefactorReport(report, MAX_SCAN_FILES) : undefined;
  }

  protected logRefactorReport(plan: PackageRenamePlan, report: PackageRefactorReport): void {
    this.log(
      report.failed.length > 0 ? 'WARN' : 'OK',
      `[explorer] 包 ${plan.oldPackage} → ${plan.newPackage}：更新 ${report.updated} 个源文件` +
        (report.skipped.length > 0 ? `，跳过 ${report.skipped.length} 个（有未保存修改或非 UTF-8）` : '') +
        (report.failed.length > 0 ? `，失败 ${report.failed.length} 个` : '')
    );
    for (const failure of report.failed.slice(0, 5)) {
      this.log('ERROR', `[explorer] 包改名联动失败：${failure}`);
    }
  }

  protected log(level: 'INFO' | 'WARN' | 'ERROR' | 'OK', text: string): void {
    this.dataforge.appendLog({
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      level,
      text
    });
  }
}
