/**
 * Markdown 文档视图的打开入口。
 *
 * 文件浏览器点击 .md 时不再直接丢给 Monaco 编辑器，而是打开本服务管理的文档视图：
 * - 一个文件对应一个标签（同一文件重复点击只激活已有标签）；
 * - 预览/编辑是同一个标签内的两种模式，切换不产生新标签；
 * - 文件被删除 / 移动时同步关闭或跟随，避免标签里留着已不存在的路径。
 */

import { injectable, inject } from '@theia/core/shared/inversify';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import type { Widget } from '@theia/core/lib/browser/widgets/widget';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { OpenerService, open as openWithService } from '@theia/core/lib/browser/opener-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { MessageService } from '@theia/core/lib/common/message-service';
import { URI } from '@theia/core/lib/common/uri';
import { MonacoEditorProvider } from '@theia/monaco/lib/browser/monaco-editor-provider';
import { isSameOrInside } from '../explorer/file-operations';
import { isMarkdownDocument } from './markdown-path';
import { isMarkdownDocumentWidgetId } from './markdown-document-ids';
import { MarkdownDocumentMode, MarkdownDocumentWidget } from './markdown-document-widget';
import { TabPlacement, captureTabPlacement, placementToOptions } from './editor-tab-placement';

export interface PathMove {
  from: string;
  to: string;
}

@injectable()
export class MarkdownDocumentService {
  @inject(ApplicationShell)
  protected readonly shell: ApplicationShell;

  @inject(FileService)
  protected readonly fileService: FileService;

  @inject(MessageService)
  protected readonly messages: MessageService;

  @inject(MonacoEditorProvider)
  protected readonly editorProvider: MonacoEditorProvider;

  @inject(EditorManager)
  protected readonly editorManager: EditorManager;

  @inject(OpenerService)
  protected readonly openerService: OpenerService;

  protected readonly widgets = new Map<string, MarkdownDocumentWidget>();

  isMarkdown(path: string): boolean {
    return isMarkdownDocument(path);
  }

  /**
   * 打开（或激活）文档：默认落在效果预览，点「编辑」原地切换。
   * placement 用于标签原地重建（跟随移动 / 刷新内容）时回到原分组原位置。
   */
  async open(path: string, mode: MarkdownDocumentMode = 'preview', placement?: TabPlacement): Promise<MarkdownDocumentWidget> {
    const existing = this.widgets.get(path);
    if (existing && !existing.isDisposed) {
      await this.shell.activateWidget(existing.id);
      await existing.open(mode);
      return existing;
    }

    const widget = new MarkdownDocumentWidget({
      path,
      mode,
      fileService: this.fileService,
      messages: this.messages,
      editorProvider: this.editorProvider,
      shell: this.shell,
      openMarkdown: (target, nextMode) => {
        void this.open(target, nextMode ?? 'preview');
      },
      openResource: uri => {
        void this.openResource(uri);
      }
    });

    this.widgets.set(path, widget);
    widget.disposed.connect(() => {
      if (this.widgets.get(path) === widget) {
        this.widgets.delete(path);
      }
    });

    // 与编辑器同样落位：主区只有整页 screen（文件浏览器）时分栏到右侧，目录树保持可见；
    // 已有编辑器 / 文档分组时作为同组标签打开，不再继续分栏。
    // 原地重建（placement 有效）时按原分组原位置插回，避免跳到文件浏览器分组。
    const placementOptions = placementToOptions(placement);
    if (placementOptions) {
      await this.shell.addWidget(widget, placementOptions);
    } else {
      const ref = this.documentGroupReference();
      if (ref) {
        await this.shell.addWidget(widget, { area: 'main', ref, mode: 'tab-after' });
      } else {
        await this.shell.addWidget(widget, { area: 'main', mode: 'split-right' });
      }
    }
    await this.shell.activateWidget(widget.id);
    return widget;
  }

  /** 已打开且仍挂载的 Markdown 文档（用于把新打开的文件并入同一编辑器分组） */
  attachedWidget(): MarkdownDocumentWidget | undefined {
    return [...this.widgets.values()].find(widget => widget.isAttached && !widget.isDisposed);
  }

