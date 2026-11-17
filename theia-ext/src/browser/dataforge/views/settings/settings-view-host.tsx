import React, { useCallback, useState } from 'react';
import SettingsView from './SettingsView';
import { DEFAULT_CONFIG, type OpenCodeConfig } from '../../types/opencode-backend';
import { readAgentSettings, writeAgentSettings } from '../../config';

/**
 * 设置页的配置持有者（Theia 版）。
 *
 * 读写统一走 dataforge/config 的配置 store（localStorage），不再自行解析存储键；
 * 保存时同步数据血缘依赖的 marquezApiUrl，保证「设置里改的地址」对已打开的模块立即生效。
 */
export const SettingsViewHost: React.FC = () => {
  const [config, setConfig] = useState<OpenCodeConfig>(() => readAgentSettings());

  const onUpdateConfig = useCallback((partial: Partial<OpenCodeConfig>) => {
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
