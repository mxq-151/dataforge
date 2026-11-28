import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  RefreshCw,
  Search,
  Plus,
  Pencil,
  CheckCircle2,
  AlertCircle,
  Flag,
  Archive,
  Workflow,
  Tag,
  Building2,
  X
} from 'lucide-react';
import { businessModelApi } from '../../api/businessModel';
import { tenantApi } from '../../api/systemTenant';
import type { TenantVO } from '../../api/systemTenant';
import type {
  BusinessModelMeta,
  BusinessModelTarget,
  BusinessTermSummaryVO,
  BusinessTermVO,
  BusinessProcessVO,
  BusinessDomainSummaryVO,
  BusinessDomainVO,
  BusinessDomainSavePayload,
  TermAliasVO,
  TermAliasSavePayload,
  BusinessTermSavePayload,
  BusinessProcessSavePayload
} from '../../api/businessModel';
import './BusinessModelPanel.css';

const PAGE_SIZE = 20;

/** 显示用文案：仅做本地化，可选项一律来自后端 /meta，缺失时回退原始码。 */
const STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  active: '生效',
  deprecated: '弃用',
  retired: '已退役'
};

const ALIAS_STATUS_LABEL: Record<string, string> = {
  proposed: '提案',
  approved: '已签核',
  retired: '已退役'
};

const ALIAS_SOURCE_LABEL: Record<string, string> = {
  manual: '人工',
  llm: '模型',
  import: '导入'
};

const ROLE_LABEL: Record<string, string> = {
  customer: '客户',
  supplier: '供应商',
  warehouse: '仓库',
  store: '门店',
  sales_rep: '销售',
  finance: '财务',
  logistics: '物流',
  marketing: '市场',
  service_agent: '客服',
  partner: '合作伙伴',
  platform: '平台',
  other: '其他'
};

const statusLabel = (code: string): string => STATUS_LABEL[code] || code;
const aliasStatusLabel = (code: string): string => ALIAS_STATUS_LABEL[code] || code;
const aliasSourceLabel = (code: string): string => ALIAS_SOURCE_LABEL[code] || code;
const roleLabel = (code: string): string => ROLE_LABEL[code] || code;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const formatTime = (value?: string | null): string => (value ? value.replace('T', ' ') : '—');

const isRetired = (status: string): boolean => status === 'retired';

// ---------------------------------------------------------------------------
// 通用小组件
// ---------------------------------------------------------------------------

interface FieldProps {
  label: string;
  required?: boolean;
  hint?: string;
  children: React.ReactNode;
}

const Field: React.FC<FieldProps> = ({ label, required, hint, children }) => (
  <div className="biz-model__field">
    <label className="biz-model__label">
      {label}
      {required && <span className="biz-model__required">*</span>}
    </label>
    {children}
    {hint && <span className="biz-model__hint">{hint}</span>}
  </div>
);

/**
 * 负责人候选：系统里「绑定了租户」的用户。
 * 交互上选的是用户，但本体 owner 落库的是该用户所属租户的 tenantCode（同一租户只保留一条）。
 */
interface OwnerOption {
  userId: number;
  username: string;
  realName: string;
  tenantCode: string;
  tenantName: string;
}

const toOwnerOptions = (tenants: TenantVO[]): OwnerOption[] => {
  const seen = new Set<string>();
  const options: OwnerOption[] = [];
  tenants.forEach(tenant => {
    const tenantCode = (tenant.tenantCode || '').trim();
    if (tenant.userId == null || !tenantCode || seen.has(tenantCode)) {
      return;
    }
    seen.add(tenantCode);
    const username = tenant.username || '';
    options.push({
      userId: tenant.userId,
      username,
      realName: tenant.userRealName || username || `用户#${tenant.userId}`,
      tenantCode,
      tenantName: tenant.tenantName || tenantCode
    });
  });
  return options;
};

const ownerOptionLabel = (option: OwnerOption): string =>
  `${option.realName}（${option.tenantName} / ${option.tenantCode}）`;

const ownerFieldHint = (options: OwnerOption[], error?: string | null): string => {
  if (options.length === 0) {
    return error
      ? `用户列表读取失败：${error}`
      : '系统里还没有绑定租户的用户，请先在「系统管理 → 用户/租户」创建';
  }
  return '选系统用户，本体里落库的是该用户所属租户编码（tenantCode）';
};

interface OwnerSelectProps {
  value: string;
  options: OwnerOption[];
  disabled?: boolean;
  onChange: (next: string) => void;
}

/** 业务负责人下拉：术语 / 业务过程 / 业务域共用，value 即 tenantCode。 */
const OwnerSelect: React.FC<OwnerSelectProps> = ({ value, options, disabled, onChange }) => (
  <select
    className="biz-model__select"
    value={value}
    disabled={disabled || options.length === 0}
    onChange={e => onChange(e.target.value)}
  >
    <option value="">{options.length === 0 ? '暂无可选负责人' : '请选择负责人'}</option>
    {/* 存量值不在候选中（租户停用/改名）时保留，避免编辑一次就被清空 */}
    {value && !options.some(option => option.tenantCode === value) && (
      <option value={value}>（当前值）{value}</option>
    )}
    {options.map(option => (
      <option key={option.tenantCode} value={option.tenantCode}>
        {ownerOptionLabel(option)}
      </option>
    ))}
  </select>
);

/** 业务域候选：来自 /business-domains（不含 retired），value 即 domainCode。 */
interface DomainOption {
  domainCode: string;
  name: string;
  status: string;
}

const domainOptionLabel = (option: DomainOption): string =>
  option.name ? `${option.name}（${option.domainCode}）` : option.domainCode;

const domainFieldHint = (options: DomainOption[]): string =>
  options.length === 0
    ? '系统里还没有业务域，请先在「业务域」子页签新建'
    : '从已维护的业务域中选择，落库为域编码（domainCode）';

interface DomainSelectProps {
  value: string;
  options: DomainOption[];
  disabled?: boolean;
  onChange: (next: string) => void;
}

/** 业务域下拉：术语主责域 / 业务过程主责域共用，value 即 domainCode。 */
const DomainSelect: React.FC<DomainSelectProps> = ({ value, options, disabled, onChange }) => (
  <select
    className="biz-model__select"
    value={value}
    disabled={disabled || options.length === 0}
    onChange={e => onChange(e.target.value)}
  >
    <option value="">{options.length === 0 ? '暂无可选业务域' : '请选择业务域'}</option>
    {/* 存量值不在候选中（域已退役/被改名）时保留，避免编辑一次就被清空 */}
    {value && !options.some(option => option.domainCode === value) && (
      <option value={value}>（当前值）{value}</option>
    )}
    {options.map(option => (
      <option key={option.domainCode} value={option.domainCode}>
        {domainOptionLabel(option)}
      </option>
    ))}
  </select>
);

interface EditorModalProps {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}const EditorModal: React.FC<EditorModalProps> = ({ title, onClose, children }) => (
  <div
    className="biz-model-modal__backdrop"
    onMouseDown={e => {
      if (e.target === e.currentTarget) {
        onClose();
      }
    }}
  >
    <div className="biz-model-modal" role="dialog" aria-modal="true" aria-label={title}>
      <div className="biz-model-modal__header">
        <h3 className="biz-model-modal__title">{title}</h3>
        <button type="button" className="biz-model-modal__close" onClick={onClose} aria-label="关闭">
          <X size={18} />
        </button>
      </div>
      <div className="biz-model-modal__body">{children}</div>
    </div>
  </div>
);

