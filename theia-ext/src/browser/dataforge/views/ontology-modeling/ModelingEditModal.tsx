/**
 * 节点 / 关系的手动新增与编辑弹窗。
 *
 * 新增与编辑复用同一套表单：传入已存在的实体/关系即为编辑模式，编码只读。
 * 只维护节点与关系的核心字段，属性、外键证据等细节仍在右侧检查器里回写 ModelSpec。
 */

import React from 'react';
import { AlertCircle, X } from 'lucide-react';
import type {
  Cardinality,
  DerivationKind,
  EntityKind,
  EntityNature,
  ModelSpec,
  ModelSpecEntity,
  ModelSpecRelation
} from '../../api/ontologyModeling';
import {
  CARDINALITY_OPTIONS,
  DERIVATION_OPTIONS,
  ENTITY_KIND_OPTIONS,
  ENTITY_NATURE_OPTIONS,
  entityNatureOf
} from './ontologyModelSpec';

interface EditorShellProps {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer: React.ReactNode;
}

const EditorShell: React.FC<EditorShellProps> = ({ title, onClose, children, footer }) => (
  <div className="om-modal" role="dialog" aria-modal="true" aria-label={title}>
    <div className="om-modal__mask" onClick={onClose} />
    <div className="om-modal__content">
      <div className="om-launcher">
        <div className="om-launcher__head">
          <span>{title}</span>
          <button type="button" className="om-icon-btn" title="关闭" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        <div className="om-launcher__body">{children}</div>
        <div className="om-launcher__footer">{footer}</div>
      </div>
    </div>
  </div>
);

interface EntityEditorProps {
  model: ModelSpec;
  /** 传入时为编辑模式。 */
  entity?: ModelSpecEntity;
  onClose: () => void;
  onSave: (entity: ModelSpecEntity) => void;
}

interface EntityFormState {
  entityCode: string;
  name: string;
  entityKind: EntityKind;
  entityNature: EntityNature;
  grain: string;
  description: string;
  domainCodes: string[];
}

const toEntityForm = (entity?: ModelSpecEntity): EntityFormState => ({
  entityCode: entity?.entityCode ?? '',
  name: entity?.name ?? '',
  entityKind: entity?.entityKind ?? 'event',
  entityNature: entity ? entityNatureOf(entity) : 'physical',
  grain: entity?.grain ?? '',
  description: entity?.description ?? '',
  domainCodes: entity?.domainCodes ? [...entity.domainCodes] : []
});

export const EntityEditorModal: React.FC<EntityEditorProps> = ({ model, entity, onClose, onSave }) => {
  const editing = entity != null;
  const [form, setForm] = React.useState<EntityFormState>(() => toEntityForm(entity));
  const [error, setError] = React.useState<string | null>(null);

  const toggleDomain = (domainCode: string): void => {
    setForm(prev => ({
      ...prev,
      domainCodes: prev.domainCodes.includes(domainCode)
        ? prev.domainCodes.filter(code => code !== domainCode)
        : [...prev.domainCodes, domainCode]
    }));
  };

  const handleSubmit = (): void => {
    const entityCode = form.entityCode.trim();
    const name = form.name.trim();
    if (!entityCode) {
      setError('请填写节点编码');
      return;
    }
    if (!name) {
      setError('请填写节点名称');
      return;
    }
    const duplicated = model.entities.some(
      candidate => candidate.entityCode === entityCode && candidate.entityCode !== entity?.entityCode
    );
    if (duplicated) {
      setError(`节点编码「${entityCode}」已存在`);
      return;
    }
    const base: ModelSpecEntity = entity ?? {
      entityCode,
      name,
      domainCodes: [],
      representedBy: [],
      naturalKey: [],
      attributes: []
    };
    onSave({
      ...base,
      entityCode,
      name,
      entityKind: form.entityKind,
      entityNature: form.entityNature,
      domainCodes: form.domainCodes,
      ...(form.grain.trim() ? { grain: form.grain.trim() } : { grain: undefined }),
      ...(form.description.trim() ? { description: form.description.trim() } : { description: undefined })
    });
  };

  return (
    <EditorShell
      title={editing ? '编辑节点' : '添加节点'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="om-btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="om-btn om-btn--primary" onClick={handleSubmit}>
            {editing ? '保存' : '添加'}
          </button>
        </>
      }
    >
      {error && (
        <div className="om-editor__error">
          <AlertCircle size={13} />
          <span>{error}</span>
        </div>
      )}
      <div className="om-field">
        <label className="om-field__label">节点编码</label>
        <input
          className={`om-input ${editing ? 'om-input--readonly' : ''}`}
          value={form.entityCode}
          readOnly={editing}
          placeholder="例如 order_item"
          spellCheck={false}
          onChange={event => setForm({ ...form, entityCode: event.target.value })}
        />
      </div>
      <div className="om-field">
        <label className="om-field__label">节点名称</label>
        <input
          className="om-input"
          value={form.name}
          placeholder="填写业务概念名称"
          onChange={event => setForm({ ...form, name: event.target.value })}
        />
      </div>
      <div className="om-field">
        <label className="om-field__label">节点种类</label>
        <select
          className="om-input"
          value={form.entityKind}
          onChange={event => setForm({ ...form, entityKind: event.target.value as EntityKind })}
        >
          {ENTITY_KIND_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>
              {option.label} · {option.hint}
            </option>
          ))}
        </select>
      </div>
      <div className="om-field">
        <label className="om-field__label">概念本质</label>
        <select
          className="om-input"
          value={form.entityNature}
          onChange={event => setForm({ ...form, entityNature: event.target.value as EntityNature })}
        >
          {ENTITY_NATURE_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>
              {option.label} · {option.hint}
            </option>
          ))}
        </select>
      </div>
      <div className="om-field">
        <label className="om-field__label">业务域</label>
        <div className="om-chips">
          {model.domains.length === 0 && <span className="om-empty-hint">还没有业务域</span>}
          {model.domains.map(domain => (
            <button
              type="button"
              key={domain.domainCode}
              className={`om-chip ${form.domainCodes.includes(domain.domainCode) ? 'om-chip--active' : ''}`}
              onClick={() => toggleDomain(domain.domainCode)}
            >
              {domain.name || domain.domainCode}
            </button>
          ))}
        </div>
      </div>
      <div className="om-field">
        <label className="om-field__label">粒度</label>
        <input
          className="om-input"
          value={form.grain}
          placeholder="描述业务粒度，例如：一行对应一个业务对象/过程记录"
          onChange={event => setForm({ ...form, grain: event.target.value })}
        />
      </div>
      <div className="om-field">
        <label className="om-field__label">描述</label>
        <textarea
          className="om-input om-textarea"
          rows={2}
          value={form.description}
          placeholder="一句话说明这个节点的业务含义"
          onChange={event => setForm({ ...form, description: event.target.value })}
        />
      </div>
    </EditorShell>
  );
};

