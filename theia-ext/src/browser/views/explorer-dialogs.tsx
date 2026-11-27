import * as React from '@theia/core/shared/react';
import { FsNode } from './file-browser-view';
import { FileOpResult, isSameOrInside, stripPath as strip, validateEntryName } from '../dataforge/explorer/file-operations';
import { requirementTitleError } from '../dataforge/requirement/requirement-doc';

export { validateEntryName };
export type { FileOpResult };

interface PromptDialogProps {
  title: string;
  label: string;
  initialValue?: string;
  confirmText?: string;
  placeholder?: string;
  /** 自定义校验；缺省按文件/文件夹名规则校验（包名等场景可覆盖） */
  validate?: (value: string) => string | undefined;
  /** 输入时的实时提示（例如包名对应的目标目录） */
  renderHint?: (value: string) => React.ReactNode;
  onConfirm: (value: string) => Promise<FileOpResult>;
  onCancel: () => void;
}

/** 新建文件 / 新建文件夹 / 新建包 / 重命名共用的输入弹窗 */
export const PromptDialog: React.FC<PromptDialogProps> = ({
  title,
  label,
  initialValue = '',
  confirmText = '确定',
  placeholder,
  validate,
  renderHint,
  onConfirm,
  onCancel
}) => {
  const [value, setValue] = React.useState(initialValue);
  const [error, setError] = React.useState<string | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 50);
    return () => window.clearTimeout(timer);
  }, []);

  const submit = async (): Promise<void> => {
    const invalid = validate ? validate(value) : validateEntryName(value);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    try {
      const result = await onConfirm(value.trim());
      if (!result.ok) {
        setError(result.error ?? '操作失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="df-modal-overlay"
      onMouseDown={() => {
        if (!busy) {
          onCancel();
        }
      }}
    >
      <div className="df-modal df-fs-dialog" onMouseDown={event => event.stopPropagation()}>
        <div className="df-modal__header">
          <h3>{title}</h3>
          <button className="df-modal__close" onClick={onCancel} disabled={busy}>
            ×
          </button>
        </div>
        <div className="df-modal__body">
          <label className="df-form__label">{label}</label>
          <input
            ref={inputRef}
            className="df-form__input"
            value={value}
            placeholder={placeholder}
            onChange={event => {
              setValue(event.target.value);
              setError(undefined);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void submit();
              } else if (event.key === 'Escape') {
                onCancel();
              }
            }}
            disabled={busy}
          />
          {renderHint && value.trim() && <div className="df-fs-dialog__hint">{renderHint(value.trim())}</div>}
          {error && <div className="df-form__error">{error}</div>}
        </div>
        <div className="df-modal__footer">
          <button className="df-modal__btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className="df-modal__btn df-modal__btn--primary" onClick={() => void submit()} disabled={busy || !value.trim()}>
            {busy ? '处理中…' : confirmText}
          </button>
        </div>
      </div>
    </div>
  );
};

interface ConfirmDialogProps {
  title: string;
  message: React.ReactNode;
  confirmText?: string;
  onConfirm: () => Promise<FileOpResult>;
  onCancel: () => void;
}

/** 删除等破坏性操作的确认弹窗 */
export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({ title, message, confirmText = '确定', onConfirm, onCancel }) => {
  const [error, setError] = React.useState<string | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);

  const submit = async (): Promise<void> => {
    setBusy(true);
    try {
      const result = await onConfirm();
      if (!result.ok) {
        setError(result.error ?? '操作失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="df-modal-overlay"
      onMouseDown={() => {
        if (!busy) {
          onCancel();
        }
      }}
    >
      <div className="df-modal df-fs-dialog" onMouseDown={event => event.stopPropagation()}>
        <div className="df-modal__header">
          <h3>{title}</h3>
          <button className="df-modal__close" onClick={onCancel} disabled={busy}>
            ×
          </button>
        </div>
        <div className="df-modal__body">
          <div className="df-fs-dialog__message">{message}</div>
          {error && <div className="df-form__error">{error}</div>}
        </div>
        <div className="df-modal__footer">
          <button className="df-modal__btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className="df-modal__btn df-modal__btn--danger" onClick={() => void submit()} disabled={busy}>
            {busy ? '处理中…' : confirmText}
          </button>
        </div>
      </div>
    </div>
  );
};

interface FolderPickerDialogProps {
  title: string;
  rootPath: string;
  /** 默认选中的目录 */
  initialPath: string;
  /** 不可选中的节点（移动/复制自身及其子目录） */
  excludePaths: string[];
  readDir: (path: string) => Promise<FsNode[]>;
  confirmText?: string;
  onConfirm: (targetDir: string) => Promise<FileOpResult>;
  onCancel: () => void;
}

/** 选择目标目录：只列目录，支持逐层展开 */
export const FolderPickerDialog: React.FC<FolderPickerDialogProps> = ({
  title,
  rootPath,
  initialPath,
  excludePaths,
  readDir,
  confirmText = '确定',
  onConfirm,
  onCancel
}) => {
  const [expanded, setExpanded] = React.useState<Set<string>>(() => {
    // 默认展开根目录到初始选中目录的整条链路，避免选中项不可见
    const set = new Set<string>();
    const root = strip(rootPath);
    let cursor = strip(initialPath);
    while (isSameOrInside(cursor, root)) {
      set.add(cursor);
      if (cursor === root) {
        break;
      }
      const idx = cursor.lastIndexOf('/');
      cursor = idx > 0 ? cursor.slice(0, idx) : root;
    }
    return set;
  });
  const [childrenOf, setChildrenOf] = React.useState<Map<string, FsNode[]>>(() => new Map());
  const [loading, setLoading] = React.useState<Set<string>>(() => new Set());
  const [selected, setSelected] = React.useState<string>(initialPath);
  const [error, setError] = React.useState<string | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);

  const blocked = React.useCallback((path: string) => excludePaths.some(excluded => isSameOrInside(path, excluded)), [excludePaths]);

  const load = React.useCallback(
    async (path: string): Promise<void> => {
      setLoading(prev => new Set(prev).add(path));
      try {
        const nodes = await readDir(path);
        setChildrenOf(prev =>
          new Map(prev).set(
            path,
            nodes.filter(node => node.type === 'folder')
          )
        );
      } catch (err) {
        setError(`读取目录失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setLoading(prev => {
          const next = new Set(prev);
          next.delete(path);
          return next;
        });
      }
    },
    [readDir]
  );

  React.useEffect(() => {
    void (async () => {
      for (const dir of Array.from(expanded)) {
        if (!childrenOf.has(dir)) {
          await load(dir);
        }
      }
    })();
    // 仅在挂载时补齐初始展开链路的目录内容
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = (path: string): void => {
    const key = strip(path);
    const next = new Set(expanded);
    if (next.has(key)) {
      next.delete(key);
      setExpanded(next);
      return;
    }
    next.add(key);
    setExpanded(next);
    if (!childrenOf.has(key)) {
      void load(key);
    }
  };

  const submit = async (): Promise<void> => {
    setBusy(true);
    try {
      const result = await onConfirm(selected);
      if (!result.ok) {
        setError(result.error ?? '操作失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const renderNode = (node: FsNode, depth: number): React.ReactNode => {
    const key = strip(node.path);
    const isOpen = expanded.has(key);
    const isSelected = strip(selected) === key;
    const disabled = blocked(node.path);
    const kids = childrenOf.get(key);
    return (
      <React.Fragment key={key}>
        <div
          className={`df-dir-picker__row ${isSelected ? 'df-dir-picker__row--selected' : ''} ${disabled ? 'df-dir-picker__row--disabled' : ''}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={() => {
            if (!disabled) {
              setSelected(node.path);
            }
          }}
          title={disabled ? '不能选择自身或其子目录' : node.path}
        >
          <span
            className={`df-dir-picker__chevron ${isOpen ? 'df-dir-picker__chevron--open' : ''}`}
            onClick={event => {
              event.stopPropagation();
              if (!disabled) {
                toggle(node.path);
              }
            }}
          >
            ▸
          </span>
          <span className="df-dir-picker__name">{node.name}</span>
          {loading.has(key) && <span className="df-dir-picker__loading">…</span>}
        </div>
        {isOpen && kids?.map(child => renderNode(child, depth + 1))}
      </React.Fragment>
    );
  };

  const rootName = strip(rootPath).split('/').pop() || strip(rootPath);

  return (
    <div
      className="df-modal-overlay"
      onMouseDown={() => {
        if (!busy) {
          onCancel();
        }
      }}
    >
      <div className="df-modal df-fs-dialog df-fs-dialog--picker" onMouseDown={event => event.stopPropagation()}>
        <div className="df-modal__header">
          <h3>{title}</h3>
          <button className="df-modal__close" onClick={onCancel} disabled={busy}>
            ×
          </button>
        </div>
        <div className="df-modal__body">
          <div className="df-dir-picker">
            <div
              className={`df-dir-picker__row ${strip(selected) === strip(rootPath) ? 'df-dir-picker__row--selected' : ''}`}
              style={{ paddingLeft: 8 }}
              onClick={() => setSelected(rootPath)}
              title={rootPath}
            >
              <span
                className={`df-dir-picker__chevron ${expanded.has(strip(rootPath)) ? 'df-dir-picker__chevron--open' : ''}`}
                onClick={event => {
                  event.stopPropagation();
                  toggle(rootPath);
                }}
              >
                ▸
              </span>
              <span className="df-dir-picker__name">{rootName}（项目根）</span>
            </div>
            {expanded.has(strip(rootPath)) && (childrenOf.get(strip(rootPath)) ?? []).map(node => renderNode(node, 1))}
          </div>
          <div className="df-form__hint">
            目标目录：<code>{selected}</code>
          </div>
          {error && <div className="df-form__error">{error}</div>}
        </div>
        <div className="df-modal__footer">
          <button className="df-modal__btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className="df-modal__btn df-modal__btn--primary" onClick={() => void submit()} disabled={busy || !selected}>
            {busy ? '处理中…' : confirmText}
          </button>
        </div>
      </div>
    </div>
  );
};

interface RequirementSubmitDialogProps {
  /** 需求文档绝对路径 */
  docPath: string;
  /** 项目根：仅用于把文档路径显示成 requirement-docs/… 的相对形式 */
  rootPath: string;
  initialTitle: string;
  onConfirm: (title: string) => Promise<FileOpResult>;
  onCancel: () => void;
}

function relativeDocPath(rootPath: string, path: string): string {
  const root = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalized = path.replace(/\\/g, '/');
  return root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized;
}

/**
 * 需求提案：确认标题后把需求文档提交到 dataforge-server（POST /ontology/v1/requirements）。
 *
 * 弹窗不是多余的确认步骤——标题是后端必填、且需求创建后不可编辑（文档修正需新建需求），
 * 让用户在这里看到「提交哪份文档、叫什么标题、会触发什么」再落库。
 */
export const RequirementSubmitDialog: React.FC<RequirementSubmitDialogProps> = ({
  docPath,
  rootPath,
  initialTitle,
  onConfirm,
  onCancel
}) => {
  const [title, setTitle] = React.useState(initialTitle);
  const [error, setError] = React.useState<string | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 50);
    return () => window.clearTimeout(timer);
  }, []);

  const submit = async (): Promise<void> => {
    const invalid = requirementTitleError(title);
    if (invalid) {
      setError(invalid);
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await onConfirm(title.trim());
      if (!result.ok) {
        setError(result.error ?? '提交失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="df-modal-overlay"
      onMouseDown={() => {
        if (!busy) {
          onCancel();
        }
      }}
    >
      <div className="df-modal df-fs-dialog" onMouseDown={event => event.stopPropagation()}>
        <div className="df-modal__header">
          <h3>需求提案</h3>
          <button className="df-modal__close" onClick={onCancel} disabled={busy}>
            ×
          </button>
        </div>
        <div className="df-modal__body">
          <div className="df-fs-dialog__message">
            把需求文档提交到 dataforge-server，创建需求并立即触发后端生成指标定义 / 清洗规则 / 质检规则提案。
          </div>
          <div className="df-fs-dialog__hint">
            文档：<code>{relativeDocPath(rootPath, docPath)}</code>
          </div>
          <label className="df-form__label">需求标题</label>
          <input
            ref={inputRef}
            className="df-form__input"
            value={title}
            placeholder="例如：支付对账月报需求"
            onChange={event => {
              setTitle(event.target.value);
              setError(undefined);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void submit();
              } else if (event.key === 'Escape') {
                onCancel();
              }
            }}
            disabled={busy}
          />
          <div className="df-fs-dialog__warning">
            需求创建后不可编辑，文档修正需重新生成需求；生成出的提案需在审批页签核后才会进本体。
          </div>
          {error && <div className="df-form__error">{error}</div>}
        </div>
        <div className="df-modal__footer">
          <button className="df-modal__btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className="df-modal__btn df-modal__btn--primary" onClick={() => void submit()} disabled={busy || !title.trim()}>
            {busy ? '提交中…' : '提交提案'}
          </button>
        </div>
      </div>
    </div>
  );
};
