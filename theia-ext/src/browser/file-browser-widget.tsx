import * as React from '@theia/core/shared/react';
import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message } from '@theia/core/lib/browser/widgets/widget';
import { trace } from './dataforge-tab-trace';
import { URI } from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { DataforgeService } from './dataforge-service';
import { FILE_BROWSER_WIDGET_ID } from './widget-ids';
import { FileBrowserView, FsNode } from './views/file-browser-view';
import { ProjectInfo } from './mock-data';
import { getPlatformDefaultWorkspace } from './dataforge/utils/workspacePath';
import { isUnderDataforgeRoot } from './dataforge/utils/projectWorkspace';
import { exists as fsExists } from './dataforge/bridge/fs';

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

    protected project: ProjectInfo | undefined;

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
        this.toDispose.push(this.service.onDidChangeProject(project => {
            this.project = project;
            this.update();
        }));
        this.toDispose.push(this.service.onDidRequestTreeReload(() => {
            this.reloadSeq += 1;
            this.update();
        }));
        this.toDispose.push(this.service.onDidChangeWorkspaceRoot(() => this.update()));
        this.project = this.service.selectedProject;
        this.update();
    }

    /**
     * 文件浏览器内切换工作目录：仅接受 ~/.dataforge 下已存在的目录。
     * 成功时写入 DataforgeService，开发助手随之在新目录建立会话；返回错误文案（成功为 undefined）。
     */
    protected changeRoot = async (input: string): Promise<string | undefined> => {
        const base = await getPlatformDefaultWorkspace();
        let target = input.trim();
        if (target === '~') {
            target = base;
        } else if (target.startsWith('~/')) {
            target = `${base}${target.slice(1)}`;
        }
        target = target.replace(/[\\/]+$/, '');
        if (!target) {
            return '请输入目录路径';
        }
        if (!isUnderDataforgeRoot(target, base)) {
            return `目录必须位于 ${base} 下`;
        }
        // FileService.resolve 对不存在路径可能返回空 stat，这里以 fs 桥的 exists 为准
        if (!(await fsExists(target))) {
            return '目录不存在';
        }
        try {
            const stat = await this.fileService.resolve(new URI(`file://${target}`));
            if (!stat.isDirectory) {
                return '目标不是目录';
            }
        } catch {
            return '目录不存在';
        }
        this.service.setWorkspaceRoot(target);
        return undefined;
    };

    /** 通过 Theia FileService 读取真实目录 */
    protected readDir = async (path: string): Promise<FsNode[]> => {
        const stat = await this.fileService.resolve(new URI(`file://${path}`));
        const children = stat.children ?? [];
        return children
            .map(child => ({
                name: child.name,
                path: child.resource.path.toString(),
                type: child.isDirectory ? 'folder' : 'file'
            } as FsNode))
            .sort((a, b) => {
                if (a.type !== b.type) {
                    return a.type === 'folder' ? -1 : 1;
                }
                return a.name.localeCompare(b.name);
            });
    };

    /** 点击文件：用 Theia 原生编辑器（Monaco）打开，LSP 能力随语言服务生效 */
    protected openFile = (path: string): void => {
        const uri = new URI(`file://${path}`);
        const editors = this.editorManager.all;
        const currentIsEditor = !!this.shell.currentWidget && editors.indexOf(this.shell.currentWidget as never) !== -1;

        if (editors.length === 0) {
            // 主区当前只有文件浏览器：分栏到右侧打开，目录树保持可见
            void this.editorManager.open(uri, { mode: 'activate', widgetOptions: { mode: 'split-right' } });
        } else if (currentIsEditor) {
            // 已经在编辑器分组里：直接开新标签，不再产生新的分栏
            void this.editorManager.open(uri, { mode: 'activate' });
        } else {
            // 当前焦点在目录树上：先切到已有编辑器分组，再打开，避免覆盖目录树
            void this.shell.activateWidget(editors[0].id);
            window.setTimeout(() => void this.editorManager.open(uri, { mode: 'activate' }), 150);
        }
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
            return <div className='df-placeholder'><div className='df-placeholder__desc'>尚未选择项目</div></div>;
        }
        const rootPath = this.service.workspaceRoot;
        if (!rootPath) {
            return <div className='df-placeholder'><div className='df-placeholder__desc'>正在准备项目目录…</div></div>;
        }
        return (
            <FileBrowserView
                key={`${this.project.id}::${rootPath}`}
                rootPath={rootPath}
                defaultRoot={this.service.projectWorkspaceRoot ?? rootPath}
                reloadSeq={this.reloadSeq}
                readDir={this.readDir}
                onOpenFile={this.openFile}
                onChangeRoot={this.changeRoot}
            />
        );
    }
}
