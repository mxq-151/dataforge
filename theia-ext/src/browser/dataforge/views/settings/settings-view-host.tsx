import React, { useCallback, useState } from 'react';
import SettingsView from './SettingsView';
import { DEFAULT_CONFIG, type OpenCodeConfig } from '../../types/opencode-backend';
import { readConfig, writeConfig } from '../../config';

/**
 * 设置页的配置持有者（Theia 版）。
 *
 * 原实现通过 Electron bridge 的 Store 文件持久化；Theia 渲染进程没有 bridge，
 * 这里用 localStorage 保存同一份 OpenCodeConfig，并在保存时同步数据血缘依赖的
 * marquezApiUrl，保证「设置里改的地址」对已打开的模块立即生效。
 */
const STORAGE_KEY = 'dataforge_opencode_config';

function loadConfig(): OpenCodeConfig {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        const stored: Partial<OpenCodeConfig> = raw ? JSON.parse(raw) : {};
        // 仅保留当前配置模型已定义的键，避免已移除的配置项（如 pom/scala 相关）继续留在本地存储
        const cleaned = Object.fromEntries(
            Object.entries(stored).filter(([key, value]) => value !== null && key in DEFAULT_CONFIG)
        ) as Partial<OpenCodeConfig>;
        const config = { ...DEFAULT_CONFIG, ...cleaned };
        if (!config.marquezApiUrl) {
            config.marquezApiUrl = readConfig().marquezApiUrl;
        }
        return config;
    } catch {
        return { ...DEFAULT_CONFIG };
    }
}

function persist(config: OpenCodeConfig): void {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    writeConfig({ marquezApiUrl: config.marquezApiUrl ?? '' });
}

export const SettingsViewHost: React.FC = () => {
    const [config, setConfig] = useState<OpenCodeConfig>(() => loadConfig());

    const onUpdateConfig = useCallback((partial: Partial<OpenCodeConfig>) => {
        setConfig(prev => {
            const next = { ...prev, ...partial };
            persist(next);
            return next;
        });
    }, []);

    const onResetConfig = useCallback(() => {
        setConfig(() => {
            const next = { ...DEFAULT_CONFIG };
            persist(next);
            return next;
        });
    }, []);

    return (
        <SettingsView
            config={config}
            onUpdateConfig={onUpdateConfig}
            onResetConfig={onResetConfig}
        />
    );
};