  /** 已打开编辑器/文档所在的标签，用作插入参照；没有则返回 undefined（需要新分栏） */
  protected documentGroupReference(): Widget | undefined {
    const current = this.shell.currentWidget;
    if (current && this.isDocumentWidget(current)) {
      return current;
    }
    const editors = this.editorManager.all;
    if (this.editorManager.currentEditor) {
      return this.editorManager.currentEditor;
    }
    if (editors.length > 0) {
      return editors[0];
    }
    return this.attachedWidget();
  }

  protected isDocumentWidget(widget: Widget): boolean {
    if (isMarkdownDocumentWidgetId(widget.id)) {
      return true;
    }
    return this.editorManager.all.some(editor => editor === widget);
  }

  /** 有未保存修改的文档路径：文件浏览器删除/移动前据此拦截 */
  dirtyPaths(): string[] {
    return [...this.widgets.entries()].filter(([, widget]) => !widget.isDisposed && widget.isDirty()).map(([path]) => path);
  }

  /**
   * 按 DOM 节点反查文档 widget。
   *
   * 文档视图不在 EditorManager 里（它是自建 ReactWidget + createInline 的内嵌 Monaco），
   * 全局 contextmenu 捕获时只能从事件目标向上找宿主节点。
   */
  widgetFor(node: Node): MarkdownDocumentWidget | undefined {
    for (const widget of this.widgets.values()) {
      if (!widget.isDisposed && widget.isAttached && widget.node.contains(node)) {
        return widget;
      }
    }
    return undefined;
  }

  /** 删除前先关标签：否则标签会指向一个已经不存在的文件 */
  closeUnder(paths: string[]): void {
    for (const [path, widget] of [...this.widgets]) {
      if (widget.isDisposed || !paths.some(target => isSameOrInside(path, target))) {
        continue;
      }
      this.widgets.delete(path);
      void widget.close();
    }
  }

  /** 关闭全部已打开的文档（切换项目时清理上一个项目的残留标签） */
  async closeAll(): Promise<void> {
    const entries = [...this.widgets];
    this.widgets.clear();
    for (const [, widget] of entries) {
      await this.closeWidget(widget);
    }
  }

  /** 移动/重命名后让标签跟随到新路径（保持原来的预览/编辑模式与所在分组 / 顺序） */
  async followMoves(moves: PathMove[]): Promise<void> {
    if (moves.length === 0) {
      return;
    }
    for (const [path, widget] of [...this.widgets]) {
      if (widget.isDisposed) {
        continue;
      }
      const hit = moves.find(move => isSameOrInside(path, move.from));
      if (!hit) {
        continue;
      }
      const suffix = path.slice(hit.from.replace(/[/\\]+$/, '').length);
      const next = `${hit.to.replace(/[/\\]+$/, '')}${suffix}`;
      const mode = widget.currentMode;
      // 关闭前记录原分组与位置；关闭后再按这个位置插回，避免落到文件浏览器分组里
      const placement = captureTabPlacement(this.shell, widget);
      this.widgets.delete(path);
      await this.closeWidget(widget);
      if (isMarkdownDocument(next)) {
        await this.open(next, mode, placement);
      }
    }
  }

  /** 关闭文档标签并等待真正卸载（SaveableService 包装后的 close 是异步的） */
  protected async closeWidget(widget: MarkdownDocumentWidget): Promise<void> {
    if (widget.isDisposed) {
      return;
    }
    try {
      await Promise.resolve(widget.close() as unknown);
    } catch {
      // 关闭失败不影响后续标签处理
    }
  }

  protected async openResource(uri: URI): Promise<void> {
    if (uri.scheme === 'file') {
      const path = uri.path.toString();
      if (isMarkdownDocument(path)) {
        await this.open(path, 'preview');
        return;
      }
      try {
        await this.editorManager.open(uri, { mode: 'activate' });
        return;
      } catch {
        // 落到末尾的通用打开
      }
    }
    try {
      await openWithService(this.openerService, uri);
    } catch {
      await this.messages.warn(`无法打开：${uri.toString()}`);
    }
  }
}