interface ConfirmDialogProps {
  title: string;
  message: React.ReactNode;
  confirmText: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const ConfirmDialog: React.FC<ConfirmDialogProps> = ({ title, message, confirmText, busy, onConfirm, onCancel }) => (
  <div className="biz-model-modal__backdrop" onMouseDown={e => e.target === e.currentTarget && onCancel()}>
    <div className="biz-model-dialog" role="dialog" aria-modal="true" aria-label={title}>
      <div className="biz-model-dialog__title">{title}</div>
      <div className="biz-model-dialog__message">{message}</div>
      <div className="biz-model-dialog__actions">
        <button type="button" className="biz-model__btn" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button type="button" className="biz-model__btn biz-model__btn--danger" onClick={onConfirm} disabled={busy}>
          {busy ? '处理中...' : confirmText}
        </button>
      </div>
    </div>
  </div>
);

interface AmbiguityDialogProps {
  title: string;
  initialFlag: boolean;
  initialReason?: string | null;
  busy?: boolean;
  onSubmit: (flag: boolean, reason: string) => void;
  onCancel: () => void;
}

/** 歧义标记弹窗：术语与别名共用，避免一次请求同时改语义与审批状态。 */
const AmbiguityDialog: React.FC<AmbiguityDialogProps> = ({ title, initialFlag, initialReason, busy, onSubmit, onCancel }) => {
  const [flag, setFlag] = useState(initialFlag);
  const [reason, setReason] = useState(initialReason || '');
  return (
    <div className="biz-model-modal__backdrop" onMouseDown={e => e.target === e.currentTarget && onCancel()}>
      <div className="biz-model-dialog" role="dialog" aria-modal="true" aria-label={title}>
        <div className="biz-model-dialog__title">{title}</div>
        <label className="biz-model__checkbox">
          <input type="checkbox" checked={flag} onChange={e => setFlag(e.target.checked)} />
          <span>标记为存在歧义</span>
        </label>
        <textarea
          className="biz-model__textarea"
          rows={3}
          placeholder="人工复核依据（标记歧义时建议填写）"
          value={reason}
          onChange={e => setReason(e.target.value)}
          disabled={!flag}
        />
        <div className="biz-model-dialog__actions">
          <button type="button" className="biz-model__btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="biz-model__btn biz-model__btn--primary"
            onClick={() => onSubmit(flag, reason.trim())}
            disabled={busy}
          >
            {busy ? '提交中...' : '保存标记'}
          </button>
        </div>
      </div>
    </div>
  );
};

interface TokenOption {
  value: string;
  label: string;
}

/** 下拉多选中尚可选的候选：排除已选值。 */
export const availableDropdownOptions = (options: TokenOption[], selected: string[]): TokenOption[] =>
  options.filter(option => !selected.includes(option.value));

/** 已选值的展示标签：候选里能匹配上就用候选标签，否则回退原始码（存量值可能已退役/被改名）。 */
export const dropdownChipLabel = (options: TokenOption[], value: string): string =>
  options.find(option => option.value === value)?.label || value;

/** 下拉多选：候选来自后端列表，选中后以标签展示、可移除；供业务过程的术语锚点 / 参与域使用。 */
interface DropdownMultiSelectProps {
  /** 有候选时下拉的占位文案 */
  placeholder: string;
  /** 无候选时下拉的禁用文案 */
  emptyText: string;
  selected: string[];
  options: TokenOption[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}

const DropdownMultiSelect: React.FC<DropdownMultiSelectProps> = ({
  placeholder,
  emptyText,
  selected,
  options,
  onChange,
  disabled
}) => {
  const available = useMemo(() => availableDropdownOptions(options, selected), [options, selected]);
  return (
    <div className="biz-model__picker">
      <div className="biz-model__chips">
        {selected.length === 0 && <span className="biz-model__chips-empty">未选择</span>}
        {selected.map(value => (
          <span key={value} className="biz-model__token" title={value}>
            <span className="biz-model__token-text">{dropdownChipLabel(options, value)}</span>
            {!disabled && (
              <button type="button" onClick={() => onChange(selected.filter(item => item !== value))} aria-label="移除">
                <X size={10} />
              </button>
            )}
          </span>
        ))}
      </div>
      {!disabled && (
        <select
          className="biz-model__select"
          value=""
          disabled={available.length === 0}
          onChange={e => {
            if (e.target.value) {
              onChange([...selected, e.target.value]);
            }
          }}
        >
          <option value="">{available.length === 0 ? emptyText : placeholder}</option>
          {available.map(option => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 术语编辑（含别名行内维护）
// ---------------------------------------------------------------------------

interface TermFormState {
  termCode: string;
  canonicalName: string;
  locale: string;
  definition: string;
  domainCode: string;
  owner: string;
  status: string;
}

const emptyTermForm = (meta: BusinessModelMeta): TermFormState => ({
  termCode: '',
  canonicalName: '',
  locale: meta.defaultLocale || '',
  definition: '',
  domainCode: '',
  owner: '',
  status: (meta.statuses || []).find(status => status === 'draft') || (meta.statuses || [])[0] || 'draft'
});

const fromTermDetail = (detail: BusinessTermVO): TermFormState => ({
  termCode: detail.termCode,
  canonicalName: detail.canonicalName,
  locale: detail.locale || '',
  definition: detail.definition || '',
  domainCode: detail.domainCode || '',
  owner: detail.owner || '',
  status: detail.status
});

interface TermEditorProps {
  termCode?: string;
  meta: BusinessModelMeta;
  ownerOptions: OwnerOption[];
  ownerOptionsError?: string | null;
  /** 业务域候选（主责域下拉用） */
  domainOptions: DomainOption[];
  notify: (type: 'ok' | 'error', text: string) => void;
  onClose: () => void;
  onChanged: () => void;
}

const TermEditor: React.FC<TermEditorProps> = ({
  termCode,
  meta,
  ownerOptions,
  ownerOptionsError,
  domainOptions,
  notify,
  onClose,
  onChanged
}) => {
  const [editingCode] = useState<string | undefined>(termCode);
  const [detail, setDetail] = useState<BusinessTermVO | null>(null);
  const [form, setForm] = useState<TermFormState>(() => emptyTermForm(meta));
  const [loading, setLoading] = useState(!!termCode);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // 别名行内维护
  const [aliasDraft, setAliasDraft] = useState({ alias: '', locale: '', source: 'manual' });
  const [aliasEdit, setAliasEdit] = useState<{ id: string; alias: string; locale: string; source: string } | null>(null);
  const [aliasBusy, setAliasBusy] = useState<string | null>(null);
  const [aliasError, setAliasError] = useState<string | null>(null);
  const [retireAliasTarget, setRetireAliasTarget] = useState<TermAliasVO | null>(null);
  const [ambiguityAliasTarget, setAmbiguityAliasTarget] = useState<TermAliasVO | null>(null);
  const [aliasDialogBusy, setAliasDialogBusy] = useState(false);

  const loadDetail = useCallback(async (code: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await businessModelApi.termDetail(code);
      setDetail(res.data);
      setForm(fromTermDetail(res.data));
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (editingCode != null) {
      loadDetail(editingCode);
    }
  }, [editingCode, loadDetail]);

  const refreshDetail = useCallback(async () => {
    if (editingCode == null) {
      return;
    }
    const res = await businessModelApi.termDetail(editingCode);
    setDetail(res.data);
  }, [editingCode]);

  const locked = detail != null && isRetired(detail.status);

  const statusOptions = useMemo(() => {
    const list = (meta.statuses || []).filter(status => status !== 'retired');
    if (form.status === 'retired' && !list.includes('retired')) {
      list.push('retired');
    }
    return list;
  }, [meta.statuses, form.status]);

  const canSave =
    !locked &&
    form.termCode.trim().length > 0 &&
    form.canonicalName.trim().length > 0 &&
    form.domainCode.trim().length > 0 &&
    form.owner.trim().length > 0;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) {
      return;
    }
    setSaveError(null);
    const payload: BusinessTermSavePayload = {
      termCode: form.termCode.trim(),
      canonicalName: form.canonicalName.trim(),
      locale: form.locale.trim() || undefined,
      definition: form.definition.trim() || undefined,
      domainCode: form.domainCode.trim(),
      owner: form.owner.trim(),
      status: form.status
    };
    setSaving(true);
    try {
      if (editingCode != null) {
        await businessModelApi.updateTerm(payload.termCode, payload);
        notify('ok', `术语「${payload.canonicalName}」已保存`);
      } else {
        await businessModelApi.createTerm(payload);
        notify('ok', `术语「${payload.canonicalName}」已创建`);
      }
      onChanged();
      onClose();
    } catch (error) {
      setSaveError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const runAliasAction = async (action: () => Promise<unknown>, successText: string) => {
    setAliasError(null);
    try {
      await action();
      await refreshDetail();
      onChanged();
      notify('ok', successText);
    } catch (error) {
      setAliasError(errorMessage(error));
    }
  };

  const handleAddAlias = async () => {
    if (editingCode == null || !aliasDraft.alias.trim()) {
      return;
    }
    setAliasBusy('__add__');
    const payload: TermAliasSavePayload = {
      alias: aliasDraft.alias.trim(),
      locale: aliasDraft.locale.trim() || undefined,
      source: aliasDraft.source || undefined
    };
    await runAliasAction(() => businessModelApi.addAlias(editingCode, payload), '别名已添加');
    setAliasDraft({ alias: '', locale: aliasDraft.locale, source: aliasDraft.source });
    setAliasBusy(null);
  };

  const handleSaveAliasEdit = async () => {
    if (editingCode == null || !aliasEdit) {
      return;
    }
    setAliasBusy(aliasEdit.id);
    const payload: TermAliasSavePayload = {
      alias: aliasEdit.alias.trim(),
      locale: aliasEdit.locale.trim() || undefined,
      source: aliasEdit.source || undefined
    };
    await runAliasAction(() => businessModelApi.updateAlias(editingCode, aliasEdit.id, payload), '别名已更新');
    setAliasEdit(null);
    setAliasBusy(null);
  };

  return (
    <EditorModal title={editingCode != null ? '编辑业务术语' : '新建业务术语'} onClose={onClose}>
      {loading && <div className="biz-model__placeholder">读取中...</div>}
      {!loading && loadError && (
        <div className="biz-model__notice biz-model__notice--error">
          <AlertCircle size={13} />
          <span>{loadError}</span>
        </div>
      )}
      {!loading && !loadError && (
        <form className="biz-model__form" onSubmit={handleSave}>
          {locked && (
            <div className="biz-model__notice biz-model__notice--warn">
              <AlertCircle size={13} />
              <span>已退役术语不可编辑或恢复，请新建术语；别名与历史引用仍保留。</span>
            </div>
          )}
          {detail && detail.warnings.length > 0 && (
            <div className="biz-model__notice biz-model__notice--warn">
              <AlertCircle size={13} />
              <span>{detail.warnings.join('；')}</span>
            </div>
          )}

          <div className="biz-model__grid">
            <Field label="术语编码" required hint="创建后不可修改；字母开头，仅含字母/数字/._-">
              <input
                className="biz-model__input"
                value={form.termCode}
                disabled={editingCode != null || locked}
                onChange={e => setForm({ ...form, termCode: e.target.value })}
                placeholder="high_credit_customer"
                spellCheck={false}
              />
            </Field>
            <Field label="规范名称" required>
              <input
                className="biz-model__input"
                value={form.canonicalName}
                disabled={locked}
                onChange={e => setForm({ ...form, canonicalName: e.target.value })}
                placeholder="高信用客户"
              />
            </Field>
            <Field label="语言" hint={`默认 ${meta.defaultLocale || 'zh-CN'}`}>
              <input
                className="biz-model__input"
                value={form.locale}
                disabled={locked}
                onChange={e => setForm({ ...form, locale: e.target.value })}
                placeholder={meta.defaultLocale || 'zh-CN'}
                spellCheck={false}
              />
            </Field>
            <Field label="业务域" required hint={domainFieldHint(domainOptions)}>
              <DomainSelect
                value={form.domainCode}
                options={domainOptions}
                disabled={locked}
                onChange={next => setForm({ ...form, domainCode: next })}
              />
            </Field>
            <Field label="业务负责人" required hint={ownerFieldHint(ownerOptions, ownerOptionsError)}>
              <OwnerSelect
                value={form.owner}
                options={ownerOptions}
                disabled={locked}
                onChange={next => setForm({ ...form, owner: next })}
              />
            </Field>
            <Field label="状态" hint="签核会把状态置为生效；退役请用列表中的退役按钮">
              <select
                className="biz-model__select"
                value={form.status}
                disabled={locked}
                onChange={e => setForm({ ...form, status: e.target.value })}
              >
                {statusOptions.map(status => (
                  <option key={status} value={status}>
                    {statusLabel(status)}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <Field label="定义" hint="一句话说明，不写长文">
            <textarea
              className="biz-model__textarea"
              rows={2}
              value={form.definition}
              disabled={locked}
              onChange={e => setForm({ ...form, definition: e.target.value })}
              placeholder="信用评级为 Good 或 High Risk 的客户"
            />
          </Field>

          {detail && detail.denotations.length > 0 && (
            <Field label="指向（denotes，只读）">
              <div className="biz-model__chips">
                {detail.denotations.map(denotation => (
                  <span key={denotation.id} className="biz-model__token" title={denotation.targetRef}>
                    <span className="biz-model__token-text">
                      {denotation.targetType} · {denotation.targetRef}
                    </span>
                  </span>
                ))}
              </div>
            </Field>
          )}

          {detail && (
            <div className="biz-model__chips">
              <span className="biz-model__badge">{statusLabel(detail.status)}</span>
              {detail.ambiguityFlag && <span className="biz-model__badge biz-model__badge--warn">已标记歧义</span>}
              {detail.approvedAt && <span className="biz-model__badge">签核于 {formatTime(detail.approvedAt)}</span>}
              {detail.payloadDigest && (
                <span className="biz-model__badge" title={detail.payloadDigest}>
                  digest {detail.payloadDigest.slice(0, 10)}…
                </span>
              )}
            </div>
          )}

          <div className="biz-model__form-actions">
            {saveError && <span className="biz-model__inline-error">{saveError}</span>}
            <button type="button" className="biz-model__btn" onClick={onClose}>
              关闭
            </button>
            <button type="submit" className="biz-model__btn biz-model__btn--primary" disabled={!canSave || saving}>
              {saving ? '保存中...' : editingCode != null ? '保存' : '创建'}
            </button>
          </div>

          {editingCode == null && <div className="biz-model__hint">创建成功后回到列表，点「编辑」可继续维护别名（同义词）。</div>}

          {editingCode != null && (
            <div className="biz-model__section">
              <div className="biz-model__section-title">
                <Tag size={12} /> 别名 / 同义词 · {detail?.aliases.length ?? 0}
              </div>
              <div className="biz-model__hint">同一 locale 下别名可跨术语重复，但重复组必须整组标记歧义；只有已签核别名参与解析。</div>
              {aliasError && <div className="biz-model__inline-error">{aliasError}</div>}
              <table className="biz-model__table biz-model__table--compact">
                <thead>
                  <tr>
                    <th>别名</th>
                    <th>语言</th>
                    <th>来源</th>
                    <th>状态</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {(detail?.aliases || []).map(alias => {
                    const editing = aliasEdit?.id === alias.id;
                    const busy = aliasBusy === alias.id;
                    return (
                      <tr key={alias.id} className={editing ? 'biz-model__row--editing' : ''}>
                        <td>
                          {editing ? (
                            <input
                              className="biz-model__input biz-model__input--sm"
                              value={aliasEdit.alias}
                              onChange={e => setAliasEdit({ ...aliasEdit, alias: e.target.value })}
                            />
                          ) : (
                            <span>
                              {alias.alias}
                              {alias.ambiguityFlag && (
                                <span className="biz-model__badge biz-model__badge--warn biz-model__badge--sm">歧义</span>
                              )}
                            </span>
                          )}
                        </td>
                        <td>
                          {editing ? (
                            <input
                              className="biz-model__input biz-model__input--sm"
                              value={aliasEdit.locale}
                              onChange={e => setAliasEdit({ ...aliasEdit, locale: e.target.value })}
                            />
                          ) : (
                            alias.locale
                          )}
                        </td>
                        <td>
                          {editing ? (
                            <select
                              className="biz-model__select biz-model__select--sm"
                              value={aliasEdit.source}
                              onChange={e => setAliasEdit({ ...aliasEdit, source: e.target.value })}
                            >
                              {(meta.aliasSources || []).map(source => (
                                <option key={source} value={source}>
                                  {aliasSourceLabel(source)}
                                </option>
                              ))}
                            </select>
                          ) : (
                            aliasSourceLabel(alias.source)
                          )}
                        </td>
                        <td>
                          <span className={`biz-model__badge ${alias.status === 'approved' ? 'biz-model__badge--ok' : ''}`}>
                            {aliasStatusLabel(alias.status)}
                          </span>
                        </td>
                        <td>
                          <div className="biz-model__row-actions">
                            {editing ? (
                              <>
                                <button
                                  type="button"
                                  className="biz-model__link"
                                  onClick={handleSaveAliasEdit}
                                  disabled={busy || !aliasEdit.alias.trim()}
                                >
                                  保存
                                </button>
                                <button type="button" className="biz-model__link" onClick={() => setAliasEdit(null)} disabled={busy}>
                                  取消
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="biz-model__link"
                                  onClick={() =>
                                    setAliasEdit({
                                      id: alias.id,
                                      alias: alias.alias,
                                      locale: alias.locale,
                                      source: alias.source
                                    })
                                  }
                                  disabled={alias.status === 'retired' || busy}
                                >
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="biz-model__link"
                                  onClick={() => runAliasAction(() => businessModelApi.approveAlias(editingCode, alias.id), '别名已签核')}
                                  disabled={alias.status === 'approved' || alias.status === 'retired' || busy}
                                >
                                  签核
                                </button>
                                <button
                                  type="button"
                                  className="biz-model__link"
                                  onClick={() => setAmbiguityAliasTarget(alias)}
                                  disabled={alias.status === 'retired' || busy}
                                >
                                  歧义
                                </button>
                                <button
                                  type="button"
                                  className="biz-model__link biz-model__link--danger"
                                  onClick={() => setRetireAliasTarget(alias)}
                                  disabled={alias.status === 'retired' || busy}
                                >
                                  退役
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {(detail?.aliases || []).length === 0 && (
                    <tr>
                      <td colSpan={5} className="biz-model__td-empty">
                        暂无别名
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>

              <div className="biz-model__alias-add">
                <input
                  className="biz-model__input biz-model__input--sm"
                  value={aliasDraft.alias}
                  placeholder="新增别名"
                  disabled={locked}
                  onChange={e => setAliasDraft({ ...aliasDraft, alias: e.target.value })}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddAlias();
                    }
                  }}
                />
                <input
                  className="biz-model__input biz-model__input--sm biz-model__input--locale"
                  value={aliasDraft.locale}
                  placeholder={detail?.locale || meta.defaultLocale}
                  disabled={locked}
                  onChange={e => setAliasDraft({ ...aliasDraft, locale: e.target.value })}
                />
                <select
                  className="biz-model__select biz-model__select--sm"
                  value={aliasDraft.source}
                  disabled={locked}
                  onChange={e => setAliasDraft({ ...aliasDraft, source: e.target.value })}
                >
                  {(meta.aliasSources || []).map(source => (
                    <option key={source} value={source}>
                      {aliasSourceLabel(source)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="biz-model__btn biz-model__btn--primary"
                  onClick={handleAddAlias}
                  disabled={locked || !aliasDraft.alias.trim() || aliasBusy != null}
                >
                  <Plus size={12} />
                  添加
                </button>
              </div>
            </div>
          )}
        </form>
      )}

      {retireAliasTarget && editingCode != null && (
        <ConfirmDialog
          title="退役别名"
          message={`退役别名「${retireAliasTarget.alias}」后不再参与解析，历史引用保留。`}
          confirmText="确认退役"
          busy={aliasDialogBusy}
          onCancel={() => setRetireAliasTarget(null)}
          onConfirm={async () => {
            if (!retireAliasTarget) {
              return;
            }
            setAliasDialogBusy(true);
            await runAliasAction(() => businessModelApi.retireAlias(editingCode, retireAliasTarget.id), '别名已退役');
            setAliasDialogBusy(false);
            setRetireAliasTarget(null);
          }}
        />
      )}

      {ambiguityAliasTarget && editingCode != null && (
        <AmbiguityDialog
          title={`别名歧义标记 · ${ambiguityAliasTarget.alias}`}
          initialFlag={!!ambiguityAliasTarget.ambiguityFlag}
          initialReason={ambiguityAliasTarget.ambiguityReason}
          busy={aliasDialogBusy}
          onCancel={() => setAmbiguityAliasTarget(null)}
          onSubmit={async (flag, reason) => {
            setAliasDialogBusy(true);
            await runAliasAction(
              () =>
                businessModelApi.markAliasAmbiguity(editingCode, ambiguityAliasTarget.id, {
                  ambiguityFlag: flag,
                  reason: reason || undefined
                }),
              '别名歧义标记已保存'
            );
            setAliasDialogBusy(false);
            setAmbiguityAliasTarget(null);
          }}
        />
      )}
    </EditorModal>
  );
};

// ---------------------------------------------------------------------------
// 业务过程编辑
// ---------------------------------------------------------------------------

interface ProcessFormState {
  processCode: string;
  name: string;
  locale: string;
  description: string;
  domainCode: string;
  owner: string;
  status: string;
  participantRoles: string[];
  termAnchors: string[];
  participatesInDomains: string[];
  producesMetrics: string[];
}

const emptyProcessForm = (meta: BusinessModelMeta): ProcessFormState => ({
  processCode: '',
  name: '',
  locale: meta.defaultLocale || '',
  description: '',
  domainCode: '',
  owner: '',
  status: (meta.statuses || []).find(status => status === 'draft') || (meta.statuses || [])[0] || 'draft',
  participantRoles: [],
  termAnchors: [],
  participatesInDomains: [],
  producesMetrics: []
});

const fromProcessDetail = (detail: BusinessProcessVO): ProcessFormState => ({
  processCode: detail.processCode,
  name: detail.name,
  locale: detail.locale || '',
  description: detail.description || '',
  domainCode: detail.domainCode || '',
  owner: detail.owner || '',
  status: detail.status,
  participantRoles: detail.participantRoles || [],
  termAnchors: detail.termAnchors || [],
  participatesInDomains: detail.participatesInDomains || [],
  producesMetrics: detail.producesMetrics || []
});

/** 术语锚点候选：来自已维护的业务术语（retired 不进候选），value 即 termCode。 */
export const toAnchorOptions = (terms: BusinessTermSummaryVO[]): TokenOption[] =>
  terms
    .filter(term => term.status !== 'retired')
    .map(term => ({ value: term.termCode, label: `${term.canonicalName}（${term.termCode}）` }));

/** 参与域候选：来自已维护的业务域（候选本身已不含 retired），value 即 domainCode。 */
export const toParticipatesDomainOptions = (domains: DomainOption[]): TokenOption[] =>
  domains.map(option => ({ value: option.domainCode, label: domainOptionLabel(option) }));

/** 产出指标候选：来自本体已登记的 Metric 目标，value 即 entityId。 */
export const toMetricOptions = (targets: BusinessModelTarget[]): TokenOption[] =>
  targets.map(target => ({
    value: target.entityId,
    label: target.tableName ? `${target.displayName || target.entityId} · ${target.tableName}` : target.displayName || target.entityId
  }));

interface ProcessEditorProps {
  processCode?: string;
  meta: BusinessModelMeta;
  terms: BusinessTermSummaryVO[];
  ownerOptions: OwnerOption[];
  ownerOptionsError?: string | null;
  /** 业务域候选（主责域下拉用） */
  domainOptions: DomainOption[];
  notify: (type: 'ok' | 'error', text: string) => void;
  onClose: () => void;
  onChanged: () => void;
}

const ProcessEditor: React.FC<ProcessEditorProps> = ({
  processCode,
  meta,
  terms,
  ownerOptions,
  ownerOptionsError,
  domainOptions,
  notify,
  onClose,
  onChanged
}) => {
  const [editingCode] = useState<string | undefined>(processCode);
  const [detail, setDetail] = useState<BusinessProcessVO | null>(null);
  const [form, setForm] = useState<ProcessFormState>(() => emptyProcessForm(meta));
  const [loading, setLoading] = useState(!!processCode);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const loadDetail = useCallback(async (code: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await businessModelApi.processDetail(code);
      setDetail(res.data);
      setForm(fromProcessDetail(res.data));
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (editingCode != null) {
      loadDetail(editingCode);
    }
  }, [editingCode, loadDetail]);

  const locked = detail != null && isRetired(detail.status);

  const statusOptions = useMemo(() => {
    const list = (meta.statuses || []).filter(status => status !== 'retired');
    if (form.status === 'retired' && !list.includes('retired')) {
      list.push('retired');
    }
    return list;
  }, [meta.statuses, form.status]);

  /** 术语锚点候选：已维护的业务术语 */
  const anchorOptions = useMemo(() => toAnchorOptions(terms), [terms]);
  /** 参与域候选：已维护的业务域 */
  const participatesDomainOptions = useMemo(() => toParticipatesDomainOptions(domainOptions), [domainOptions]);

  /** 产出指标候选：弹窗打开时一次性拉取（原为 TokenPicker 边搜边拉，改造后改为下拉候选） */
  const [metricOptions, setMetricOptions] = useState<TokenOption[]>([]);
  const [metricOptionsError, setMetricOptionsError] = useState<string | null>(null);
  const [metricOptionsLoading, setMetricOptionsLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    setMetricOptionsLoading(true);
    businessModelApi
      .targets('Metric', undefined, 200)
      .then(res => {
        if (alive) {
          setMetricOptions(toMetricOptions(res.data || []));
          setMetricOptionsError(null);
        }
      })
      .catch((err: unknown) => {
        if (alive) {
          setMetricOptions([]);
          setMetricOptionsError(errorMessage(err));
        }
      })
      .finally(() => {
        if (alive) {
          setMetricOptionsLoading(false);
        }
      });
    return () => {
      alive = false;
    };
    // 候选只需在弹窗打开时拉一次，detail 加载成败不影响候选
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleRole = (role: string) => {
    setForm(prev => ({
      ...prev,
      participantRoles: prev.participantRoles.includes(role)
        ? prev.participantRoles.filter(item => item !== role)
        : [...prev.participantRoles, role]
    }));
  };

  const canSave =
    !locked &&
    form.processCode.trim().length > 0 &&
    form.name.trim().length > 0 &&
    form.domainCode.trim().length > 0 &&
    form.owner.trim().length > 0;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) {
      return;
    }
    setSaveError(null);
    const payload: BusinessProcessSavePayload = {
      processCode: form.processCode.trim(),
      name: form.name.trim(),
      locale: form.locale.trim() || undefined,
      description: form.description.trim() || undefined,
      domainCode: form.domainCode.trim(),
      participantRoles: form.participantRoles,
      status: form.status,
      owner: form.owner.trim(),
      termAnchors: form.termAnchors,
      participatesInDomains: form.participatesInDomains,
      producesMetrics: form.producesMetrics
    };
    setSaving(true);
    try {
      if (editingCode != null) {
        await businessModelApi.updateProcess(payload.processCode, payload);
        notify('ok', `业务过程「${payload.name}」已保存`);
      } else {
        await businessModelApi.createProcess(payload);
        notify('ok', `业务过程「${payload.name}」已创建`);
      }
      onChanged();
      onClose();
    } catch (error) {
      setSaveError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <EditorModal title={editingCode != null ? '编辑业务过程' : '新建业务过程'} onClose={onClose}>
      {loading && <div className="biz-model__placeholder">读取中...</div>}
      {!loading && loadError && (
        <div className="biz-model__notice biz-model__notice--error">
          <AlertCircle size={13} />
          <span>{loadError}</span>
        </div>
      )}
      {!loading && !loadError && (
        <form className="biz-model__form" onSubmit={handleSave}>
          {locked && (
            <div className="biz-model__notice biz-model__notice--warn">
              <AlertCircle size={13} />
              <span>已退役业务过程不可编辑或恢复，请新建。</span>
            </div>
          )}
          {detail && detail.warnings.length > 0 && (
            <div className="biz-model__notice biz-model__notice--warn">
              <AlertCircle size={13} />
              <span>{detail.warnings.join('；')}</span>
            </div>
          )}

          <div className="biz-model__grid">
            <Field label="过程编码" required hint="创建后不可修改；字母开头，仅含字母/数字/._-">
              <input
                className="biz-model__input"
                value={form.processCode}
                disabled={editingCode != null || locked}
                onChange={e => setForm({ ...form, processCode: e.target.value })}
                placeholder="customer_credit_review"
                spellCheck={false}
              />
            </Field>
            <Field label="名称" required>
              <input
                className="biz-model__input"
                value={form.name}
                disabled={locked}
                onChange={e => setForm({ ...form, name: e.target.value })}
                placeholder="客户信用复核"
              />
            </Field>
            <Field label="语言" hint={`默认 ${meta.defaultLocale || 'zh-CN'}`}>
              <input
                className="biz-model__input"
                value={form.locale}
                disabled={locked}
                onChange={e => setForm({ ...form, locale: e.target.value })}
                placeholder={meta.defaultLocale || 'zh-CN'}
                spellCheck={false}
              />
            </Field>
            <Field label="业务域" required hint={domainFieldHint(domainOptions)}>
              <DomainSelect
                value={form.domainCode}
                options={domainOptions}
                disabled={locked}
                onChange={next => setForm({ ...form, domainCode: next })}
              />
            </Field>
            <Field label="业务负责人" required hint={ownerFieldHint(ownerOptions, ownerOptionsError)}>
              <OwnerSelect
                value={form.owner}
                options={ownerOptions}
                disabled={locked}
                onChange={next => setForm({ ...form, owner: next })}
              />
            </Field>
            <Field label="状态">
              <select
                className="biz-model__select"
                value={form.status}
                disabled={locked}
                onChange={e => setForm({ ...form, status: e.target.value })}
              >
                {statusOptions.map(status => (
                  <option key={status} value={status}>
                    {statusLabel(status)}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <Field label="描述" hint="只写「谁参与、产出什么」，不写流程步骤">
            <textarea
              className="biz-model__textarea"
              rows={2}
              value={form.description}
              disabled={locked}
              onChange={e => setForm({ ...form, description: e.target.value })}
              placeholder="季度复核客户信用等级并输出高风险名单"
            />
          </Field>

          <Field label="参与角色" hint="受控角色码，来自后端 /meta">
            <div className="biz-model__chips">
              {(meta.participantRoles || []).map(role => {
                const active = form.participantRoles.includes(role);
                return (
                  <button
                    type="button"
                    key={role}
                    className={`biz-model__chip ${active ? 'biz-model__chip--active' : ''}`}
                    onClick={() => toggleRole(role)}
                    disabled={locked}
                    title={role}
                  >
                    {roleLabel(role)}
                  </button>
                );
              })}
            </div>
          </Field>

          <div className="biz-model__grid">
            <Field label="术语锚点" hint="从已维护的业务术语中选择（termCode），可多选">
              <DropdownMultiSelect
                placeholder="选择术语锚点"
                emptyText="暂无可选术语，请先在「业务术语」子页签新建"
                selected={form.termAnchors}
                options={anchorOptions}
                onChange={next => setForm({ ...form, termAnchors: next })}
                disabled={locked}
              />
            </Field>
            <Field label="参与域" hint="从已维护的业务域中选择（domainCode），可多选">
              <DropdownMultiSelect
                placeholder="选择参与域"
                emptyText="暂无可选业务域，请先在「业务域」子页签新建"
                selected={form.participatesInDomains}
                options={participatesDomainOptions}
                onChange={next => setForm({ ...form, participatesInDomains: next })}
                disabled={locked}
              />
            </Field>
          </div>

          <Field label="产出指标" hint="从已登记的指标中选择，可多选；签核时才做硬校验">
            <DropdownMultiSelect
              placeholder="选择产出指标"
              emptyText="暂无可选指标"
              selected={form.producesMetrics}
              options={metricOptions}
              onChange={next => setForm({ ...form, producesMetrics: next })}
              disabled={locked}
            />
            {metricOptionsLoading && !locked && <div className="biz-model__picker-hint">指标候选加载中...</div>}
            {!metricOptionsLoading && metricOptionsError && !locked && (
              <div className="biz-model__picker-hint biz-model__picker-hint--error">目标列表拉取失败：{metricOptionsError}</div>
            )}
          </Field>

          {detail && (
            <div className="biz-model__chips">
              <span className="biz-model__badge">{statusLabel(detail.status)}</span>
              {detail.approvedAt && <span className="biz-model__badge">签核于 {formatTime(detail.approvedAt)}</span>}
              {detail.payloadDigest && (
                <span className="biz-model__badge" title={detail.payloadDigest}>
                  digest {detail.payloadDigest.slice(0, 10)}…
                </span>
              )}
            </div>
          )}

          <div className="biz-model__form-actions">
            {saveError && <span className="biz-model__inline-error">{saveError}</span>}
            <button type="button" className="biz-model__btn" onClick={onClose}>
              关闭
            </button>
            <button type="submit" className="biz-model__btn biz-model__btn--primary" disabled={!canSave || saving}>
              {saving ? '保存中...' : editingCode != null ? '保存' : '创建'}
            </button>
          </div>
        </form>
      )}
    </EditorModal>
  );
};

// ---------------------------------------------------------------------------
// 业务域编辑器
// ---------------------------------------------------------------------------

interface DomainFormState {
  domainCode: string;
  name: string;
  locale: string;
  description: string;
  owner: string;
  status: string;
}

const domainStatusOptions = (meta?: BusinessModelMeta | null): string[] => meta?.domainStatuses || meta?.statuses || [];

const emptyDomainForm = (meta: BusinessModelMeta): DomainFormState => ({
  domainCode: '',
  name: '',
  locale: meta.defaultLocale || '',
  description: '',
  owner: '',
  status: domainStatusOptions(meta).find(status => status === 'draft') || domainStatusOptions(meta)[0] || 'draft'
});

const fromDomainDetail = (detail: BusinessDomainVO): DomainFormState => ({
  domainCode: detail.domainCode || '',
  name: detail.name || '',
  locale: detail.locale || '',
  description: detail.description || '',
  owner: detail.owner || '',
  status: detail.status || 'draft'
});

interface DomainEditorProps {
  /** 资产登记键，等于 domainCode */
  domainId?: string;
  meta: BusinessModelMeta;
  /** 负责人候选：系统里绑定了租户的用户 */
  ownerOptions: OwnerOption[];
  ownerOptionsError?: string | null;
  notify: (type: 'ok' | 'error', text: string) => void;
  onClose: () => void;
  onChanged: () => void;
}

const DomainEditor: React.FC<DomainEditorProps> = ({
  domainId,
  meta,
  ownerOptions,
  ownerOptionsError,
  notify,
  onClose,
  onChanged
}) => {
  const [editingCode] = useState<string | undefined>(domainId);
  const [detail, setDetail] = useState<BusinessDomainVO | null>(null);
  const [form, setForm] = useState<DomainFormState>(() => emptyDomainForm(meta));
  const [loading, setLoading] = useState(!!domainId);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (domainId == null) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    businessModelApi
      .domainDetail(domainId)
      .then(res => {
        if (cancelled) {
          return;
        }
        setDetail(res.data);
        setForm(fromDomainDetail(res.data));
      })
      .catch(error => {
        if (!cancelled) {
          setLoadError(errorMessage(error));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [domainId]);

  const locked = detail != null && isRetired(detail.status);

  /** retired 只能通过「退役」进入，保存表单里不提供；当前已退役时保留展示但禁用。 */
  const statusOptions = useMemo(() => {
    const list = domainStatusOptions(meta).filter(status => status !== 'retired');
    if (form.status === 'retired' && !list.includes('retired')) {
      list.push('retired');
    }
    return list;
  }, [meta, form.status]);

  const canSave =
    !locked &&
    form.domainCode.trim().length > 0 &&
    form.name.trim().length > 0 &&
    form.owner.trim().length > 0;

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSave) {
      return;
    }
    setSaveError(null);
    const payload: BusinessDomainSavePayload = {
      domainCode: form.domainCode.trim(),
      name: form.name.trim(),
      locale: form.locale.trim() || undefined,
      description: form.description.trim() || undefined,
      owner: form.owner.trim(),
      status: form.status
    };
    setSaving(true);
    try {
      if (editingCode != null) {
        await businessModelApi.updateDomain(editingCode, payload);
        notify('ok', `业务域「${payload.name}」已保存`);
      } else {
        await businessModelApi.createDomain(payload);
        notify('ok', `业务域「${payload.name}」已创建`);
      }
      onChanged();
      onClose();
    } catch (error) {
      setSaveError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <EditorModal title={editingCode != null ? '编辑业务域' : '新建业务域'} onClose={onClose}>
      {loading && <div className="biz-model__placeholder">读取中...</div>}
      {!loading && loadError && (
        <div className="biz-model__notice biz-model__notice--error">
          <AlertCircle size={13} />
          <span>{loadError}</span>
        </div>
      )}
      {!loading && !loadError && (
        <form className="biz-model__form" onSubmit={handleSave}>
          {locked && (
            <div className="biz-model__notice biz-model__notice--warn">
              <AlertCircle size={13} />
              <span>已退役业务域不可编辑，请新建。</span>
            </div>
          )}
          {detail && detail.warnings.length > 0 && (
            <div className="biz-model__notice biz-model__notice--warn">
              <AlertCircle size={13} />
              <span>{detail.warnings.join('；')}</span>
            </div>
          )}

          <div className="biz-model__grid">
            <Field label="域编码" required hint="创建后不可修改；字母开头，仅含字母/数字/._-，最长 100">
              <input
                className="biz-model__input"
                value={form.domainCode}
                disabled={editingCode != null || locked}
                onChange={e => setForm({ ...form, domainCode: e.target.value })}
                placeholder="customer"
                spellCheck={false}
              />
            </Field>
            <Field label="名称" required>
              <input
                className="biz-model__input"
                value={form.name}
                disabled={locked}
                onChange={e => setForm({ ...form, name: e.target.value })}
                placeholder="客户域"
              />
            </Field>
            <Field label="语言" hint={`BCP-47，默认 ${meta.defaultLocale || 'zh-CN'}`}>
              <input
                className="biz-model__input"
                value={form.locale}
                disabled={locked}
                onChange={e => setForm({ ...form, locale: e.target.value })}
                placeholder={meta.defaultLocale || 'zh-CN'}
                spellCheck={false}
              />
            </Field>
            <Field label="负责人" required hint={ownerFieldHint(ownerOptions, ownerOptionsError)}>
              <OwnerSelect
                value={form.owner}
                options={ownerOptions}
                disabled={locked}
                onChange={next => setForm({ ...form, owner: next })}
              />
            </Field>
            <Field label="状态" hint="draft / active / deprecated；退役请用列表里的“退役”操作">
              <select
                className="biz-model__select"
                value={form.status}
                disabled={locked}
                onChange={e => setForm({ ...form, status: e.target.value })}
              >
                {statusOptions.map(status => (
                  <option key={status} value={status}>
                    {statusLabel(status)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="描述">
              <input
                className="biz-model__input"
                value={form.description}
                disabled={locked}
                onChange={e => setForm({ ...form, description: e.target.value })}
                placeholder="这一域负责哪些业务对象与口径"
              />
            </Field>
          </div>

          {detail && (
            <div className="biz-model__chips">
              <span className="biz-model__badge">{statusLabel(detail.status)}</span>
              {detail.termCount !== undefined && <span className="biz-model__badge">术语 {detail.termCount}</span>}
              {detail.processCount !== undefined && (
                <span className="biz-model__badge">过程 {detail.processCount}</span>
              )}
              {detail.approvedAt && <span className="biz-model__badge">签核于 {formatTime(detail.approvedAt)}</span>}
              {detail.payloadDigest && (
                <span className="biz-model__badge" title={detail.payloadDigest}>
                  digest {detail.payloadDigest.slice(0, 10)}…
                </span>
              )}
            </div>
          )}

          <div className="biz-model__form-actions">
            {saveError && <span className="biz-model__inline-error">{saveError}</span>}
            <button type="button" className="biz-model__btn" onClick={onClose}>
              关闭
            </button>
            <button type="submit" className="biz-model__btn biz-model__btn--primary" disabled={!canSave || saving}>
              {saving ? '保存中...' : editingCode != null ? '保存' : '创建'}
            </button>
          </div>
        </form>
      )}
    </EditorModal>
  );
};

// ---------------------------------------------------------------------------
// 业务建模主面板
// ---------------------------------------------------------------------------

type ModelKind = 'term' | 'process' | 'domain';

interface EditorState {
  /** 术语/过程是数值主键，业务域是 domainCode 字符串。 */
  id?: number | string;
}

interface RetireState {
  /** 业务 code（termCode / processCode / domainCode），v2 退役路径参数。 */
  code: string;
  label: string;
  kind: ModelKind;
}

interface TermAmbiguityState {
  termCode: string;
  label: string;
  flag: boolean;
  reason?: string | null;
}

const BusinessModelPanel: React.FC = () => {
  const [kind, setKind] = useState<ModelKind>('term');
  const [meta, setMeta] = useState<BusinessModelMeta | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [terms, setTerms] = useState<BusinessTermSummaryVO[]>([]);
  /** 业务域负责人候选（系统用户 → 其所属租户），列与编辑弹窗共用。 */
  const [ownerOptions, setOwnerOptions] = useState<OwnerOption[]>([]);
  const [ownerOptionsError, setOwnerOptionsError] = useState<string | null>(null);
  /** 业务域候选（术语 / 过程的主责域下拉），不含 retired。 */
  const [domainOptions, setDomainOptions] = useState<DomainOption[]>([]);

  const [keywordDraft, setKeywordDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [domainDraft, setDomainDraft] = useState('');
  const [domainFilter, setDomainFilter] = useState('');
  const [ambiguityFilter, setAmbiguityFilter] = useState<'' | 'true' | 'false'>('');

  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [termRows, setTermRows] = useState<BusinessTermSummaryVO[]>([]);
  const [processRows, setProcessRows] = useState<BusinessProcessVO[]>([]);
  const [domainRows, setDomainRows] = useState<BusinessDomainSummaryVO[]>([]);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [notice, setNotice] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const noticeTimer = useRef<number | null>(null);

  const [editor, setEditor] = useState<EditorState | null>(null);
  const [retireTarget, setRetireTarget] = useState<RetireState | null>(null);
  const [retiring, setRetiring] = useState(false);
  const [ambiguityTarget, setAmbiguityTarget] = useState<TermAmbiguityState | null>(null);
  const [ambiguitySaving, setAmbiguitySaving] = useState(false);
  const [rowBusyId, setRowBusyId] = useState<number | string | null>(null);

  const notify = useCallback((type: 'ok' | 'error', text: string) => {
    setNotice({ type, text });
    if (noticeTimer.current != null) {
      window.clearTimeout(noticeTimer.current);
    }
    noticeTimer.current = window.setTimeout(() => setNotice(null), 5000);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimer.current != null) {
        window.clearTimeout(noticeTimer.current);
      }
    },
    []
  );

  // 枚举与规则提示：唯一权威来源是后端 /meta
  useEffect(() => {
    businessModelApi
      .meta()
      .then(res => {
        setMeta(res.data);
        setMetaError(null);
      })
      .catch(error => setMetaError(errorMessage(error)));
  }, []);

  // 术语列表：供业务过程选择术语锚点
  useEffect(() => {
    businessModelApi
      .pageTerms({ size: 200 })
      .then(res => setTerms(res.data.records || []))
      .catch(() => setTerms([]));
  }, []);

  /**
   * 业务域负责人候选：只列「已绑定用户」的启用租户。
   * 选人是为了少输错，真正落库的是 tenantCode（本体侧按租户归属统计）。
   */
  useEffect(() => {
    tenantApi
      .getList({ current: 1, size: 200, status: 1 })
      .then(res => {
        setOwnerOptions(toOwnerOptions(res.data.records || []));
        setOwnerOptionsError(null);
      })
      .catch(error => {
        setOwnerOptions([]);
        setOwnerOptionsError(errorMessage(error));
      });
  }, []);

  /** owner(tenantCode) → 租户名称，用于列表展示。 */
  const tenantNameByCode = useMemo(() => {
    const map = new Map<string, string>();
    ownerOptions.forEach(option => map.set(option.tenantCode, option.tenantName));
    return map;
  }, [ownerOptions]);

  /** 业务域候选（供术语 / 过程的主责域下拉）；retired 不进候选。 */
  const loadDomainOptions = useCallback(async () => {
    try {
      const res = await businessModelApi.pageDomains({ size: 200 });
      setDomainOptions(
        (res.data.records || [])
          .filter(row => row.status !== 'retired')
          .map(row => ({ domainCode: row.domainCode, name: row.name, status: row.status }))
      );
    } catch {
      setDomainOptions([]);
    }
  }, []);

  useEffect(() => {
    loadDomainOptions();
  }, [loadDomainOptions]);

  const loadList = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      if (kind === 'term') {
        const res = await businessModelApi.pageTerms({
          current: page,
          size: PAGE_SIZE,
          keyword: keyword || undefined,
          domainCode: domainFilter || undefined,
          status: statusFilter || undefined,
          ambiguityFlag: ambiguityFilter || undefined
        });
        setTermRows(res.data.records || []);
        setTotal(res.data.total || 0);
      } else if (kind === 'process') {
        const res = await businessModelApi.pageProcesses({
          current: page,
          size: PAGE_SIZE,
          keyword: keyword || undefined,
          domainCode: domainFilter || undefined,
          status: statusFilter || undefined
        });
        setProcessRows(res.data.records || []);
        setTotal(res.data.total || 0);
      } else {
        const res = await businessModelApi.pageDomains({
          current: page,
          size: PAGE_SIZE,
          keyword: keyword || undefined,
          status: statusFilter || undefined
        });
        setDomainRows(res.data.records || []);
        setTotal(res.data.total || 0);
        // 域增删改后同步刷新术语/过程弹窗里的业务域下拉
        await loadDomainOptions();
      }
    } catch (error) {
      setTermRows([]);
      setProcessRows([]);
      setDomainRows([]);
      setTotal(0);
      setListError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [kind, page, keyword, domainFilter, statusFilter, ambiguityFilter, loadDomainOptions]);

  useEffect(() => {
    loadList();
  }, [loadList]);

  const switchKind = (next: ModelKind) => {
    if (next === kind) {
      return;
    }
    setKind(next);
    setPage(1);
    setKeyword('');
    setKeywordDraft('');
    setStatusFilter('');
    setDomainDraft('');
    setDomainFilter('');
    setAmbiguityFilter('');
    setNotice(null);
  };

  const applyFilters = () => {
    setPage(1);
    setKeyword(keywordDraft.trim());
    setDomainFilter(domainDraft.trim());
  };

  const handleApprove = async (rowId: number | string, code: string, label: string) => {
    setRowBusyId(rowId);
    try {
      if (kind === 'term') {
        await businessModelApi.approveTerm(code);
      } else if (kind === 'process') {
        await businessModelApi.approveProcess(code);
      } else {
        await businessModelApi.approveDomain(code);
      }
      notify('ok', `「${label}」已签核并置为生效`);
      await loadList();
    } catch (error) {
      notify('error', `签核失败：${errorMessage(error)}`);
    } finally {
      setRowBusyId(null);
    }
  };

  const handleRetire = async () => {
    if (!retireTarget) {
      return;
    }
    setRetiring(true);
    try {
      if (retireTarget.kind === 'term') {
        await businessModelApi.retireTerm(retireTarget.code);
      } else if (retireTarget.kind === 'process') {
        await businessModelApi.retireProcess(retireTarget.code);
      } else {
        await businessModelApi.retireDomain(retireTarget.code);
      }
      notify('ok', `「${retireTarget.label}」已退役`);
      setRetireTarget(null);
      await loadList();
    } catch (error) {
      notify('error', `退役失败：${errorMessage(error)}`);
    } finally {
      setRetiring(false);
    }
  };

  const handleTermAmbiguity = async (flag: boolean, reason: string) => {
    if (!ambiguityTarget) {
      return;
    }
    setAmbiguitySaving(true);
    try {
      await businessModelApi.markTermAmbiguity(ambiguityTarget.termCode, {
        ambiguityFlag: flag,
        reason: reason || undefined
      });
      notify('ok', `「${ambiguityTarget.label}」歧义标记已保存`);
      setAmbiguityTarget(null);
      await loadList();
    } catch (error) {
      notify('error', `歧义标记失败：${errorMessage(error)}`);
    } finally {
      setAmbiguitySaving(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  /** 表格列数随对象类型变化（空态行的 colSpan 用）。 */
  const columnCount =
    5 + // 编码 / 名称 / 状态 / 负责人 / 操作
    (kind !== 'domain' ? 1 : 0) + // 主题域
    (kind === 'term' ? 1 : 0) + // 歧义
    (kind === 'process' ? 1 : 0); // 更新时间

  return (
    <div className="biz-model">
      <div className="biz-model__toolbar">
        <div className="biz-model__subtabs" role="tablist" aria-label="业务建模对象">
          <button
            type="button"
            role="tab"
            aria-selected={kind === 'term'}
            className={`biz-model__subtab ${kind === 'term' ? 'biz-model__subtab--active' : ''}`}
            onClick={() => switchKind('term')}
          >
            <Tag size={12} /> 业务术语
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={kind === 'process'}
            className={`biz-model__subtab ${kind === 'process' ? 'biz-model__subtab--active' : ''}`}
            onClick={() => switchKind('process')}
          >
            <Workflow size={12} /> 业务过程
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={kind === 'domain'}
            className={`biz-model__subtab ${kind === 'domain' ? 'biz-model__subtab--active' : ''}`}
            onClick={() => switchKind('domain')}
          >
            <Building2 size={12} /> 业务域
          </button>
        </div>

        <div className="biz-model__search">
          <Search size={13} className="biz-model__search-icon" />
          <input
            className="biz-model__input biz-model__input--search"
            value={keywordDraft}
            placeholder={
              kind === 'term' ? '搜索编码 / 名称 / 定义 / 别名' : kind === 'process' ? '搜索编码 / 名称 / 描述' : '搜索编码 / 名称'
            }
            onChange={e => setKeywordDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                applyFilters();
              }
            }}
          />
          <button type="button" className="biz-model__btn" onClick={applyFilters}>
            搜索
          </button>
        </div>

        <select
          className="biz-model__select"
          value={statusFilter}
          onChange={e => {
            setStatusFilter(e.target.value);
            setPage(1);
          }}
          aria-label="状态筛选"
        >
          <option value="">全部状态</option>
          {(kind === 'domain' ? domainStatusOptions(meta) : meta?.statuses || []).map(status => (
            <option key={status} value={status}>
              {statusLabel(status)}
            </option>
          ))}
        </select>

        {kind !== 'domain' && (
          <input
            className="biz-model__input biz-model__input--filter"
            value={domainDraft}
            placeholder="主题域编码（回车筛选）"
            onChange={e => setDomainDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                applyFilters();
              }
            }}
            aria-label="主题域筛选"
            spellCheck={false}
          />
        )}

        {kind === 'term' && (
          <select
            className="biz-model__select"
            value={ambiguityFilter}
            onChange={e => {
              setAmbiguityFilter(e.target.value as '' | 'true' | 'false');
              setPage(1);
            }}
            aria-label="歧义筛选"
          >
            <option value="">歧义：全部</option>
            <option value="true">仅歧义</option>
            <option value="false">非歧义</option>
          </select>
        )}

        <div className="biz-model__toolbar-right">
          <button
            type="button"
            className="biz-model__btn biz-model__btn--primary"
            onClick={() => setEditor({})}
            disabled={!meta}
            title={meta ? undefined : '枚举未就绪，暂不可新建'}
          >
            <Plus size={13} />
            新建{kind === 'term' ? '术语' : kind === 'process' ? '业务过程' : '业务域'}
          </button>
          <button type="button" className="biz-model__btn" onClick={loadList} disabled={loading} title="刷新">
            <RefreshCw size={13} className={loading ? 'biz-model__spin' : ''} />
          </button>
        </div>
      </div>

      {metaError && (
        <div className="biz-model__notice biz-model__notice--error">
          <AlertCircle size={13} />
          <span>枚举读取失败：{metaError}（新建/编辑表单暂不可用）</span>
        </div>
      )}

      {meta && meta.rules.length > 0 && (
        <details className="biz-model__rules">
          <summary>维护规则（{meta.rules.length}）</summary>
          <ul>
            {meta.rules.map(rule => (
              <li key={rule}>{rule}</li>
            ))}
          </ul>
        </details>
      )}

      {notice && (
        <div className={`biz-model__notice ${notice.type === 'ok' ? 'biz-model__notice--ok' : 'biz-model__notice--error'}`}>
          {notice.type === 'ok' ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
          <span>{notice.text}</span>
        </div>
      )}

      <div className="biz-model__body">
        {listError && (
          <div className="biz-model__notice biz-model__notice--error">
            <AlertCircle size={13} />
            <span>列表读取失败：{listError}</span>
            <button type="button" className="biz-model__btn" onClick={loadList}>
              重试
            </button>
          </div>
        )}

        {!listError && (
          <table className="biz-model__table">
            <thead>
              <tr>
                <th>编码</th>
                <th>名称</th>
                {kind !== 'domain' && <th>主题域</th>}
                <th>状态</th>
                {kind === 'term' && <th>歧义</th>}
                <th>负责人</th>
                {kind === 'process' && <th>更新时间</th>}
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td colSpan={columnCount} className="biz-model__td-empty">
                    加载中...
                  </td>
                </tr>
              )}
              {!loading && kind === 'term' && termRows.length === 0 && (
                <tr>
                  <td colSpan={columnCount} className="biz-model__td-empty">
                    暂无业务术语
                  </td>
                </tr>
              )}
              {!loading && kind === 'process' && processRows.length === 0 && (
                <tr>
                  <td colSpan={columnCount} className="biz-model__td-empty">
                    暂无业务过程
                  </td>
                </tr>
              )}
              {!loading && kind === 'domain' && domainRows.length === 0 && (
                <tr>
                  <td colSpan={columnCount} className="biz-model__td-empty">
                    暂无业务域：先新建业务域，术语 / 业务过程才能按域归类
                  </td>
                </tr>
              )}

              {!loading &&
                kind === 'term' &&
                termRows.map(row => (
                  <tr key={row.id}>
                    <td className="biz-model__td-code">{row.termCode}</td>
                    <td>{row.canonicalName}</td>
                    <td>{row.domainCode || '—'}</td>
                    <td>
                      <span className={`biz-model__badge ${row.status === 'active' ? 'biz-model__badge--ok' : ''}`}>
                        {statusLabel(row.status)}
                      </span>
                    </td>
                    <td>
                      {row.ambiguityFlag ? (
                        <span className="biz-model__badge biz-model__badge--warn">歧义</span>
                      ) : (
                        <span className="biz-model__muted">—</span>
                      )}
                    </td>
                    <td title={row.owner && tenantNameByCode.has(row.owner) ? `租户编码：${row.owner}` : undefined}>
                      {row.owner ? tenantNameByCode.get(row.owner) || row.owner : '—'}
                    </td>
                    <td>
                      <div className="biz-model__row-actions">
                        <button type="button" className="biz-model__link" onClick={() => setEditor({ id: row.termCode })} disabled={!meta}>
                          <Pencil size={11} /> 编辑
                        </button>
                        <button
                          type="button"
                          className="biz-model__link"
                          disabled={row.status === 'retired' || rowBusyId === row.id}
                          onClick={() => handleApprove(row.id, row.termCode, row.canonicalName)}
                        >
                          <CheckCircle2 size={11} /> 签核
                        </button>
                        <button
                          type="button"
                          className="biz-model__link"
                          disabled={row.status === 'retired' || rowBusyId === row.id}
                          onClick={() =>
                            setAmbiguityTarget({
                              termCode: row.termCode,
                              label: row.canonicalName,
                              flag: !!row.ambiguityFlag
                            })
                          }
                        >
                          <Flag size={11} /> 歧义
                        </button>
                        <button
                          type="button"
                          className="biz-model__link biz-model__link--danger"
                          disabled={row.status === 'retired' || rowBusyId === row.id}
                          onClick={() => setRetireTarget({ code: row.termCode, label: row.canonicalName, kind: 'term' })}
                        >
                          <Archive size={11} /> 退役
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}

              {!loading &&
                kind === 'process' &&
                processRows.map(row => (
                  <tr key={row.id}>
                    <td className="biz-model__td-code">{row.processCode}</td>
                    <td>{row.name}</td>
                    <td>{row.domainCode || '—'}</td>
                    <td>
                      <span className={`biz-model__badge ${row.status === 'active' ? 'biz-model__badge--ok' : ''}`}>
                        {statusLabel(row.status)}
                      </span>
                    </td>
                    <td title={row.owner && tenantNameByCode.has(row.owner) ? `租户编码：${row.owner}` : undefined}>
                      {row.owner ? tenantNameByCode.get(row.owner) || row.owner : '—'}
                    </td>
                    <td className="biz-model__td-time">{formatTime(row.updateTime)}</td>
                    <td>
                      <div className="biz-model__row-actions">
                        <button type="button" className="biz-model__link" onClick={() => setEditor({ id: row.processCode })} disabled={!meta}>
                          <Pencil size={11} /> 编辑
                        </button>
                        <button
                          type="button"
                          className="biz-model__link"
                          disabled={row.status === 'retired' || rowBusyId === row.id}
                          onClick={() => handleApprove(row.id, row.processCode, row.name)}
                        >
                          <CheckCircle2 size={11} /> 签核
                        </button>
                        <button
                          type="button"
                          className="biz-model__link biz-model__link--danger"
                          disabled={row.status === 'retired' || rowBusyId === row.id}
                          onClick={() => setRetireTarget({ code: row.processCode, label: row.name, kind: 'process' })}
                        >
                          <Archive size={11} /> 退役
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}

              {!loading &&
                kind === 'domain' &&
                domainRows.map(row => (
                  <tr key={row.id}>
                    <td className="biz-model__td-code">{row.domainCode}</td>
                    <td>{row.name}</td>
                    <td>
                      <span className={`biz-model__badge ${row.status === 'active' ? 'biz-model__badge--ok' : ''}`}>
                        {statusLabel(row.status)}
                      </span>
                    </td>
                    <td title={row.owner && tenantNameByCode.has(row.owner) ? `租户编码：${row.owner}` : undefined}>
                      {row.owner ? tenantNameByCode.get(row.owner) || row.owner : '—'}
                    </td>
                    <td>
                      <div className="biz-model__row-actions">
                        <button
                          type="button"
                          className="biz-model__link"
                          onClick={() => setEditor({ id: row.domainCode })}
                          disabled={!meta}
                        >
                          <Pencil size={11} /> 编辑
                        </button>
                        <button
                          type="button"
                          className="biz-model__link"
                          disabled={row.status === 'retired' || rowBusyId === row.id}
                          onClick={() => handleApprove(row.id, row.domainCode, row.name)}
                        >
                          <CheckCircle2 size={11} /> 签核
                        </button>
                        <button
                          type="button"
                          className="biz-model__link biz-model__link--danger"
                          disabled={row.status === 'retired' || rowBusyId === row.id}
                          onClick={() => setRetireTarget({ code: row.domainCode, label: row.name, kind: 'domain' })}
                        >
                          <Archive size={11} /> 退役
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        )}

        <div className="biz-model__pager">
          <span>
            共 {total} 条 · 第 {page} / {totalPages} 页
          </span>
          <button
            type="button"
            className="biz-model__btn"
            disabled={page <= 1 || loading}
            onClick={() => setPage(prev => Math.max(1, prev - 1))}
          >
            上一页
          </button>
          <button
            type="button"
            className="biz-model__btn"
            disabled={page >= totalPages || loading}
            onClick={() => setPage(prev => prev + 1)}
          >
            下一页
          </button>
        </div>
      </div>

      {editor && meta && kind === 'term' && (
        <TermEditor
          termCode={typeof editor.id === 'string' ? editor.id : undefined}
          meta={meta}
          ownerOptions={ownerOptions}
          ownerOptionsError={ownerOptionsError}
          domainOptions={domainOptions}
          notify={notify}
          onClose={() => setEditor(null)}
          onChanged={loadList}
        />
      )}

      {editor && meta && kind === 'process' && (
        <ProcessEditor
          processCode={typeof editor.id === 'string' ? editor.id : undefined}
          meta={meta}
          terms={terms}
          ownerOptions={ownerOptions}
          ownerOptionsError={ownerOptionsError}
          domainOptions={domainOptions}
          notify={notify}
          onClose={() => setEditor(null)}
          onChanged={loadList}
        />
      )}

      {editor && meta && kind === 'domain' && (
        <DomainEditor
          domainId={typeof editor.id === 'string' ? editor.id : undefined}
          meta={meta}
          ownerOptions={ownerOptions}
          ownerOptionsError={ownerOptionsError}
          notify={notify}
          onClose={() => setEditor(null)}
          onChanged={loadList}
        />
      )}

      {retireTarget && (
        <ConfirmDialog
          title={
            retireTarget.kind === 'term' ? '退役业务术语' : retireTarget.kind === 'process' ? '退役业务过程' : '退役业务域'
          }
          message={
            retireTarget.kind === 'term'
              ? `退役「${retireTarget.label}」后不再参与解析，别名同步退役，历史引用保留；不提供物理删除。`
              : retireTarget.kind === 'process'
                ? `退役「${retireTarget.label}」后关联关系保留供追溯，不提供物理删除。`
                : `退役「${retireTarget.label}」后不再接受新的术语/过程挂靠，已挂靠的保留供追溯；不提供物理删除。`
          }
          confirmText="确认退役"
          busy={retiring}
          onCancel={() => setRetireTarget(null)}
          onConfirm={handleRetire}
        />
      )}

      {ambiguityTarget && (
        <AmbiguityDialog
          title={`术语歧义标记 · ${ambiguityTarget.label}`}
          initialFlag={ambiguityTarget.flag}
          initialReason={ambiguityTarget.reason}
          busy={ambiguitySaving}
          onCancel={() => setAmbiguityTarget(null)}
          onSubmit={handleTermAmbiguity}
        />
      )}
    </div>
  );
};

export default BusinessModelPanel;