interface RelationEditorProps {
  model: ModelSpec;
  /** 传入时为编辑模式。 */
  relation?: ModelSpecRelation;
  onClose: () => void;
  onSave: (relation: ModelSpecRelation) => void;
}

interface RelationFormState {
  relationCode: string;
  name: string;
  fromEntity: string;
  toEntity: string;
  cardinality: Cardinality;
  derivation: DerivationKind | '';
  derivationNote: string;
  fromRole: string;
  toRole: string;
  optional: boolean;
}

const toRelationForm = (model: ModelSpec, relation?: ModelSpecRelation): RelationFormState => ({
  relationCode: relation?.relationCode ?? '',
  name: relation?.name ?? '',
  fromEntity: relation?.fromEntity ?? model.entities[0]?.entityCode ?? '',
  toEntity: relation?.toEntity ?? model.entities[1]?.entityCode ?? model.entities[0]?.entityCode ?? '',
  cardinality: relation?.cardinality ?? 'many_to_one',
  derivation: relation?.derivation ?? '',
  derivationNote: relation?.derivationNote ?? '',
  fromRole: relation?.fromRole ?? '',
  toRole: relation?.toRole ?? '',
  optional: relation?.optional === true
});

/** 未填写编码时按两端实体生成一个不冲突的默认编码。 */
const defaultRelationCode = (model: ModelSpec, fromEntity: string, toEntity: string): string => {
  const existing = new Set(model.relations.map(relation => relation.relationCode));
  let code = `${fromEntity}_ref_${toEntity}`;
  let index = 2;
  while (existing.has(code)) {
    code = `${fromEntity}_ref_${toEntity}_${index}`;
    index += 1;
  }
  return code;
};

