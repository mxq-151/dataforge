/**
 * OpenLineage（SPARK 血缘）参数拼装，移植自原项目 utils/lineageParams.ts。
 *
 * 与原项目一致的硬闸门：只有生产环境注入；文件级 `lineage.enabled=false` 可关闭。
 * 差异：Theia 端尚未移植「逐文件配置」后端，调用方只能传全局配置（设置页 transportUrl），
 * 因此这里保留 fileLineage 参数以便后续接入，但目前实际只使用 globalTransportUrl。
 */
export type LineageDeployEnv = 'prod' | 'gray' | 'test';

export const LINEAGE_PARAM_PREFIX = 'lineage.';
export const LINEAGE_ENABLED_KEY = `${LINEAGE_PARAM_PREFIX}enabled`;
export const LINEAGE_TRANSPORT_URL_KEY = `${LINEAGE_PARAM_PREFIX}transportUrl`;
export const LINEAGE_NAMESPACE_KEY = `${LINEAGE_PARAM_PREFIX}namespace`;

export function shouldInjectLineage(env: LineageDeployEnv): boolean {
    return env === 'prod';
}

export function extractLineageParams(params?: { key: string; value: string }[] | null): Record<string, string> {
    const cfg: Record<string, string> = {};
    (params || []).forEach(item => {
        if (item?.key && item.key.startsWith(LINEAGE_PARAM_PREFIX)) {
            cfg[item.key] = item.value;
        }
    });
    return cfg;
}

export interface BuildOpenLineageArgsOptions {
    env: LineageDeployEnv;
    projectCode?: string;
    globalTransportUrl?: string;
    fileLineage?: Record<string, string> | null;
    taskTypeSupportsLineage?: boolean;
}

/** 返回空数组表示不注入；调用方此时不要改写 others */
export function buildOpenLineageArgs(options: BuildOpenLineageArgsOptions): string[] {
    if (!shouldInjectLineage(options.env)) {
        return [];
    }
    if (options.taskTypeSupportsLineage === false) {
        return [];
    }
    const fileLineage = options.fileLineage || {};
    if (fileLineage[LINEAGE_ENABLED_KEY] === 'false') {
        return [];
    }
    const args = [
        '--conf spark.extraListeners=io.openlineage.spark.agent.OpenLineageSparkListener',
        '--conf spark.openlineage.transport.type=http'
    ];
    const transportUrl = fileLineage[LINEAGE_TRANSPORT_URL_KEY] || options.globalTransportUrl;
    if (transportUrl) {
        args.push(`--conf spark.openlineage.transport.url=${transportUrl}`);
    }
    const namespace = fileLineage[LINEAGE_NAMESPACE_KEY] || options.projectCode;
    if (namespace) {
        args.push(`--conf spark.openlineage.namespace=${namespace}`);
    }
    return args;
}

/** 把血缘参数追加到「其他参数」末尾；空数组时不改动 */
export function applyLineageToOthers(taskParams: unknown, args: string[]): string {
    let params: Record<string, unknown>;
    if (onlyRecord(taskParams)) {
        params = { ...taskParams };
    } else if (typeof taskParams === 'string') {
        try {
            const parsed = JSON.parse(taskParams);
            params = onlyRecord(parsed) ? { ...parsed } : {};
        } catch {
            params = {};
        }
    } else {
        params = {};
    }
    if (args.length === 0) {
        return JSON.stringify(params);
    }
    const existing = String(params.others ?? '').replace(/\r?\n/g, ' ').trim();
    params.others = existing ? `${existing} ${args.join(' ')}` : args.join(' ');
    return JSON.stringify(params);
}

function onlyRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
