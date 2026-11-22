import * as React from '@theia/core/shared/react';
import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { EditorWidget } from '@theia/editor/lib/browser/editor-widget';
import { showOverlay } from '../components/overlay';
import { EditorActionsService, languageOfPath } from './editor-actions-service';
import { EditorTabRenameService } from './editor-tab-menu-contribution';
import { MarkdownDocumentService } from './markdown-document-service';
import { isMarkdownDocument } from './markdown-path';
import { CompileActionsService, isCompilableSource } from '../compile/compile-actions-service';

interface MenuEntry {
  label?: string;
  shortcut?: string;
  disabled?: boolean;
  separator?: boolean;
  run?: () => void;
}

const EditorMenu: React.FC<{ x: number; y: number; entries: MenuEntry[]; close: () => void }> = ({ x, y, entries, close }) => {
  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        close();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [close]);

  const left = Math.min(x, Math.max(8, window.innerWidth - 240));
  const top = Math.min(y, Math.max(8, window.innerHeight - entries.length * 28 - 16));
  return (
    <div className="df-menu-layer" onMouseDown={close} onContextMenu={e => e.preventDefault()}>
      <div className="df-tree-menu df-editor-menu" style={{ left, top }} onMouseDown={e => e.stopPropagation()}>
        {entries.map((entry, index) =>
          entry.separator ? (
            <div key={`sep-${index}`} className="df-tree-menu__separator" />
          ) : (
            <button
              key={entry.label}
              className="df-tree-menu__item"
              disabled={entry.disabled}
              onClick={() => {
                close();
                entry.run?.();
              }}
            >
              <span>{entry.label}</span>
              {entry.shortcut && <span className="df-tree-menu__shortcut">{entry.shortcut}</span>}
            </button>
          )
        )}
      </div>
    </div>
  );
};

/**
 * 编辑器右键菜单。
 *
 * 背景：Theia 1.77 的原生 ContextMenuRenderer 在本 Electron 运行时里不会产生任何菜单 DOM
 * （Monaco 的 EditorContext 菜单、标签页菜单都为空），因此这里在捕获阶段接管 Monaco 区域的
 * contextmenu，自绘中文菜单；每个菜单项都对应真实可执行的编辑器动作或 dataforge 功能，没有占位项。
 */
@injectable()
export class EditorContextMenuContribution implements FrontendApplicationContribution {
  @inject(EditorManager)
  protected readonly editorManager: EditorManager;

  @inject(EditorActionsService)
  protected readonly actions: EditorActionsService;

  @inject(CompileActionsService)
  protected readonly compile: CompileActionsService;

  @inject(EditorTabRenameService)
  protected readonly tabRename: EditorTabRenameService;

  @inject(MarkdownDocumentService)
  protected readonly markdown: MarkdownDocumentService;

  onStart(): void {
    document.addEventListener('contextmenu', this.onContextMenu, true);
  }

  protected onContextMenu = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | undefined;
    if (!target || !target.closest('.monaco-editor')) {
      return;
    }
    const widget = this.editorManager.all.find(candidate => candidate.node.contains(target));
    if (!widget) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const path = widget.editor.uri.path.toString();
    const language = languageOfPath(path);
    void widget.editor.focus?.();
    showOverlay(close => <EditorMenu x={event.clientX} y={event.clientY} entries={this.entries(widget, language)} close={close} />);
  };

  protected entries(widget: EditorWidget, language: string): MenuEntry[] {
    const runAction =
      (actionId: string): (() => void) =>
      () =>
        this.trigger(widget, actionId);
    const path = widget.editor.uri.path.toString();
    const isCode = language === 'sql' || language === 'python' || language === 'java' || language === 'scala';
    const entries: MenuEntry[] = [
      { label: '撤销', shortcut: '⌘Z', run: runAction('undo') },
      { label: '重做', shortcut: '⇧⌘Z', run: runAction('redo') },
      { separator: true },
      { label: '剪切', shortcut: '⌘X', run: runAction('editor.action.clipboardCutAction') },
      { label: '复制', shortcut: '⌘C', run: runAction('editor.action.clipboardCopyAction') },
      { label: '粘贴', shortcut: '⌘V', run: runAction('editor.action.clipboardPasteAction') },
      { label: '全选', shortcut: '⌘A', run: runAction('editor.action.selectAll') },
      { separator: true },
      { label: '查找', shortcut: '⌘F', run: runAction('actions.find') },
      { label: '更改所有匹配项', run: runAction('editor.action.changeAll') },
      { label: '切换行注释', shortcut: '⌘/', run: runAction('editor.action.commentLine') },
      { label: '切换块注释', run: runAction('editor.action.blockComment') },
      { label: '显示悬停提示', run: runAction('editor.action.showHover') }
    ];
    if (isCode) {
      entries.push({ separator: true });
      entries.push({
        label: '运行程序',
        disabled: language !== 'sql' && language !== 'python',
        run: () => void this.actions.runProgram()
      });
      entries.push({
        label: '编译程序',
        disabled: !isCompilableSource(path),
        run: () => void this.compile.compile(path)
      });
      entries.push({ label: '提交调度', run: () => void this.actions.submitSchedule() });
    }
    // 重命名文件：与 IDEA 一样在标签上原地改名（Shift+F6）
    entries.push({ separator: true });
    if (isMarkdownDocument(path)) {
      // Markdown 源文件：切到渲染视图（一份文档一个标签，预览/编辑在视图内切换）
      entries.push({
        label: 'Markdown 效果预览',
        disabled: !widget.getResourceUri(),
        run: () => void this.markdown.open(path, 'preview')
      });
    }
    entries.push({
      label: '重命名文件',
      shortcut: '⇧F6',
      disabled: !widget.getResourceUri(),
      run: () => this.tabRename.begin(widget)
    });
    return entries;
  }

  /** 通过 Monaco 控件执行真实编辑器动作 */
  protected trigger(widget: EditorWidget, actionId: string): void {
    const control = (
      widget.editor as unknown as { getControl?: () => { trigger: (source: string, id: string, args: unknown) => void } }
    ).getControl?.();
    if (!control) {
      return;
    }
    control.trigger('dataforge.contextMenu', actionId, null);
  }
}
