/**
 * 提交调度闸门的文件级判定（纯逻辑，服务端扫描与单测共用）。
 *
 * 判定顺序：扩展名 → 目录/分层闸门（projectLayout.classifyCodePath）→ Java/Scala 包名规则。
 * 不可提交时 taskType 为 undefined，reason 必须是具体原因，界面逐项展示。
 */
import { ScheduleFile } from './task-node';
import {
    PACKAGE_RULE_HINT,
    classifyCodePath,
    isValidDataForgePackage,
    packageOfSource
} from '../services/projectLayout';

export type FileTaskType = 'SQL' | 'PYTHON' | 'SHELL' | 'SPARK' | 'FLINK';

/** 扩展名 → 默认任务类型（Java/Scala 再按 spark-app / flink-app 区分） */
export const SUBMITTABLE_EXT: Record<string, FileTaskType> = {
    sql: 'SQL',
    py: 'PYTHON',
    sh: 'SHELL',
    bash: 'SHELL',
    java: 'SPARK',
    scala: 'SPARK'
};

export const SUPPORTED_EXT_REASON = '仅支持 .sql / .py / .sh / .bash / .java / .scala';

export interface GateInput {
    path: string;
    relativePath: string;
    name: string;
    ext: string;
    size: number;
    /** Java/Scala 源码正文；提供后才会做包名校验 */
    code?: string;
}

/** 单个文件的完整闸门判定 */
export function classifyScheduleFile(input: GateInput): ScheduleFile {
    const base = { path: input.path, relativePath: input.relativePath, name: input.name, ext: input.ext, size: input.size };
    const taskType = SUBMITTABLE_EXT[input.ext];
    if (!taskType) {
        return { ...base, reason: SUPPORTED_EXT_REASON };
    }

    const gate = classifyCodePath(input.relativePath);
    if (!gate.submittable) {
        return { ...base, reason: gate.reason };
    }

    // spark-app / flink-app 各自独立打包，决定后续编译框架与 DS 任务类型
    let resolved: FileTaskType = taskType;
    if ((input.ext === 'java' || input.ext === 'scala') && gate.area === 'flink-app') {
        resolved = 'FLINK';
    }

    if ((input.ext === 'java' || input.ext === 'scala') && input.code !== undefined) {
        const packageName = packageOfSource(input.code);
        if (!isValidDataForgePackage(packageName)) {
            return {
                ...base,
                reason: packageName
                    ? `包名不符合规则：${packageName}（${PACKAGE_RULE_HINT}）`
                    : `缺少 package 声明（${PACKAGE_RULE_HINT}）`
            };
        }
    }

    return { ...base, taskType: resolved };
}
