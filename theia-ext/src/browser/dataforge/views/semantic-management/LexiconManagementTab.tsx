/**
 * 语义管理「术语词典」页签：问数语义词典（/api/semspec/lexicon/**）可视化管理。
 *
 * 页面结构（对应后端两张表模型）：
 * - 业务域栏：选择已创建业务域或输入编码创建字典（ID = lexicon:<businessDomain>）；
 *   仅 common 域参与问数检索，其余业务域用于语义管理沉淀；
 * - 顶部状态栏：当前头版本、业务域、状态、内容指纹、更新人/时间、发布状态，
 *   以及校验 / 保存草稿（已审批或已发布时为创建新草稿）/ 审批 / 版本历史 / 去发布 / 刷新；
 * - 同义词表：标准词/分组名 + 同义词标签列表，支持过滤定位、新增/删除、上下移动（数组顺序即优先级）；
 * - 字段名映射：概念（可取自同义词标准词）+ 标准字段有序列表 + 辅助字段勾选，实时预览标准维度字段清单；
 * - 未初始化空状态：提供「从默认配置初始化」（import-default）；
 * - 未保存保护：有未保存修改时切换页签/刷新前二次确认。
 *
 * 审批只让资产进入待发布，生效必须前往「发布历史（发布中心）」执行全局发布。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  GripVertical,
  History,
  ListChecks,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  UploadCloud,
  X
} from 'lucide-react';
import { ApiError } from '../../api';
import { DEFAULT_LEXICON_DOMAIN, extractLexiconViolations, lexiconApi } from '../../api/lexicon';
import type {
  LexiconContent,
  LexiconFieldMapping,
  LexiconHead,
  LexiconMeta,
  LexiconSynonymGroup,
  LexiconViolation
} from '../../api/lexicon';
import LexiconVersionsDialog from './LexiconVersionsDialog';
import {
  buildLexiconPayload,
  cloneLexiconContent,
  emptyLexiconContent,
  formatLexiconTime,
  hasErrorViolations,
  lexiconContentSignature,
  normalizeLexiconDomain,
  parseViolationTarget,
  violationsForIndex
} from './lexiconModel';
import './LexiconManagementTab.css';

interface LexiconManagementTabProps {
  /** 跳转到发布中心（语义管理「发布历史」页签）。 */
  onOpenPublish?: () => void;
  /** 未保存变更状态上报，供父级切换页签前确认。 */
  onDirtyChange?: (dirty: boolean) => void;
}

type BusyAction = 'refresh' | 'validate' | 'save' | 'approve' | 'import' | 'create-domain' | null;

const describeError = (error: unknown): string => {
  if (error instanceof ApiError) {
    if (error.code === 403) {
      return '当前角色无权操作术语词典（需要「超级管理员」或「运维工程师」角色）';
    }
    return error.message || `请求失败（${error.code}）`;
  }
  return error instanceof Error ? error.message : String(error);
};

// ---------------------------------------------------------------------------
// 同义词标签输入：回车/逗号/失焦提交，条目内去重提示，Backspace 删除末尾标签
// ---------------------------------------------------------------------------

interface TermsEditorProps {
  terms: string[];
  disabled?: boolean;
  invalid?: boolean;
  onChange: (next: string[]) => void;
}

