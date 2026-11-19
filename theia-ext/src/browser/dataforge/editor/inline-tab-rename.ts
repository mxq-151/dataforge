/**
 * 编辑器标签的原地重命名（与 IDEA 一致的手感）。
 *
 * Theia 的标签条由 Lumino 直接生成 DOM，没有 React 插槽；这里在标签文字处就地插入
 * 一个输入框，进入时只选中主文件名（扩展名不动），回车提交、Esc 放弃、失焦提交。
 * 只做 DOM 与交互，真正的改名交给 FileRenameService（与文件树共用一条路径）。
 */
import { FileOpResult } from '../explorer/file-operations';
import { renameFieldError, renameSelectionOf, renameValueOf } from '../explorer/inline-rename';

export interface InlineTabRenameOptions {
  /** 标签根节点（`.lm-TabBar-tab`） */
  tab: HTMLElement;
  /** 当前文件名 */
  initialName: string;
  /** 提交改名：返回 ok=false 时由 onError 提示，标签恢复原样 */
  submit: (newName: string) => Promise<FileOpResult>;
  onError: (message: string) => void;
}

/** 命中返回 true；标签不可编辑（找不到 label / 已在编辑）返回 false */
export function beginInlineTabRename(options: InlineTabRenameOptions): boolean {
  const { tab, initialName, submit, onError } = options;
  const label = tab.querySelector<HTMLElement>('.lm-TabBar-tabLabel');
  if (!label || label.querySelector('.df-tab-rename-input')) {
    return false;
  }

  const original = label.textContent ?? initialName;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'df-tab-rename-input';
  input.value = initialName;
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.style.width = `${Math.max(6, Math.min(40, initialName.length + 2))}ch`;

  let done = false;
  let busy = false;

  const restore = (): void => {
    if (done) {
      return;
    }
    done = true;
    input.remove();
    label.textContent = original;
  };

  const commit = async (): Promise<void> => {
    if (done || busy) {
      return;
    }
    const next = renameValueOf(input.value, initialName);
    if (next === undefined) {
      restore();
      return;
    }
    const invalid = renameFieldError(input.value, initialName);
    if (invalid) {
      input.classList.add('df-tab-rename-input--error');
      input.title = invalid;
      input.focus();
      return;
    }
    busy = true;
    // 先恢复标签文字：改名会关闭再重开编辑器，标签随即被重建
    restore();
    const result = await submit(next);
    if (!result.ok) {
      onError(result.error ?? '重命名失败');
    }
  };

  input.addEventListener('keydown', event => {
    // 不让标签条 / Monaco 的全局快捷键抢走输入
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      void commit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      restore();
    }
  });
  input.addEventListener('mousedown', event => event.stopPropagation());
  input.addEventListener('click', event => event.stopPropagation());
  input.addEventListener('dblclick', event => event.stopPropagation());
  input.addEventListener('blur', () => {
    if (!busy) {
      void commit();
    }
  });

  label.textContent = '';
  label.appendChild(input);
  input.focus();
  const range = renameSelectionOf(initialName, false);
  input.setSelectionRange(range.start, range.end);
  return true;
}
