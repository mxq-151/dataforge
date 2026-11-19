/**
 * 编辑器标签页的重命名入口（IDEA 的 Rename File）。
 *
 * Theia 1.77 的原生标签右键菜单在本 Electron 运行时里不产生 DOM（与编辑器右键菜单同因），
 * 这里接管主区标签条的 contextmenu，给出「重命名 / 关闭」等可用项；重命名走标签原地编辑，
 * 与文件树的 Shift+F6 完全同一套逻辑（FileRenameService）。
 */
import * as React from '@theia/core/shared/react';
import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { EditorWidget } from '@theia/editor/lib/browser/editor-widget';
import { MessageService } from '@theia/core/lib/common/message-service';
import { showOverlay } from '../components/overlay';
import { FileRenameService } from '../explorer/file-rename-service';
import { beginInlineTabRename } from './inline-tab-rename';

interface TabMenuEntry {
  label?: string;
  shortcut?: string;
  disabled?: boolean;
  separator?: boolean;
  run?: () => void;
}

const TabMenu: React.FC<{ x: number; y: number; entries: TabMenuEntry[]; close: () => void }> = ({ x, y, entries, close }) => {
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        close();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [close]);

  const left = Math.min(x, Math.max(8, window.innerWidth - 240));
  const top = Math.min(y, Math.max(8, window.innerHeight - entries.length * 28 - 16));
  return (
    <div className="df-menu-layer" onMouseDown={close} onContextMenu={event => event.preventDefault()}>
      <div className="df-tree-menu df-editor-menu" style={{ left, top }} onMouseDown={event => event.stopPropagation()}>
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

/** 标签原地重命名的服务：编辑器右键菜单与标签右键菜单都调它 */
@injectable()
export class EditorTabRenameService {
  @inject(FileRenameService)
  protected readonly renameService: FileRenameService;

  @inject(MessageService)
  protected readonly messages: MessageService;

  /** 标签元素：可见标签优先，被收起的标签（hidden tab bar）作为兜底 */
  protected tabElementOf(widget: EditorWidget): HTMLElement | undefined {
    return document.getElementById(`shell-tab-${widget.id}`) ?? document.getElementById(`shell-tab-${widget.id}-hidden`) ?? undefined;
  }

  /** 在标签文字处进入原地重命名 */
  begin(widget: EditorWidget): void {
    const tab = this.tabElementOf(widget);
    const uri = widget.getResourceUri();
    if (!tab || !uri) {
      void this.messages.warn('当前标签不是可重命名的文件编辑器');
      return;
    }
    tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const started = beginInlineTabRename({
      tab,
      initialName: widget.title.label,
      submit: newName => this.renameService.rename(uri.path.toString(), newName),
      onError: message => void this.messages.error(`重命名失败：${message}`)
    });
    if (!started) {
      void this.messages.warn('该标签已在重命名中，或不是文件标签');
    }
  }
}

@injectable()
export class EditorTabMenuContribution implements FrontendApplicationContribution {
  @inject(EditorManager)
  protected readonly editorManager: EditorManager;

  @inject(EditorTabRenameService)
  protected readonly tabRename: EditorTabRenameService;

  onStart(): void {
    document.addEventListener('contextmenu', this.onContextMenu, true);
    document.addEventListener('keydown', this.onKeyDown, true);
  }

  /**
   * ⇧F6 在编辑器 / 标签上触发文件重命名（IDEA 的 Refactor > Rename 手感）。
   * 文件树里的 ⇧F6 由文件树自己处理，这里只接管编辑器与标签条。
   */
  protected onKeyDown = (event: KeyboardEvent): void => {
    if (!event.shiftKey || event.key !== 'F6') {
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    if (!active) {
      return;
    }
    const inEditor = !!active.closest('.monaco-editor');
    // Monaco 的输入区本身就是 textarea：先看是不是编辑器，再排掉普通输入框（含标签上的重命名框）
    if (!inEditor && active.closest('input, textarea, [contenteditable="true"]')) {
      return;
    }
    const tab = active.closest('.lm-TabBar-tab') as HTMLElement | null;
    if (!inEditor && !tab) {
      return;
    }
    const widget = tab ? this.widgetOf(tab) : this.editorManager.currentEditor;
    if (!widget) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.tabRename.begin(widget);
  };

  protected widgetOf(tab: HTMLElement): EditorWidget | undefined {
    const owner = tab.id.replace(/^shell-tab-/, '').replace(/-hidden$/, '');
    return this.editorManager.all.find(widget => widget.id === owner);
  }

  protected onContextMenu = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | undefined;
    const tab = target?.closest('.lm-TabBar-tab') as HTMLElement | null;
    // 只接管主区标签条：左栏活动栏 / 底部面板的标签保持原样
    if (!tab || !tab.closest('.lm-TabBar.theia-app-main')) {
      return;
    }
    const widget = this.widgetOf(tab);
    if (!widget) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const path = widget.getResourceUri()?.path.toString();
    showOverlay(close => (
      <TabMenu
        x={event.clientX}
        y={event.clientY}
        close={close}
        entries={[
          {
            label: '重命名',
            shortcut: '⇧F6',
            disabled: !path,
            run: () => this.tabRename.begin(widget)
          },
          { separator: true },
          { label: '关闭', shortcut: '⌘W', run: () => widget.close() },
          {
            label: '关闭其他',
            disabled: this.editorManager.all.length <= 1,
            run: () => {
              for (const other of [...this.editorManager.all]) {
                if (other.id !== widget.id) {
                  other.close();
                }
              }
            }
          }
        ]}
      />
    ));
  };
}
