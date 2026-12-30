import React from 'react';
import { Plus } from 'lucide-react';
import type {
  RangerAccessType,
  RangerResourceDef,
  RangerRoleMapping,
  RangerServiceView
} from '../../../../api/ranger';
import type { MultiSelectOption } from '../MultiSelect';
import RangerPolicyResourceSection, { type ResourceSectionActions } from './RangerPolicyResourceSection';
import { PolicyItemEditor, RoleItemEditor } from './PrincipalEditors';
import type {
  ColumnMeta,
  HbaseFamilyMeta,
  PolicyForm,
  PolicyItemForm,
  RoleItemForm,
  ServiceResourceMeta
} from './types';
import type { RangerServiceFlags } from './useRangerServiceFlags';

export interface PolicyDialogActions {
  patchForm: (patch: Partial<PolicyForm>) => void;
  changeService: (name: string) => Promise<void> | void;
  submit: () => Promise<void> | void;
  updateItem: (kind: 'allowItems' | 'denyItems', index: number, patch: Partial<PolicyItemForm>) => void;
  addItem: (kind: 'allowItems' | 'denyItems') => void;
  removeItem: (kind: 'allowItems' | 'denyItems', index: number) => void;
  updateRoleItem: (
    kind: 'allowRoleItems' | 'denyRoleItems',
    index: number,
    patch: Partial<RoleItemForm>
  ) => void;
  addRoleItem: (kind: 'allowRoleItems' | 'denyRoleItems') => void;
  removeRoleItem: (kind: 'allowRoleItems' | 'denyRoleItems', index: number) => void;
}

interface Props {
  open: boolean;
  form: PolicyForm;
  services: RangerServiceView[];
  resourceDefs: RangerResourceDef[];
  resourceValues: Record<string, string[]>;
  accessTypes: RangerAccessType[];
  defsLoading: boolean;
  serviceResourceMeta: ServiceResourceMeta | null;
  columnMeta: Record<string, ColumnMeta>;
  columnSearch: Record<string, string>;
  familyMeta: Record<string, HbaseFamilyMeta>;
  hbaseNamespace: string;
  customResourceInput: Record<string, string>;
  userOptions: MultiSelectOption<string>[];
  userLoadError: string | null;
  roleMappings: RangerRoleMapping[];
  rangerRoleOptions: MultiSelectOption<string>[];
  flags: RangerServiceFlags;
  submitLoading: boolean;
  unavailable: boolean;
  actions: PolicyDialogActions;
  resourceActions: ResourceSectionActions;
  onClose: () => void;
}

