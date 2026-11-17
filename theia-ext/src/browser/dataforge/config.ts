/**
 * Theia 版 dataforge 配置读取。
 *
 * 原实现把配置放在 Electron bridge 的 Store 文件（opencode-config.json）里；
 * Theia 渲染进程没有 bridge，改为 localStorage 存一份 JSON，键与旧版 localStorage 迁移口径一致。
 * 目前只包含数据血缘依赖的 Marquez 地址，设置模块迁移后在这里继续扩展。
 */
export interface DataforgeConfig {
    /** Marquez API 地址，例如 http://localhost:5000 */
    marquezApiUrl: string;
}

export const DEFAULT_DATAFORGE_CONFIG: DataforgeConfig = {
    marquezApiUrl: '',
};

const STORAGE_KEY = 'dataforge_config';

/** 配置变化事件：设置页保存后广播，已打开的模块据此刷新 */
export const CONFIG_CHANGED_EVENT = 'dataforge:config-changed';

export function readConfig(): DataforgeConfig {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) {
            return { ...DEFAULT_DATAFORGE_CONFIG };
        }
        const parsed = JSON.parse(raw) as Partial<DataforgeConfig>;
        return { ...DEFAULT_DATAFORGE_CONFIG, ...parsed };
    } catch {
        return { ...DEFAULT_DATAFORGE_CONFIG };
    }
}

export function writeConfig(patch: Partial<DataforgeConfig>): DataforgeConfig {
    const next = { ...readConfig(), ...patch };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(CONFIG_CHANGED_EVENT, { detail: next }));
    return next;
}
