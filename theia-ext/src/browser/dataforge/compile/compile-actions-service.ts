/**
 * 「编译程序」动作：编辑器右键菜单与文件浏览器右键菜单共用。
 *
 * 走 Theia 后端的真实 Maven 编译服务（/compile/java-scala/stream），
 * 源码优先取自已打开的编辑器（含未保存的修改），没有打开的编辑器时读磁盘。
 * 编译输出实时推到底部「执行结果」面板（不用弹窗）：用户点完马上能看到 Maven 在跑什么，
 * 结束后同一块区域显示成功 / 失败、耗时、主类与产物 jar 路径。
 */
import { injectable, inject } from '@theia/core/shared/inversify';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { URI } from '@theia/core/lib/common/uri';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { MessageService } from '@theia/core/lib/common/message-service';
import { DataforgeService } from '../../dataforge-service';
import { compileJavaScalaStream } from '../schedule/compile-client';
import { buildFrameworkOf, normalizeRelativePath } from '../services/projectLayout';
import { extractSourcePackage } from '../schedule/spark-jar';
import { sourceRootOf, switchSourceLanguage } from '../explorer/package-creation';

/** 只有 Java / Scala 源码可编译 */
export function compileLanguageOf(path: string): 'java' | 'scala' | undefined {
    const ext = path.includes('.') ? path.split('.').pop()!.toLowerCase() : '';
    if (ext === 'java' || ext === 'scala') {
        return ext;
    }
    return undefined;
}

export function isCompilableSource(path: string): boolean {
    return compileLanguageOf(path) !== undefined;
}

const asMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

@injectable()
export class CompileActionsService {

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(EditorManager)
    protected readonly editorManager: EditorManager;

    @inject(MessageService)
    protected readonly messages: MessageService;

    @inject(DataforgeService)
    protected readonly dataforge: DataforgeService;

    /** 正在编译的文件：Maven 构建耗时且共享同一块「执行结果」区域，同一时刻只跑一个编译 */
    protected readonly compiling = new Set<string>();

    /** 编译指定文件：文件浏览器右键与编辑器右键都调用这里 */
    async compile(path: string): Promise<void> {
        if (this.compiling.size > 0) {
            await this.messages.info('已有编译任务正在进行，请等待完成');
            return;
        }
        this.compiling.add(path);
        try {
            await this.runCompile(path);
        } finally {
            this.compiling.delete(path);
        }
    }

    protected async runCompile(path: string): Promise<void> {
        const language = compileLanguageOf(path);
        if (!language) {
            await this.messages.warn('只有 Java / Scala 源文件可以编译');
            return;
        }
        const root = this.dataforge.projectWorkspaceRoot ?? this.dataforge.workspaceRoot;
        if (!root) {
            await this.messages.warn('尚未打开项目，无法编译');
            return;
        }
        const fileName = path.split('/').pop() ?? path;
        let content: string;
        try {
            content = await this.sourceOf(path);
        } catch (error) {
            const message = asMessage(error);
            this.log('ERROR', `[compile] 读取 ${fileName} 失败：${message}`);
            await this.messages.error(`读取 ${fileName} 失败：${message}`);
            return;
        }
        if (!content.trim()) {
            await this.messages.warn(`${fileName} 内容为空，无法编译`);
            return;
        }

        // 先把「执行结果」面板拉出来再开始编译：点完菜单立刻能看到编译在跑
        try {
            await this.dataforge.revealOutput();
        } catch {
            // 面板打不开不影响编译；结论仍会写入开发日志
        }
        this.dataforge.startOutputTask(`编译 ${fileName}`);
        this.log('INFO', `[compile] 开始编译 ${fileName}`);
        const startedAt = Date.now();

        try {
            // 源码根取 <app>/src/main/<java|scala>：项目内 import 按包名相对源码根解析，
            // 同时把同级另一种语言的源码根作为附加根，跨语言引用也能找到
            const sourceRoot = sourceRootOf(path);
            const siblingRoot = sourceRoot
                ? switchSourceLanguage(sourceRoot.path, sourceRoot.language === 'java' ? 'scala' : 'java')
                : undefined;
            const result = await compileJavaScalaStream({
                codeContent: content,
                codeType: language,
                entryPath: path,
                projectRoot: sourceRoot?.path ?? root,
                sourceRoots: siblingRoot ? [siblingRoot] : undefined,
                fileName,
                packageName: extractSourcePackage(content),
                projectCode: this.dataforge.selectedProject?.code,
                // spark-app / flink-app 各自独立 Maven 工程，框架依赖随之切换（均 provided）
                framework: buildFrameworkOf(normalizeRelativePath(this.relative(path, root)))
            }, {
                onLog: chunk => this.dataforge.appendOutputTask(chunk)
            });

            const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
            if (result.success) {
                const detail = `主类 ${result.mainClass}${result.jarPath ? ` · JAR ${result.jarPath}` : ''}`;
                this.dataforge.finishOutputTask('success', detail);
                this.log('OK', `[compile] ${fileName} 编译成功（${elapsed}s）：${detail}`);
            } else {
                const reason = result.error || '未知错误';
                this.dataforge.finishOutputTask('error', reason);
                this.log('ERROR', `[compile] ${fileName} 编译失败（${elapsed}s）：${reason}`);
            }
        } catch (error) {
            const message = asMessage(error);
            this.dataforge.finishOutputTask('error', message);
            this.log('ERROR', `[compile] 调用编译服务失败：${message}`);
            await this.messages.error(`编译失败：${message}`);
        }
    }

    /** 优先取编辑器里的内容（含未保存修改），没有打开的编辑器时读磁盘 */
    protected async sourceOf(path: string): Promise<string> {
        const open = this.editorManager.all.find(widget => widget.getResourceUri()?.path.toString() === path);
        if (open) {
            try {
                return open.editor.document.getText();
            } catch {
                // 编辑器状态异常时回退到磁盘内容
            }
        }
        const file = await this.fileService.read(URI.fromFilePath(path));
        return file.value;
    }

    protected relative(path: string, root: string): string {
        const normalizedPath = path.replace(/\\/g, '/');
        const normalizedRoot = (root ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
        if (normalizedRoot && normalizedPath.startsWith(`${normalizedRoot}/`)) {
            return normalizedPath.slice(normalizedRoot.length + 1);
        }
        return normalizedPath.split('/').pop() ?? normalizedPath;
    }

    protected log(level: 'INFO' | 'WARN' | 'ERROR' | 'OK', text: string): void {
        this.dataforge.appendLog({
            time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            level,
            text
        });
    }
}
