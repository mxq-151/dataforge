import React, { useCallback, useState } from 'react';
import SettingsView from './SettingsView';
import { DEFAULT_CONFIG, type AgentUiConfig } from '../../types/agent-backend';
import { readAgentSettings, writeAgentSettings } from '../../config';

/**
 * 设置页的配置持有者（Theia 版）。
 *
 * 读写统一走 dataforge/config 的配置 store（localStorage），不再自行解析存储键。
 * marquezApiUrl 与调度配置就在同一份配置里，保存时由 writeAgentSettings 广播
 * CONFIG_CHANGED_EVENT，已打开的血缘 / 调度模块据此重渲染，无需再同步第二处。
 */
export const SettingsViewHost: React.FC = () => {
  const [config, setConfig] = useState<AgentUiConfig>(() => readAgentSettings());

  const onUpdateConfig = useCallback((partial: Partial<AgentUiConfig>) => {
    setConfig(prev => {
      const next = { ...prev, ...partial };
      writeAgentSettings(next);
      return next;
    });
  }, []);

  const onResetConfig = useCallback(() => {
    setConfig(() => {
      const next = { ...DEFAULT_CONFIG };
      writeAgentSettings(next);
      return next;
    });
  }, []);

  return <SettingsView config={config} onUpdateConfig={onUpdateConfig} onResetConfig={onResetConfig} />;
};