export const RelationEditorModal: React.FC<RelationEditorProps> = ({ model, relation, onClose, onSave }) => {
  const editing = relation != null;
  const [form, setForm] = React.useState<RelationFormState>(() => toRelationForm(model, relation));
  const [error, setError] = React.useState<string | null>(null);

  const entityName = (code: string): string => model.entities.find(entity => entity.entityCode === code)?.name || code;

  const handleSubmit = (): void => {
    if (model.entities.length < 2) {
      setError('至少需要两个节点才能建立关系');
      return;
    }
    if (!form.fromEntity || !form.toEntity) {
      setError('请选择关系的起点和终点节点');
      return;
    }
    if (form.fromEntity === form.toEntity) {
      setError('起点和终点不能是同一个节点');
      return;
    }
    const relationCode = (form.relationCode.trim() || defaultRelationCode(model, form.fromEntity, form.toEntity)).trim();
    const duplicated = model.relations.some(
      candidate => candidate.relationCode === relationCode && candidate.relationCode !== relation?.relationCode
    );
    if (duplicated) {
      setError(`关系编码「${relationCode}」已存在`);
      return;
    }
    const name = form.name.trim() || `${entityName(form.fromEntity)} 关联 ${entityName(form.toEntity)}`;
    const base: ModelSpecRelation = relation ?? {
      relationCode,
      name,
      fromEntity: form.fromEntity,
      toEntity: form.toEntity,
      cardinality: form.cardinality,
      evidence: []
    };
    onSave({
      ...base,
      relationCode,
      name,
      fromEntity: form.fromEntity,
      toEntity: form.toEntity,
      cardinality: form.cardinality,
      ...(form.derivation ? { derivation: form.derivation } : { derivation: undefined }),
      ...(form.derivationNote.trim() ? { derivationNote: form.derivationNote.trim() } : { derivationNote: undefined }),
      ...(form.fromRole.trim() ? { fromRole: form.fromRole.trim() } : { fromRole: undefined }),
      ...(form.toRole.trim() ? { toRole: form.toRole.trim() } : { toRole: undefined }),
      optional: form.optional
    });
  };

  return (
    <EditorShell
      title={editing ? '编辑关系' : '添加关系'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="om-btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="om-btn om-btn--primary" onClick={handleSubmit}>
            {editing ? '保存' : '添加'}
          </button>
        </>
      }
    >
      {error && (
        <div className="om-editor__error">
          <AlertCircle size={13} />
          <span>{error}</span>
        </div>
      )}
      <div className="om-field">
        <label className="om-field__label">关系编码</label>
        <input
          className={`om-input ${editing ? 'om-input--readonly' : ''}`}
          value={form.relationCode}
          readOnly={editing}
          placeholder="留空自动生成，例如 order_ref_customer"
          spellCheck={false}
          onChange={event => setForm({ ...form, relationCode: event.target.value })}
        />
      </div>
      <div className="om-field">
        <label className="om-field__label">关系名称</label>
        <input
          className="om-input"
          value={form.name}
          placeholder="留空按起止节点自动生成"
          onChange={event => setForm({ ...form, name: event.target.value })}
        />
      </div>
      <div className="om-field">
        <label className="om-field__label">起点节点</label>
        <select
          className="om-input"
          value={form.fromEntity}
          onChange={event => setForm({ ...form, fromEntity: event.target.value })}
        >
          {model.entities.map(entity => (
            <option key={entity.entityCode} value={entity.entityCode}>
              {entity.name} ({entity.entityCode})
            </option>
          ))}
        </select>
      </div>
      <div className="om-field">
        <label className="om-field__label">终点节点</label>
        <select
          className="om-input"
          value={form.toEntity}
          onChange={event => setForm({ ...form, toEntity: event.target.value })}
        >
          {model.entities.map(entity => (
            <option key={entity.entityCode} value={entity.entityCode}>
              {entity.name} ({entity.entityCode})
            </option>
          ))}
        </select>
      </div>
      <div className="om-field">
        <label className="om-field__label">基数</label>
        <select
          className="om-input"
          value={form.cardinality}
          onChange={event => setForm({ ...form, cardinality: event.target.value as Cardinality })}
        >
          {CARDINALITY_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>
              {option.label} · {option.hint}
            </option>
          ))}
        </select>
      </div>
      <div className="om-field">
        <label className="om-field__label">推导方式</label>
        <select
          className="om-input"
          value={form.derivation}
          onChange={event => setForm({ ...form, derivation: event.target.value as DerivationKind | '' })}
        >
          <option value="">按证据自动推断</option>
          {DERIVATION_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>
              {option.label} · {option.hint}
            </option>
          ))}
        </select>
        <input
          className="om-input"
          style={{ marginTop: 6 }}
          placeholder="说明推导依据，例如：按稳定业务标识归并"
          value={form.derivationNote}
          onChange={event => setForm({ ...form, derivationNote: event.target.value })}
        />
      </div>
      <div className="om-field">
        <label className="om-field__label">角色名</label>
        <div className="om-inline">
          <input
            className="om-input om-input--mini"
            placeholder="起点角色"
            value={form.fromRole}
            onChange={event => setForm({ ...form, fromRole: event.target.value })}
          />
          <input
            className="om-input om-input--mini"
            placeholder="终点角色"
            value={form.toRole}
            onChange={event => setForm({ ...form, toRole: event.target.value })}
          />
        </div>
      </div>
      <label className="om-checkbox">
        <input
          type="checkbox"
          checked={form.optional}
          onChange={event => setForm({ ...form, optional: event.target.checked })}
        />
        可选关系
      </label>
    </EditorShell>
  );
};
