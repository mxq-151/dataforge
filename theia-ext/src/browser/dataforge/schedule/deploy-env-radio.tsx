import * as React from '@theia/core/shared/react';
import { DEPLOY_ENV_OPTIONS, DEFAULT_DEPLOY_ENV, DeployEnv } from './schedule-shared';
import './deploy-env-radio.css';

export interface DeployEnvRadioProps {
  value: DeployEnv;
  onChange: (env: DeployEnv) => void;
  disabled?: boolean;
  /**
   * 逐选项禁用（如当前角色不是运维人员时禁用「生产」）：
   * 禁用的选项置灰且不可点，仍展示在列表里，让用户看得到「有这一档、但当前角色进不去」。
   */
  disabledValues?: readonly DeployEnv[];
  /** 追加在选项后的说明文案（如「将作为工作流名称后缀」），不传则不渲染 */
  hint?: string;
}

/**
 * 提交调度的「环境」单选（生产 / 灰度 / 测试，默认测试）—— 移植自原项目
 * `views/dev-assistant/DeployEnvRadio.tsx`，样式与交互保持一致。
 *
 * 选中的环境同时决定工作流名后缀与任务名环境段（见 name-rules），
 * 并在生产环境触发数据血缘注入；生产一档受角色准入限制（disabledValues）。
 */
const DeployEnvRadio: React.FC<DeployEnvRadioProps> = ({ value = DEFAULT_DEPLOY_ENV, onChange, disabled = false, disabledValues, hint }) => {
  // 同一会话里两个弹窗可能先后挂载，用 useId 保证 radio group 的 name 不冲突
  const groupName = React.useId();

  return (
    <div className="deploy-env-radio" role="radiogroup" aria-label="环境">
      {DEPLOY_ENV_OPTIONS.map(opt => {
        const active = opt.value === value;
        // 角色禁用与整体禁用分开：整体禁用不该套上「仅运维工程师可发起」这句说明
        const roleDisabled = disabledValues?.includes(opt.value) ?? false;
        const optionDisabled = disabled || roleDisabled;
        return (
          <label
            key={opt.value}
            className={`deploy-env-radio__item${active ? ' deploy-env-radio__item--active' : ''}${optionDisabled ? ' deploy-env-radio__item--disabled' : ''}`}
            title={roleDisabled ? `${opt.label}环境仅运维工程师可发起` : undefined}
          >
            <input
              type="radio"
              name={groupName}
              value={opt.value}
              checked={active}
              disabled={optionDisabled}
              onChange={() => onChange(opt.value)}
            />
            <span>{opt.label}</span>
          </label>
        );
      })}
      {hint && <span className="deploy-env-radio__hint">{hint}</span>}
    </div>
  );
};

export default DeployEnvRadio;