const TermsEditor: React.FC<TermsEditorProps> = ({ terms, disabled, invalid, onChange }) => {
  const [draft, setDraft] = useState('');
  const [hint, setHint] = useState<string | null>(null);

  const commit = (): void => {
    if (disabled) {
      return;
    }
    const raw = draft.trim();
    if (!raw) {
      setDraft('');
      return;
    }
    const key = raw.toLowerCase();
    if (terms.some(term => term.trim().toLowerCase() === key)) {
      setHint(`同义词「${raw}」已存在，未重复添加`);
      setDraft('');
      return;
    }
    onChange([...terms, raw]);
    setDraft('');
    setHint(null);
  };

  return (
    <div className="lex-terms">
      <div className={`lex-terms__box ${invalid ? 'lex-terms__box--error' : ''} ${disabled ? 'lex-terms__box--disabled' : ''}`}>
        {terms.map((term, index) => (
          <span key={`${term}-${index}`} className="lex-tag">
            <span>{term}</span>
            {!disabled && (
              <button
                type="button"
                className="lex-tag__remove"
                title={`移除 ${term}`}
                onClick={() => onChange(terms.filter((_, i) => i !== index))}
              >
                <X size={11} />
              </button>
            )}
          </span>
        ))}
        <input
          className="lex-terms__input"
          value={draft}
          disabled={disabled}
          placeholder={terms.length === 0 ? '输入同义词后回车（失焦也可提交）' : '继续添加…'}
          onChange={event => {
            setDraft(event.target.value);
            if (hint) {
              setHint(null);
            }
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
              event.preventDefault();
              commit();
            } else if (event.key === 'Backspace' && !draft && terms.length > 0 && !disabled) {
              onChange(terms.slice(0, -1));
            }
          }}
          onBlur={commit}
        />
      </div>
      {hint && <div className="lex-terms__hint">{hint}</div>}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 字段优先级 / 归类编辑：紧凑标签流，拖拽调整主字段顺序，拖拽在主字段与辅助字段间移动
// ---------------------------------------------------------------------------

type FieldBucket = 'main' | 'aux';

interface DropTarget {
  list: FieldBucket;
  index: number;
}

interface DragItem {
  name: string;
  list: FieldBucket;
}

interface FieldPriorityEditorProps {
  canonicalFields: string[];
  auxiliaryFields: string[];
  disabled?: boolean;
  adding: boolean;
  onAddEnd: () => void;
  onChange: (canonicalFields: string[], auxiliaryFields: string[]) => void;
}

const fieldKey = (value: string): string => value.trim().toLowerCase();

const FieldPriorityEditor: React.FC<FieldPriorityEditorProps> = ({
  canonicalFields,
  auxiliaryFields,
  disabled,
  adding,
  onAddEnd,
  onChange
}) => {
  const [newName, setNewName] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const [dragging, setDragging] = useState<DragItem | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const draggingRef = useRef<DragItem | null>(null);
  const dropTargetRef = useRef<DropTarget | null>(null);
  const cancelAddRef = useRef(false);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const auxKeys = useMemo(() => new Set(auxiliaryFields.map(fieldKey)), [auxiliaryFields]);
  const mainFields = useMemo(
    () => canonicalFields.filter(field => !auxKeys.has(fieldKey(field))),
    [canonicalFields, auxKeys]
  );
  const auxFields = useMemo(
    () => canonicalFields.filter(field => auxKeys.has(fieldKey(field))),
    [canonicalFields, auxKeys]
  );
  const totalFields = mainFields.length + auxFields.length;
  const latestRef = useRef({ mainFields, auxFields, disabled, onChange });
  latestRef.current = { mainFields, auxFields, disabled, onChange };

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  useEffect(() => {
    if (adding) {
      setNewName('');
      setHint(null);
      cancelAddRef.current = false;
    }
  }, [adding]);

  const commitNewField = (): void => {
    if (disabled) {
      return;
    }
    const raw = newName.trim();
    if (!raw) {
      onAddEnd();
      return;
    }
    const key = fieldKey(raw);
    if (canonicalFields.some(field => fieldKey(field) === key)) {
      setHint(`字段「${raw}」已存在，未重复添加`);
      setNewName('');
      return;
    }
    onChange([...canonicalFields, raw], auxiliaryFields);
    setNewName('');
    setHint(null);
    onAddEnd();
  };

  const removeFieldByName = (name: string): void => {
    const key = fieldKey(name);
    onChange(
      canonicalFields.filter(field => fieldKey(field) !== key),
      auxiliaryFields.filter(field => fieldKey(field) !== key)
    );
  };

  const updateDropTarget = (target: DropTarget | null): void => {
    if (
      dropTargetRef.current?.list === target?.list
      && dropTargetRef.current?.index === target?.index
    ) {
      return;
    }
    dropTargetRef.current = target;
    setDropTarget(target);
  };

  const applyDrop = (
    drag: DragItem,
    target: DropTarget,
    mainFieldsNow: string[],
    auxFieldsNow: string[],
    applyChange: (canonicalFields: string[], auxiliaryFields: string[]) => void
  ): void => {
    const key = fieldKey(drag.name);
    const nextMain = mainFieldsNow.filter(field => fieldKey(field) !== key);
    const nextAux = auxFieldsNow.filter(field => fieldKey(field) !== key);
    let insertIndex = target.index;
    if (drag.list === target.list) {
      const sourceList = drag.list === 'main' ? mainFieldsNow : auxFieldsNow;
      const sourceIndex = sourceList.findIndex(field => fieldKey(field) === key);
      if (sourceIndex >= 0 && sourceIndex < insertIndex) {
        insertIndex -= 1;
      }
    }
    if (target.list === 'main') {
      const at = Math.max(0, Math.min(insertIndex, nextMain.length));
      nextMain.splice(at, 0, drag.name);
    } else {
      const at = Math.max(0, Math.min(insertIndex, nextAux.length));
      nextAux.splice(at, 0, drag.name);
    }
    applyChange([...nextMain, ...nextAux], nextAux);
  };

  const computeDropTarget = (clientX: number, clientY: number): DropTarget | null => {
    const root = editorRef.current;
    if (!root) {
      return null;
    }
    const groups = Array.from(root.querySelectorAll<HTMLElement>('[data-field-group]'));
    for (const group of groups) {
      const groupRect = group.getBoundingClientRect();
      if (clientX < groupRect.left || clientX > groupRect.right
        || clientY < groupRect.top || clientY > groupRect.bottom) {
        continue;
      }
      const bucket = group.dataset.fieldGroup as FieldBucket;
      const fallback = bucket === 'main' ? latestRef.current.mainFields.length : latestRef.current.auxFields.length;
      const chips = Array.from(group.querySelectorAll<HTMLElement>('[data-drag-list]'));
      let index = fallback;
      for (const chip of chips) {
        const rect = chip.getBoundingClientRect();
        const chipIndex = Number(chip.dataset.dragIndex);
        if (clientY < rect.top) {
          index = chipIndex;
          break;
        }
        if (clientY <= rect.bottom && clientX < rect.left + rect.width / 2) {
          index = chipIndex;
          break;
        }
      }
      return { list: bucket, index };
    }
    return null;
  };

  const beginPointerDrag = (event: React.PointerEvent<HTMLDivElement>, name: string, list: FieldBucket): void => {
    if (disabled || event.button !== 0) {
      return;
    }
    if ((event.target as HTMLElement).closest('button')) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const item: DragItem = { name, list };
    const startX = event.clientX;
    const startY = event.clientY;
    let active = false;
    draggingRef.current = item;
    setDragging(item);
    updateDropTarget(null);

    const handleMove = (moveEvent: PointerEvent): void => {
      if (!active) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 4) {
          return;
        }
        active = true;
      }
      moveEvent.preventDefault();
      updateDropTarget(computeDropTarget(moveEvent.clientX, moveEvent.clientY));
    };

    const handleUp = (): void => {
      const target = dropTargetRef.current;
      const latest = latestRef.current;
      if (active && target && !latest.disabled) {
        applyDrop(item, target, latest.mainFields, latest.auxFields, latest.onChange);
      }
      cleanup();
    };

    const handleCancel = (): void => {
      cleanup();
    };

    const cleanup = (): void => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleCancel);
      dragCleanupRef.current = null;
      draggingRef.current = null;
      setDragging(null);
      updateDropTarget(null);
    };

    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleCancel);
  };

  const renderChip = (name: string, list: FieldBucket, index: number): React.ReactNode => {
    const isDragging = dragging?.name === name && dragging.list === list;
    const dropBefore = dropTarget?.list === list && dropTarget.index === index;
    const dropAfter = dropTarget?.list === list && dropTarget.index === index + 1;
    return (
      <div
        key={`${list}-${name}-${index}`}
        className={`lex-field-chip ${list === 'aux' ? 'lex-field-chip--aux' : ''} ${isDragging ? 'lex-field-chip--dragging' : ''} ${dropBefore ? 'lex-field-chip--drop-before' : ''} ${dropAfter ? 'lex-field-chip--drop-after' : ''}`}
        data-drag-list={list}
        data-drag-index={index}
        title={disabled ? undefined : '拖拽调整顺序，或拖到另一组'}
        onPointerDown={event => beginPointerDrag(event, name, list)}
      >
        {!disabled && <GripVertical size={11} className="lex-drag-handle" />}
        {list === 'main' && <span className="lex-field-pill__order">{index + 1}</span>}
        <span className="lex-field-pill__name">{name}</span>
        {!disabled && (
          <button
            type="button"
            className="lex-mini-btn lex-mini-btn--danger"
            title="移除字段"
            onClick={() => removeFieldByName(name)}
          >
            <X size={10} />
          </button>
        )}
      </div>
    );
  };

  const mainDropActive = dropTarget?.list === 'main';
  const auxDropActive = dropTarget?.list === 'aux';

  return (
    <div className="lex-priority-editor" ref={editorRef}>
      <div
        className={`lex-field-group ${mainDropActive ? 'lex-field-group--active' : ''}`}
        data-field-group="main"
      >
        <div className="lex-subhead">主字段 · 靠前优先级更高（拖拽排序，可拖到辅助字段）</div>
        <div className="lex-field-chips">
          {mainFields.map((name, index) => renderChip(name, 'main', index))}
          {adding && !disabled && (
            <span className="lex-field-chip lex-field-chip--input">
              <input
                className="lex-field-chip__input"
                value={newName}
                autoFocus
                placeholder="输入字段名，回车确认"
                onChange={event => {
                  setNewName(event.target.value);
                  if (hint) {
                    setHint(null);
                  }
                }}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitNewField();
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    cancelAddRef.current = true;
                    onAddEnd();
                  }
                }}
                onBlur={() => {
                  if (cancelAddRef.current) {
                    cancelAddRef.current = false;
                    return;
                  }
                  commitNewField();
                }}
              />
            </span>
          )}
          {mainFields.length === 0 && !(adding && !disabled) && (
            <span className="lex-field-chips__empty">
              {dragging?.list === 'aux' ? '拖到这里设为主字段' : '暂无主字段，点击上方「添加字段」'}
            </span>
          )}
        </div>
      </div>
      {totalFields > 0 && mainFields.length === 0 && (
        <div className="lex-inline-warning">
          <AlertTriangle size={12} />
          <span>主字段不能为空，请至少保留或拖回一个主字段供问数匹配。</span>
        </div>
      )}
      {hint && <div className="lex-terms__hint">{hint}</div>}
      <div
        className={`lex-field-group lex-field-group--aux ${auxDropActive ? 'lex-field-group--active' : ''}`}
        data-field-group="aux"
      >
        <div className="lex-subhead lex-subhead--aux">辅助字段 · 不参与问数匹配（把主字段拖到这里）</div>
        <div className="lex-field-chips">
          {auxFields.map((name, index) => renderChip(name, 'aux', index))}
          {auxFields.length === 0 && (
            <span className="lex-field-chips__empty">
              {dragging?.list === 'main' ? '松手放到这里作为辅助字段' : '暂无辅助字段，可从主字段拖入'}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};

const InlineViolations: React.FC<{ items: LexiconViolation[] }> = ({ items }) => {
  if (items.length === 0) {
    return null;
  }
  return (
    <ul className="lex-row-violations">
      {items.map((item, index) => (
        <li
          key={`${item.code}-${index}`}
          className={item.severity === 'error' ? 'lex-row-violation--error' : 'lex-row-violation--warning'}
        >
          {item.message}
        </li>
      ))}
    </ul>
  );
};

const LexiconManagementTab: React.FC<LexiconManagementTabProps> = ({ onOpenPublish, onDirtyChange }) => {
  const [meta, setMeta] = useState<LexiconMeta | null>(null);
  const [head, setHead] = useState<LexiconHead | null>(null);
  const [content, setContent] = useState<LexiconContent | null>(null);
  const [savedSignature, setSavedSignature] = useState('');
  const [initialized, setInitialized] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [violations, setViolations] = useState<LexiconViolation[]>([]);
  const [conflict, setConflict] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [synonymFilter, setSynonymFilter] = useState('');
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [domains, setDomains] = useState<string[]>([]);
  const [activeDomain, setActiveDomain] = useState<string>(DEFAULT_LEXICON_DOMAIN);
  const [newDomain, setNewDomain] = useState('');
  const [domainError, setDomainError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [addingFieldIndex, setAddingFieldIndex] = useState<number | null>(null);

  const load = useCallback(async (domain: string, showSpinner = true): Promise<void> => {
    if (showSpinner) {
      setInitialLoading(true);
    }
    setError(null);
    setConflict(false);
    setPermissionDenied(false);
    try {
      const domainsRes = await lexiconApi.domains();
      const nextDomains = domainsRes.data ?? [];
      setDomains(nextDomains);
      const metaRes = await lexiconApi.meta(domain);
      const nextMeta = metaRes.data;
      setMeta(nextMeta);
      if (!nextMeta || !nextMeta.initialized) {
        setHead(null);
        setContent(null);
        setSavedSignature('');
        setInitialized(false);
        setViolations([]);
        return;
      }
      try {
        const headRes = await lexiconApi.head(domain);
        const nextHead = headRes.data;
        setHead(nextHead);
        const cloned = cloneLexiconContent(
          nextHead.content ?? emptyLexiconContent(nextMeta.contractVersion, domain)
        );
        setContent(cloned);
        setSavedSignature(lexiconContentSignature(cloned));
        setInitialized(true);
        setViolations([]);
      } catch (headError) {
        if (headError instanceof ApiError && headError.code === 404) {
          setHead(null);
          setContent(null);
          setSavedSignature('');
          setInitialized(false);
          setViolations([]);
          return;
        }
        throw headError;
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 403) {
        setPermissionDenied(true);
        setError('当前角色无权访问术语词典管理（需要「超级管理员」或「运维工程师」角色）');
      } else {
        setError(describeError(err));
      }
      setHead(null);
      setContent(null);
      setSavedSignature('');
      setInitialized(false);
    } finally {
      if (showSpinner) {
        setInitialLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(activeDomain, true);
  }, [load, activeDomain]);

  const dirty = useMemo(
    () => Boolean(content && head) && lexiconContentSignature(content) !== savedSignature,
    [content, head, savedSignature]
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  useEffect(() => {
    if (!dirty) {
      return;
    }
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [dirty]);

  const busy = busyAction !== null;
  const canEdit = Boolean(content && initialized && !permissionDenied);
  const editDisabled = !canEdit || busy;

  const applyContent = (updater: (current: LexiconContent) => LexiconContent): void => {
    setContent(prev => (prev ? updater(prev) : prev));
    setViolations([]);
  };

  // ------------------------------ 同义词表操作 ------------------------------

  const updateSynonym = (index: number, patch: Partial<LexiconSynonymGroup>): void => {
    applyContent(prev => ({
      ...prev,
      synonyms: (prev.synonyms ?? []).map((group, i) => (i === index ? { ...group, ...patch } : group))
    }));
  };

  const addSynonym = (): void => {
    applyContent(prev => ({
      ...prev,
      synonyms: [...(prev.synonyms ?? []), { name: '', terms: [] }]
    }));
    setSynonymFilter('');
  };

  const removeSynonym = (index: number): void => {
    applyContent(prev => ({
      ...prev,
      synonyms: (prev.synonyms ?? []).filter((_, i) => i !== index)
    }));
  };

  const moveSynonym = (index: number, delta: number): void => {
    const list = content?.synonyms ?? [];
    const target = index + delta;
    if (target < 0 || target >= list.length) {
      return;
    }
    applyContent(prev => {
      const next = [...(prev.synonyms ?? [])];
      [next[index], next[target]] = [next[target], next[index]];
      return { ...prev, synonyms: next };
    });
  };

  // ------------------------------ 字段名映射操作 ------------------------------

  const updateField = (index: number, patch: Partial<LexiconFieldMapping>): void => {
    applyContent(prev => ({
      ...prev,
      fields: (prev.fields ?? []).map((field, i) => (i === index ? { ...field, ...patch } : field))
    }));
  };

  const addField = (): void => {
    setAddingFieldIndex(null);
    applyContent(prev => ({
      ...prev,
      fields: [...(prev.fields ?? []), { concept: '', canonicalFields: [], auxiliaryFields: [] }]
    }));
  };

  const removeField = (index: number): void => {
    setAddingFieldIndex(current => (current === index ? null : current));
    applyContent(prev => ({
      ...prev,
      fields: (prev.fields ?? []).filter((_, i) => i !== index)
    }));
  };

  const moveField = (index: number, delta: number): void => {
    const list = content?.fields ?? [];
    const target = index + delta;
    if (target < 0 || target >= list.length) {
      return;
    }
    applyContent(prev => {
      const next = [...(prev.fields ?? [])];
      [next[index], next[target]] = [next[target], next[index]];
      return { ...prev, fields: next };
    });
  };

  const setFieldFields = (
    index: number,
    canonicalFields: string[],
    auxiliaryFields: string[]
  ): void => {
    const canonicalKeys = new Set(canonicalFields.map(field => fieldKey(field)));
    applyContent(prev => ({
      ...prev,
      fields: (prev.fields ?? []).map((field, i) => {
        if (i !== index) {
          return field;
        }
        return {
          ...field,
          canonicalFields,
          auxiliaryFields: auxiliaryFields.filter(aux => canonicalKeys.has(fieldKey(aux)))
        };
      })
    }));
  };

  // ------------------------------ 远程动作 ------------------------------

  const handleValidate = async (): Promise<void> => {
    if (!content || busy) {
      return;
    }
    setBusyAction('validate');
    setError(null);
    setNotice(null);
    setConflict(false);
    try {
      const payload = buildLexiconPayload({ ...content, businessDomain: activeDomain }, meta?.contractVersion);
      const res = await lexiconApi.validate(payload);
      const nextViolations = res.data?.violations ?? [];
      setViolations(nextViolations);
      const errorViolations = nextViolations.filter(item => item.severity === 'error');
      if (!res.data?.valid || errorViolations.length > 0) {
        setError(`校验未通过：${errorViolations.length} 个错误${nextViolations.length > errorViolations.length ? `、${nextViolations.length - errorViolations.length} 条提示` : ''}`);
      } else if (nextViolations.length > 0) {
        setNotice(`校验通过（${nextViolations.length} 条非阻断提示）`);
      } else {
        setNotice('校验通过');
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSave = async (): Promise<void> => {
    if (!content || !meta || busy) {
      return;
    }
    setBusyAction('save');
    setError(null);
    setNotice(null);
    setConflict(false);
    try {
      const payload = buildLexiconPayload({ ...content, businessDomain: activeDomain }, meta.contractVersion);
      const check = await lexiconApi.validate(payload);
      const nextViolations = check.data?.violations ?? [];
      setViolations(nextViolations);
      if (!check.data?.valid || hasErrorViolations(nextViolations)) {
        setError('校验未通过，未保存草稿');
        return;
      }
      const res = await lexiconApi.saveDraft(payload, head?.contentHash ?? undefined);
      const outcome = res.data;
      setNotice(`草稿已保存：V${outcome.assetVersion}${outcome.created ? '（已创建草稿）' : ''}`);
      await load(activeDomain, false);
    } catch (err) {
      if (err instanceof ApiError && err.code === 409) {
        setConflict(true);
        setViolations([]);
        setError('内容已被他人修改，请刷新后重试；当前编辑内容不会被覆盖。');
      } else if (err instanceof ApiError && err.code === 400) {
        const nextViolations = extractLexiconViolations(err);
        if (nextViolations.length > 0) {
          setViolations(nextViolations);
          setError(err.message || '语义词典校验未通过');
        } else {
          setError(describeError(err));
        }
      } else {
        setError(describeError(err));
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleApprove = async (): Promise<void> => {
    if (!head || busy) {
      return;
    }
    if (!window.confirm(`确认审批术语词典 V${head.assetVersion}？审批后进入待发布，生效仍需在发布中心执行全局发布。`)) {
      return;
    }
    setBusyAction('approve');
    setError(null);
    setNotice(null);
    setConflict(false);
    try {
      const res = await lexiconApi.approve(head.assetVersion, head.contentHash ?? undefined, activeDomain);
      setNotice(`V${res.data.assetVersion} 已审批，已进入待发布；请前往发布中心完成全局发布。`);
      await load(activeDomain, false);
    } catch (err) {
      if (err instanceof ApiError && err.code === 409) {
        setConflict(true);
        setError(`状态或版本冲突：${err.message}。请刷新最新版本后再操作，系统不会自动覆盖。`);
      } else {
        setError(describeError(err));
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportDefault = async (): Promise<void> => {
    if (busy) {
      return;
    }
    if (!window.confirm(`确认在业务域「${activeDomain}」从内置默认配置初始化术语词典？将创建 V1 草稿，后续仍需校对、审批并发布。`)) {
      return;
    }
    setBusyAction('import');
    setError(null);
    setNotice(null);
    try {
      const res = await lexiconApi.importDefault(activeDomain);
      setNotice(`已从默认配置创建草稿 V${res.data.assetVersion}，请校对后保存、审批并发布`);
      await load(activeDomain, false);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefresh = async (): Promise<void> => {
    if (busy) {
      return;
    }
    if (dirty && !window.confirm('当前有未保存修改，刷新将丢弃这些修改，是否继续？')) {
      return;
    }
    setBusyAction('refresh');
    setNotice(null);
    try {
      await load(activeDomain, false);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchDomain = (nextDomain: string): boolean => {
    if (nextDomain === activeDomain || busy) {
      return false;
    }
    if (dirty && !window.confirm('当前有未保存修改，切换业务域将丢弃这些修改，是否继续？')) {
      return false;
    }
    setActiveDomain(nextDomain);
    setNewDomain('');
    setDomainError(null);
    setNotice(null);
    setError(null);
    setViolations([]);
    return true;
  };

  const closeCreateDialog = (): void => {
    if (busy) {
      return;
    }
    setCreateOpen(false);
    setNewDomain('');
    setDomainError(null);
  };

  const handleCreateDomain = async (): Promise<void> => {
    if (busy) {
      return;
    }
    const { domain, error: domainValidationError } = normalizeLexiconDomain(newDomain);
    if (!domain || domainValidationError) {
      setDomainError(domainValidationError);
      return;
    }
    if (Array.from(new Set([DEFAULT_LEXICON_DOMAIN, ...domains])).includes(domain)) {
      setCreateOpen(false);
      setNewDomain('');
      setDomainError(null);
      handleSwitchDomain(domain);
      return;
    }
    if (dirty && !window.confirm('当前有未保存修改，创建业务域将丢弃这些修改，是否继续？')) {
      return;
    }
    setBusyAction('create-domain');
    setDomainError(null);
    setError(null);
    setNotice(null);
    try {
      // 新业务域通过内置默认种子创建首份草稿（空内容无法通过后端词典校验）
      const res = await lexiconApi.importDefault(domain);
      setNotice(`已创建业务域「${domain}」的词典草稿 V${res.data.assetVersion}（${res.data.assetId}）`);
      setNewDomain('');
      setCreateOpen(false);
      setActiveDomain(domain);
      const domainsRes = await lexiconApi.domains();
      setDomains(domainsRes.data ?? []);
    } catch (err) {
      // 409：后端已存在该业务域词典（列表尚未刷新），直接切换过去
      if (err instanceof ApiError && err.code === 409) {
        setNewDomain('');
        setCreateOpen(false);
        const domainsRes = await lexiconApi.domains();
        setDomains(domainsRes.data ?? []);
        handleSwitchDomain(domain);
      } else {
        setDomainError(describeError(err));
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestore = (restored: LexiconContent, assetVersion: number): void => {
    if (dirty && !window.confirm(`载入 V${assetVersion} 会覆盖当前编辑器中未保存的修改，是否继续？`)) {
      return;
    }
    setContent(cloneLexiconContent(restored));
    setViolations([]);
    setConflict(false);
    setError(null);
    setVersionsOpen(false);
    setNotice(`已载入 V${assetVersion} 内容到编辑器；保存草稿后按规则更新草稿或派生新草稿，需重新校验与审批。`);
  };

  const locateViolation = (violation: LexiconViolation): void => {
    const target = parseViolationTarget(violation.path);
    const domId = target.section === 'general' || target.index === null
      ? 'lexicon-top-anchor'
      : `lex-${target.section}-${target.index}`;
    const scrollToTarget = (): void => {
      const element = document.getElementById(domId);
      if (!element) {
        return;
      }
      element.scrollIntoView({ behavior: 'smooth', block: 'center' });
      element.classList.add('lex-flash');
      window.setTimeout(() => element.classList.remove('lex-flash'), 1400);
    };
    if (target.section === 'synonyms' && synonymFilter) {
      setSynonymFilter('');
      window.setTimeout(scrollToTarget, 0);
    } else {
      scrollToTarget();
    }
  };

  // ------------------------------ 派生数据 ------------------------------

  const domainOptions = useMemo(
    () => Array.from(new Set([DEFAULT_LEXICON_DOMAIN, ...domains])).sort((a, b) =>
      a === DEFAULT_LEXICON_DOMAIN ? -1 : b === DEFAULT_LEXICON_DOMAIN ? 1 : a.localeCompare(b)
    ),
    [domains]
  );

  const synonymNameKeys = useMemo(() => {
    const keys = new Set<string>();
    (content?.synonyms ?? []).forEach(group => {
      const key = (group.name ?? '').trim().toLowerCase();
      if (key) {
        keys.add(key);
      }
    });
    return keys;
  }, [content?.synonyms]);

  const filteredSynonyms = useMemo(() => {
    const all = content?.synonyms ?? [];
    const entries = all.map((group, index) => ({ group, index }));
    const needle = synonymFilter.trim().toLowerCase();
    if (!needle) {
      return entries;
    }
    return entries.filter(({ group }) => (
      (group.name ?? '').toLowerCase().includes(needle)
      || (group.terms ?? []).some(term => term.toLowerCase().includes(needle))
    ));
  }, [content?.synonyms, synonymFilter]);

  const publishedUpToDate = Boolean(
    head
    && head.latestPublish
    && head.latestPublish.publishVersion !== null
    && head.latestPublish.assetVersion === head.assetVersion
  );

  const headStateText = !head
    ? ''
    : head.state === 'draft'
      ? '草稿'
      : publishedUpToDate
        ? '已发布'
        : '已审批';

  const publishText = !head
    ? ''
    : publishedUpToDate
      ? `已进入发布版 P${head.latestPublish?.publishVersion}`
      : head.latestPublish?.publishVersion != null
        ? head.latestPublish.assetVersion != null
          ? `最近发布版 P${head.latestPublish.publishVersion} 引用 V${head.latestPublish.assetVersion}，当前头尚未发布`
          : `最近发布版 P${head.latestPublish.publishVersion} 未包含词典`
        : '尚未产生发布版';

  const errorViolationCount = violations.filter(item => item.severity === 'error').length;
  const warningViolationCount = violations.length - errorViolationCount;

  // ------------------------------ 渲染 ------------------------------

  const domainControls = (
    <>
      <span className="lex-domain-bar__label">业务域</span>
      <div className="lex-select-wrap">
        <select
          className="lex-select"
          value={activeDomain}
          disabled={busy}
          aria-label="业务域"
          title="选择业务域（common 参与问数检索，其余业务域用于语义管理沉淀）"
          onChange={event => {
            if (!handleSwitchDomain(event.target.value)) {
              event.target.value = activeDomain;
            }
          }}
        >
          {domainOptions.map(domain => (
            <option key={domain} value={domain}>
              {domain === DEFAULT_LEXICON_DOMAIN ? `${domain}（问数）` : domain}
            </option>
          ))}
        </select>
        <ChevronDown size={12} className="lex-select__arrow" />
      </div>
      <button
        type="button"
        className="lex-btn lex-btn--sm lex-btn--primary"
        disabled={busy}
        title="创建新的业务域术语字典"
        onClick={() => {
          setNewDomain('');
          setDomainError(null);
          setCreateOpen(true);
        }}
      >
        {busyAction === 'create-domain' ? <RefreshCw size={12} className="lex-spin" /> : <Plus size={12} />}
        创建字典
      </button>
    </>
  );

  const domainBar = (
    <div className="lex-header">
      <div className="lex-header__domain">{domainControls}</div>
    </div>
  );

  const createDialog = createOpen ? (
    <div
      className="lex-modal__overlay"
      onMouseDown={event => {
        if (event.target === event.currentTarget) {
          closeCreateDialog();
        }
      }}
    >
      <div className="lex-modal lex-modal--sm" role="dialog" aria-modal="true" aria-label="创建术语字典">
        <div className="lex-modal__header">
          <div className="lex-modal__title-wrap">
            <div className="lex-modal__title"><Plus size={14} /> 创建术语字典</div>
            <div className="lex-modal__subtitle">资产 ID = lexicon:&lt;业务域编码&gt;，将从默认种子创建首份草稿</div>
          </div>
          <button
            type="button"
            className="lex-icon-btn lex-icon-btn--sm"
            title="关闭"
            aria-label="关闭"
            disabled={busyAction === 'create-domain'}
            onClick={closeCreateDialog}
          >
            <X size={14} />
          </button>
        </div>
        <div className="lex-create-dialog__body">
          <label className="lex-create-dialog__label" htmlFor="lex-create-domain-input">业务域编码</label>
          <input
            id="lex-create-domain-input"
            className={`lex-input ${domainError ? 'lex-input--error' : ''}`}
            value={newDomain}
            autoFocus
            disabled={busyAction === 'create-domain'}
            placeholder="例如 marketing、supply_chain"
            onChange={event => {
              setNewDomain(event.target.value);
              if (domainError) {
                setDomainError(null);
              }
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void handleCreateDomain();
              } else if (event.key === 'Escape') {
                closeCreateDialog();
              }
            }}
          />
          {domainError && (
            <div className="lex-create-dialog__error">
              <AlertCircle size={12} />
              <span>{domainError}</span>
            </div>
          )}
          <div className="lex-create-dialog__hint">
            仅 common 域参与问数检索，其他业务域用于语义管理沉淀；编码不能包含冒号、斜杠或空白，最长 64 个字符。
          </div>
        </div>
        <div className="lex-create-dialog__footer">
          <button
            type="button"
            className="lex-btn"
            disabled={busyAction === 'create-domain'}
            onClick={closeCreateDialog}
          >
            取消
          </button>
          <button
            type="button"
            className="lex-btn lex-btn--primary"
            disabled={busyAction === 'create-domain'}
            onClick={() => void handleCreateDomain()}
          >
            {busyAction === 'create-domain' ? <RefreshCw size={13} className="lex-spin" /> : <Plus size={13} />}
            创建
          </button>
        </div>
      </div>
    </div>
  ) : null;

  if (initialLoading) {
    return (
      <div className="lexicon-tab">
        <div className="lexicon-empty">
          <RefreshCw size={20} className="lex-spin" />
          <div className="lexicon-empty__title">术语词典加载中…</div>
        </div>
      </div>
    );
  }

  if (permissionDenied) {
    return (
      <div className="lexicon-tab">
        <div className="lexicon-empty">
          <AlertCircle size={24} />
          <div className="lexicon-empty__title">无法访问术语词典</div>
          <div className="lexicon-empty__desc">
            {error ?? '当前角色无权访问术语词典管理（需要「超级管理员」或「运维工程师」角色）'}
          </div>
          <button type="button" className="lex-btn" onClick={() => void load(activeDomain, true)}>
            <RefreshCw size={13} /> 重试
          </button>
        </div>
      </div>
    );
  }

  if (!initialized && error) {
    return (
      <div className="lexicon-tab">
        <div className="lexicon-empty">
          <AlertCircle size={24} />
          <div className="lexicon-empty__title">术语词典加载失败</div>
          <div className="lexicon-empty__desc">{error}</div>
          <button type="button" className="lex-btn" onClick={() => void load(activeDomain, true)}>
            <RefreshCw size={13} /> 重试
          </button>
        </div>
      </div>
    );
  }

  if (!initialized) {
    return (
      <div className="lexicon-tab">
        {domainBar}
        {createDialog}
        <div className="lexicon-empty">
          <BookOpen size={26} />
          <div className="lexicon-empty__title">业务域「{activeDomain}」尚未初始化术语词典</div>
          <div className="lexicon-empty__desc">
            术语词典按业务域管理（资产 ID = lexicon:{activeDomain}）。
            {activeDomain === DEFAULT_LEXICON_DOMAIN
              ? ' common 域词典用于问数检索的同义词扩展、问题兜底拆词与业务词提示；'
              : ' 该业务域词典用于语义管理沉淀，不参与问数检索；'}
            可从内置默认配置创建首份草稿，或在上方输入业务域编码创建空白字典。
          </div>
          {meta && (
            <div className="lexicon-empty__meta">契约版本 {meta.contractVersion} · 资产 {meta.assetId}</div>
          )}
          {error && (
            <div className="lex-notice lex-notice--error">
              <AlertCircle size={13} /><span>{error}</span>
            </div>
          )}
          {notice && (
            <div className="lex-notice lex-notice--ok">
              <CheckCircle2 size={13} /><span>{notice}</span>
            </div>
          )}
          <button
            type="button"
            className="lex-btn lex-btn--primary"
            disabled={busy}
            onClick={() => void handleImportDefault()}
          >
            {busyAction === 'import' ? <RefreshCw size={13} className="lex-spin" /> : <UploadCloud size={13} />}
            从默认配置初始化
          </button>
        </div>
      </div>
    );
  }

  if (!head || !content) {
    return (
      <div className="lexicon-tab">
        <div className="lexicon-empty">
          <AlertCircle size={24} />
          <div className="lexicon-empty__title">术语词典数据不可用</div>
          <button type="button" className="lex-btn" onClick={() => void load(activeDomain, true)}>
            <RefreshCw size={13} /> 重试
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="lexicon-tab">
      {createDialog}
      <div id="lexicon-top-anchor" />
      <div className="lex-header">
        <div className="lex-header__domain">{domainControls}</div>
        <div className="lexicon-tab__status">
          <div className="lexicon-tab__heading">
            <BookOpen size={14} />
            <span className="lexicon-tab__title">术语词典</span>
            <span className={`lex-badge ${head.state === 'draft' ? 'lex-badge--draft' : 'lex-badge--approved'}`}>
              {headStateText}
            </span>
            {dirty && <span className="lex-badge lex-badge--dirty">未保存修改</span>}
          </div>
          <div className="lexicon-tab__meta">
            <span>版本 <b>V{head.assetVersion}</b></span>
            <span>业务域 <b>{head.businessDomain}</b></span>
            <span title={head.contentHash ?? ''}>指纹 <b>{(head.contentHash ?? '—').slice(0, 12)}</b></span>
            <span>更新 <b>{formatLexiconTime(head.updateTime)}</b></span>
            <span>更新人 <b>{head.updateBy ?? '—'}</b></span>
            <span className={publishedUpToDate ? 'lex-meta-ok' : 'lex-meta-warn'}>{publishText}</span>
          </div>
        </div>
        <div className="lexicon-tab__actions">
          <button
            type="button"
            className="lex-btn"
            disabled={busy}
            title="调用试校验，不落库"
            onClick={() => void handleValidate()}
          >
            {busyAction === 'validate' ? <RefreshCw size={13} className="lex-spin" /> : <ListChecks size={13} />} 校验
          </button>
          <button
            type="button"
            className="lex-btn lex-btn--primary"
            disabled={busy || !dirty}
            title={dirty
              ? head.state === 'draft' ? '保存草稿' : '当前头已审批/已发布，保存将派生新草稿'
              : '没有未保存的修改'}
            onClick={() => void handleSave()}
          >
            {busyAction === 'save' ? <RefreshCw size={13} className="lex-spin" /> : <Save size={13} />}
            {head.state === 'draft' ? '保存草稿' : '创建新草稿'}
          </button>
          <button
            type="button"
            className="lex-btn"
            disabled={busy || head.state !== 'draft' || dirty}
            title={head.state !== 'draft'
              ? '当前头不是草稿，无需审批'
              : dirty ? '有未保存修改，请先保存草稿' : '审批当前草稿，进入待发布'}
            onClick={() => void handleApprove()}
          >
            {busyAction === 'approve' ? <RefreshCw size={13} className="lex-spin" /> : <ShieldCheck size={13} />} 审批
          </button>
          <button
            type="button"
            className="lex-btn"
            disabled={busy}
            title="查看版本历史、结构化对比并载入历史版本"
            onClick={() => setVersionsOpen(true)}
          >
            <History size={13} /> 版本历史
          </button>
          <button
            type="button"
            className="lex-btn"
            disabled={busy || !onOpenPublish}
            title="前往发布中心查看待发布条目与预检，并执行全局发布"
            onClick={() => onOpenPublish?.()}
          >
            <UploadCloud size={13} /> 去发布
          </button>
          <button
            type="button"
            className="lex-icon-btn"
            disabled={busy}
            title="刷新当前头"
            aria-label="刷新当前头"
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={14} className={busyAction === 'refresh' ? 'lex-spin' : ''} />
          </button>
        </div>
      </div>

      {error && (
        <div className="lex-notice lex-notice--error">
          <AlertCircle size={13} />
          <span>{error}</span>
          {conflict && (
            <button
              type="button"
              className="lex-link-btn lex-notice__action"
              disabled={busy}
              onClick={() => void handleRefresh()}
            >
              刷新最新内容
            </button>
          )}
        </div>
      )}
      {notice && (
        <div className="lex-notice lex-notice--ok">
          <CheckCircle2 size={13} /><span>{notice}</span>
        </div>
      )}
      {violations.length > 0 && (
        <div className="lex-violations" role="status">
          <div className="lex-violations__head">
            <AlertTriangle size={13} />
            <span>校验结果：{errorViolationCount} 个错误 · {warningViolationCount} 条提示（点击条目定位）</span>
          </div>
          <ul className="lex-violations__list">
            {violations.map((violation, index) => (
              <li key={`${violation.path}-${violation.code}-${index}`}>
                <button
                  type="button"
                  className={`lex-violation lex-violation--${violation.severity === 'error' ? 'error' : 'warning'}`}
                  onClick={() => locateViolation(violation)}
                >
                  <span className="lex-violation__sev">{violation.severity === 'error' ? '错误' : '提示'}</span>
                  <span className="lex-violation__path">{violation.path}</span>
                  <span className="lex-violation__message">{violation.message}</span>
                  <span className="lex-violation__code">{violation.code}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="lexicon-tab__body">
        <section className="lex-section">
          <div className="lex-section__head">
            <div className="lex-section__title-wrap">
              <h3 className="lex-section__title">同义词表</h3>
              <span className="lex-section__count">{content.synonyms.length} 组</span>
              <span className="lex-section__hint">
                同义词用于检索关键词扩展、问题兜底拆词与业务词提示；数组顺序即匹配优先级。
              </span>
            </div>
            <div className="lex-section__tools">
              <div className="lex-search">
                <Search size={12} className="lex-search__icon" />
                <input
                  className="lex-input lex-input--search"
                  value={synonymFilter}
                  placeholder="按标准词 / 同义词过滤定位"
                  aria-label="过滤同义词组"
                  onChange={event => setSynonymFilter(event.target.value)}
                />
              </div>
              <button type="button" className="lex-btn lex-btn--sm" disabled={editDisabled} onClick={addSynonym}>
                <Plus size={12} /> 新增词组
              </button>
            </div>
          </div>
          <div className="lex-syn-table">
            <div className="lex-syn-head">
              <span>序号</span>
              <span>标准词 / 分组名</span>
              <span>同义词、别名</span>
              <span>操作</span>
            </div>
            {content.synonyms.length === 0 && (
              <div className="lex-empty-inline">尚未配置同义词组，点击「新增词组」添加。</div>
            )}
            {content.synonyms.length > 0 && filteredSynonyms.length === 0 && (
              <div className="lex-empty-inline">没有匹配「{synonymFilter.trim()}」的词组。</div>
            )}
            {filteredSynonyms.map(({ group, index }) => {
              const rowViolations = violationsForIndex(violations, 'synonyms', index);
              const hasError = rowViolations.some(item => item.severity === 'error');
              const hasWarning = rowViolations.some(item => item.severity !== 'error');
              const nameInvalid = rowViolations.some(item => item.path === `synonyms[${index}].name` && item.severity === 'error');
              const termsInvalid = rowViolations.some(item => item.path.startsWith(`synonyms[${index}].terms`));
              return (
                <div
                  key={index}
                  id={`lex-synonyms-${index}`}
                  className={`lex-syn-row ${hasError ? 'lex-row--error' : hasWarning ? 'lex-row--warn' : ''}`}
                >
                  <div className="lex-syn-cell lex-syn-cell--index">
                    <span className="lex-index-num">#{index + 1}</span>
                  </div>
                  <div className="lex-syn-cell">
                    <input
                      className={`lex-input ${nameInvalid ? 'lex-input--error' : ''}`}
                      value={group.name}
                      disabled={editDisabled}
                      placeholder="标准词 / 分组名"
                      onChange={event => updateSynonym(index, { name: event.target.value })}
                    />
                  </div>
                  <div className="lex-syn-cell">
                    <TermsEditor
                      terms={group.terms ?? []}
                      disabled={editDisabled}
                      invalid={termsInvalid}
                      onChange={next => updateSynonym(index, { terms: next })}
                    />
                  </div>
                  <div className="lex-syn-cell lex-syn-cell--ops">
                    <button
                      type="button"
                      className="lex-icon-btn lex-icon-btn--sm"
                      title="上移（提高优先级）"
                      disabled={editDisabled || index === 0}
                      onClick={() => moveSynonym(index, -1)}
                    >
                      <ChevronUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="lex-icon-btn lex-icon-btn--sm"
                      title="下移"
                      disabled={editDisabled || index === content.synonyms.length - 1}
                      onClick={() => moveSynonym(index, 1)}
                    >
                      <ChevronDown size={13} />
                    </button>
                    <button
                      type="button"
                      className="lex-icon-btn lex-icon-btn--sm lex-icon-btn--danger"
                      title="删除词组"
                      disabled={editDisabled}
                      onClick={() => removeSynonym(index)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  {rowViolations.length > 0 && (
                    <div className="lex-syn-row__violations">
                      <InlineViolations items={rowViolations} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        <section className="lex-section">
          <div className="lex-section__head">
            <div className="lex-section__title-wrap">
              <h3 className="lex-section__title">字段名映射</h3>
              <span className="lex-section__count">{content.fields.length} 个概念</span>
              <span className="lex-section__hint">
                把业务概念（中文名）对应到实际字段：主字段靠前优先级更高，拖拽即可调整顺序或拖入辅助字段。
              </span>
            </div>
            <div className="lex-section__tools">
              <button type="button" className="lex-btn lex-btn--sm" disabled={editDisabled} onClick={addField}>
                <Plus size={12} /> 新增概念
              </button>
            </div>
          </div>
          <datalist id="lex-concept-options">
            {content.synonyms.map((group, index) => (
              group.name.trim() ? <option key={`${group.name}-${index}`} value={group.name.trim()} /> : null
            ))}
          </datalist>
          {content.fields.length === 0 && (
            <div className="lex-empty-inline">尚未配置字段名映射，点击「新增概念」添加。</div>
          )}
          {content.fields.map((field, index) => {
            const rowViolations = violationsForIndex(violations, 'fields', index);
            const hasError = rowViolations.some(item => item.severity === 'error');
            const hasWarning = rowViolations.some(item => item.severity !== 'error');
            const conceptMissingSynonym = Boolean(field.concept.trim())
              && !synonymNameKeys.has(field.concept.trim().toLowerCase());
            const serverConceptWarning = rowViolations.some(
              item => item.path === `fields[${index}].concept` && item.code === 'W_LEXICON_CONCEPT_WITHOUT_SYNONYMS'
            );
            return (
              <div
                key={index}
                id={`lex-fields-${index}`}
                className={`lex-field-card ${hasError ? 'lex-row--error' : hasWarning ? 'lex-row--warn' : ''}`}
              >
                <div className="lex-field-card__head">
                  <span className="lex-index-num">#{index + 1}</span>
                  <input
                    className="lex-input lex-field-card__concept"
                    list="lex-concept-options"
                    value={field.concept}
                    disabled={editDisabled}
                    placeholder="业务概念中文名（如：商品品类，可从同义词标准词选择）"
                    onChange={event => updateField(index, { concept: event.target.value })}
                  />
                  <button
                    type="button"
                    className="lex-btn lex-btn--sm"
                    disabled={editDisabled || addingFieldIndex === index}
                    title="在主字段中添加一个字段"
                    onClick={() => setAddingFieldIndex(current => (current === index ? null : index))}
                  >
                    <Plus size={12} /> 添加字段
                  </button>
                  <div className="lex-field-card__ops">
                    <button
                      type="button"
                      className="lex-icon-btn lex-icon-btn--sm"
                      title="上移"
                      disabled={editDisabled || index === 0}
                      onClick={() => moveField(index, -1)}
                    >
                      <ChevronUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="lex-icon-btn lex-icon-btn--sm"
                      title="下移"
                      disabled={editDisabled || index === content.fields.length - 1}
                      onClick={() => moveField(index, 1)}
                    >
                      <ChevronDown size={13} />
                    </button>
                    <button
                      type="button"
                      className="lex-icon-btn lex-icon-btn--sm lex-icon-btn--danger"
                      title="删除字段映射"
                      disabled={editDisabled}
                      onClick={() => removeField(index)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
                {conceptMissingSynonym && !serverConceptWarning && !editDisabled && (
                  <div className="lex-inline-warning">
                    <AlertTriangle size={12} />
                    <span>概念「{field.concept.trim()}」未出现在任何同义词组的标准词中（不阻断保存）</span>
                  </div>
                )}
                <div className="lex-field-card__body">
                  <FieldPriorityEditor
                    canonicalFields={field.canonicalFields ?? []}
                    auxiliaryFields={field.auxiliaryFields ?? []}
                    disabled={editDisabled}
                    adding={addingFieldIndex === index}
                    onAddEnd={() => setAddingFieldIndex(current => (current === index ? null : current))}
                    onChange={(canonicalFields, auxiliaryFields) =>
                      setFieldFields(index, canonicalFields, auxiliaryFields)}
                  />
                </div>
                {rowViolations.length > 0 && (
                  <div className="lex-field-card__violations">
                    <InlineViolations items={rowViolations} />
                  </div>
                )}
              </div>
            );
          })}
        </section>
      </div>

      {versionsOpen && (
        <LexiconVersionsDialog
          assetId={head.assetId}
          businessDomain={activeDomain}
          headVersion={head.assetVersion}
          currentContent={content}
          onClose={() => setVersionsOpen(false)}
          onRestore={handleRestore}
        />
      )}
    </div>
  );
};

export default LexiconManagementTab;
