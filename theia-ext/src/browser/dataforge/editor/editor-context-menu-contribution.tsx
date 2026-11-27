import * as React from '@theia/core/shared/react';
import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { EditorWidget } from '@theia/editor/lib/browser/editor-widget';
import { MessageService } from '@theia/core/lib/common/message-service';
import { DataforgeService } from '../../dataforge-service';
import { showOverlay } from '../components/overlay';
import { EditorActionsService, languageOfPath } from './editor-actions-service';
import { EditorTabRenameService } from './editor-tab-menu-contribution';
import { MarkdownDocumentService } from './markdown-document-service';
import type { MarkdownDocumentWidget } from './markdown-document-widget';
import { isMarkdownDocument } from './markdown-path';
import { CompileActionsService, isCompilableSource } from '../compile/compile-actions-service';
import { RequirementProposalService } from '../requirement/requirement-proposal-service';
import { isRequirementDocPath } from '../requirement/requirement-doc';
import { RequirementSubmitDialog } from '../requirement/requirement-submit-dialog';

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

  @inject(RequirementProposalService)
  protected readonly requirementProposal: RequirementProposalService;

  @inject(DataforgeService)
  protected readonly dataforge: DataforgeService;

  @inject(MessageService)
  protected readonly messages: MessageService;

  onStart(): void {
    document.addEventListener('contextmenu', this.onContextMenu, true);
  }

  protected onContextMenu = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | undefined;
    if (!target) {
      return;
    }
    // Markdown 文档视图（预览 / 编辑）不在 EditorManager 里：先按 DOM 反查宿主 widget
    const docWidget = this.markdown.widgetFor(target);
    if (docWidget && target.closest('.df-md-doc__pane')) {
      event.preventDefault();
      event.stopPropagation();
      showOverlay(close => (
        <EditorMenu x={event.clientX} y={event.clientY} entries={this.documentEntries(docWidget)} close={close} />
      ));
      return;
    }
    if (!target.closest('.monaco-editor')) {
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
    if (isRequirementDocPath(path)) {
      entries.push({
        label: '需求提案',
        run: () => this.openRequirementDialog(path)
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

  /**
   * Markdown 文档视图的右键菜单。
   *
   * 文档视图是自建 widget（预览是渲染后的 HTML，编辑态是 createInline 的 Monaco），
   * 所以菜单项直接驱动 widget 自身：编辑动作转发给内嵌 Monaco，模式切换 / 保存走 widget API。
   */
  protected documentEntries(widget: MarkdownDocumentWidget): MenuEntry[] {
    const path = widget.path;
    const editing = widget.currentMode === 'edit';
    const entries: MenuEntry[] = [];
    if (editing) {
      const action = (actionId: string) => () => widget.triggerEditorAction(actionId);
      entries.push(
        { label: '撤销', shortcut: '⌘Z', run: action('undo') },
        { label: '重做', shortcut: '⇧⌘Z', run: action('redo') },
        { separator: true },
        { label: '剪切', shortcut: '⌘X', run: action('editor.action.clipboardCutAction') },
        { label: '复制', shortcut: '⌘C', run: action('editor.action.clipboardCopyAction') },
        { label: '粘贴', shortcut: '⌘V', run: action('editor.action.clipboardPasteAction') },
        { label: '全选', shortcut: '⌘A', run: action('editor.action.selectAll') },
        { label: '查找', shortcut: '⌘F', run: action('actions.find') },
        { separator: true }
      );
    }
    if (isRequirementDocPath(path)) {
      entries.push({ label: '需求提案', run: () => this.openRequirementDialog(path) }, { separator: true });
    }
    entries.push({
      label: editing ? '切换到效果预览' : '切换到编辑',
      run: () => void widget.open(editing ? 'preview' : 'edit')
    });
    entries.push({
      label: '保存',
      shortcut: '⌘S',
      disabled: !widget.isDirty(),
      run: () => void widget.save()
    });
    return entries;
  }

  /** 需求提案：取默认标题 → 确认弹窗 → 提交（弹窗挂独立 React root，编辑器/文档视图都能用） */
  protected openRequirementDialog(path: string): void {
    void (async () => {
      const draft = await this.requirementProposal.draftTitle(path);
      if (!draft.ok) {
        await this.messages.warn(draft.error);
        return;
      }
      const rootPath = this.dataforge.projectWorkspaceRoot ?? this.dataforge.workspaceRoot ?? '';
      showOverlay(close => (
        <RequirementSubmitDialog
          docPath={path}
          rootPath={rootPath}
          initialTitle={draft.title}
          onCancel={close}
          onConfirm={async title => {
            const result = await this.requirementProposal.submit(path, title);
            if (result.ok) {
              close();
              await this.messages.info(result.message ?? '需求提案已提交');
            }
            return result;
          }}
        />
      ));
    })();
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