/** 策略新建/编辑弹窗：基本信息、资源区、四类授权项与底部操作。 */
const RangerPolicyDialog: React.FC<Props> = ({
  open,
  form,
  services,
  resourceDefs,
  resourceValues,
  accessTypes,
  defsLoading,
  serviceResourceMeta,
  columnMeta,
  columnSearch,
  familyMeta,
  hbaseNamespace,
  customResourceInput,
  userOptions,
  userLoadError,
  roleMappings,
  rangerRoleOptions,
  flags,
  submitLoading,
  unavailable,
  actions,
  resourceActions,
  onClose
}) => {
  if (!open) return null;
  return (
    <div className="sys-mgmt__modal-overlay">
      <div className="sys-mgmt__modal sys-mgmt__modal--wide">
        <div className="sys-mgmt__modal-header">
          <h3>{form.id ? `编辑 Ranger 策略 #${form.id}` : '新建 Ranger 策略'}</h3>
          <button className="sys-mgmt__modal-close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="sys-mgmt__modal-body">
          <div className="sys-mgmt__form-row">
            <div className="sys-mgmt__form-group">
              <label>
                Ranger 服务 <span className="sys-mgmt__required">*</span>
              </label>
              <select
                className="sys-mgmt__select"
                value={form.serviceName}
                disabled={!!form.id}
                onChange={e => void actions.changeService(e.target.value)}
              >
                {services.map(s => (
                  <option key={s.name} value={s.name}>
                    {s.displayName || s.name}（{s.name}）
                  </option>
                ))}
              </select>
            </div>
            <div className="sys-mgmt__form-group">
              <label>
                策略名称 <span className="sys-mgmt__required">*</span>
              </label>
              <input
                className="sys-mgmt__input"
                value={form.name}
                maxLength={100}
                placeholder="如 dw-orders-alice"
                onChange={e => actions.patchForm({ name: e.target.value })}
              />
            </div>
          </div>

          <div className="sys-mgmt__form-group">
            <label>描述</label>
            <textarea
              className="sys-mgmt__textarea"
              rows={2}
              value={form.description}
              placeholder="可选填，例如：alice 可读写 dw.orders"
              onChange={e => actions.patchForm({ description: e.target.value })}
            />
          </div>

          <div className="sys-mgmt__form-group">
            <label>启用状态</label>
            <div className="sys-mgmt__switch">
              <button
                className={`sys-mgmt__switch-btn ${form.isEnabled ? 'sys-mgmt__switch-btn--active' : ''}`}
                onClick={() => actions.patchForm({ isEnabled: true })}
              >
                启用
              </button>
              <button
                className={`sys-mgmt__switch-btn ${!form.isEnabled ? 'sys-mgmt__switch-btn--active' : ''}`}
                onClick={() => actions.patchForm({ isEnabled: false })}
              >
                停用
              </button>
            </div>
          </div>

          <RangerPolicyResourceSection
            form={form}
            resourceDefs={resourceDefs}
            resourceValues={resourceValues}
            defsLoading={defsLoading}
            serviceResourceMeta={serviceResourceMeta}
            columnMeta={columnMeta}
            columnSearch={columnSearch}
            familyMeta={familyMeta}
            hbaseNamespace={hbaseNamespace}
            customResourceInput={customResourceInput}
            flags={flags}
            actions={resourceActions}
          />

          <div className="sys-mgmt__form-group">
            <label>允许授权项（显式用户 / 角色标识）</label>
            {form.allowItems.map((item, idx) => (
              <PolicyItemEditor
                key={idx}
                item={item}
                index={idx}
                totalItems={form.allowItems.length}
                accessTypes={accessTypes}
                userOptions={userOptions}
                userLoadError={userLoadError}
                roleMappings={roleMappings}
                rangerRoleOptions={rangerRoleOptions}
                onPatch={patch => actions.updateItem('allowItems', idx, patch)}
                onRemove={() => actions.removeItem('allowItems', idx)}
              />
            ))}
            <button className="sys-mgmt__btn" onClick={() => actions.addItem('allowItems')}>
              <Plus size={14} /> 添加允许项
            </button>
          </div>

          <div className="sys-mgmt__form-group">
            <label>允许角色授权项（代理用户 + 角色）</label>
            {form.allowRoleItems.map((item, idx) => (
              <RoleItemEditor
                key={idx}
                item={item}
                index={idx}
                totalItems={form.allowRoleItems.length}
                accessTypes={accessTypes}
                roleMappings={roleMappings}
                onPatch={patch => actions.updateRoleItem('allowRoleItems', idx, patch)}
                onRemove={() => actions.removeRoleItem('allowRoleItems', idx)}
              />
            ))}
            <button className="sys-mgmt__btn" onClick={() => actions.addRoleItem('allowRoleItems')}>
              <Plus size={14} /> 添加角色授权项
            </button>
          </div>

          <div className="sys-mgmt__form-group">
            <label>拒绝授权项（优先级高于允许）</label>
            {form.denyItems.map((item, idx) => (
              <PolicyItemEditor
                key={idx}
                item={item}
                index={idx}
                totalItems={form.denyItems.length}
                accessTypes={accessTypes}
                userOptions={userOptions}
                userLoadError={userLoadError}
                roleMappings={roleMappings}
                rangerRoleOptions={rangerRoleOptions}
                onPatch={patch => actions.updateItem('denyItems', idx, patch)}
                onRemove={() => actions.removeItem('denyItems', idx)}
              />
            ))}
            <button className="sys-mgmt__btn" onClick={() => actions.addItem('denyItems')}>
              <Plus size={14} /> 添加拒绝项
            </button>
          </div>

          <div className="sys-mgmt__form-group">
            <label>拒绝角色授权项</label>
            {form.denyRoleItems.map((item, idx) => (
              <RoleItemEditor
                key={idx}
                item={item}
                index={idx}
                totalItems={form.denyRoleItems.length}
                accessTypes={accessTypes}
                roleMappings={roleMappings}
                onPatch={patch => actions.updateRoleItem('denyRoleItems', idx, patch)}
                onRemove={() => actions.removeRoleItem('denyRoleItems', idx)}
              />
            ))}
            <button className="sys-mgmt__btn" onClick={() => actions.addRoleItem('denyRoleItems')}>
              <Plus size={14} /> 添加拒绝角色项
            </button>
          </div>
        </div>
        <div className="sys-mgmt__modal-footer">
          <button className="sys-mgmt__btn" onClick={onClose}>
            取消
          </button>
          <button
            className="sys-mgmt__btn sys-mgmt__btn--primary"
            disabled={submitLoading || unavailable}
            onClick={() => void actions.submit()}
          >
            {submitLoading ? '保存中...' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default RangerPolicyDialog;
