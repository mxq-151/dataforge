/**
 * SPARK 任务与 JAR 资源回填的纯逻辑（不依赖 React / Theia）。
 *
 * 与 DS 3.4.1 的约定（已用真实接口验证）：
 * - 资源上传：POST /resources（multipart：type=FILE, name, file, currentDir）
 * - 目录创建：POST /resources/directory（type=FILE, name=/项目/目录, currentDir=/base）
 * - mainJar：任务参数里的 `{ resourceName: "<baseDir>/<项目>/<目录>/<文件>.jar" }`
 *   （API 客户端会把字符串 mainJar 自动包装成 {resourceName}）
 * - appName：`{开发项目编码}.{最终工作流名}.{任务名}`
 */

export type SparkProgramType = 'JAVA' | 'SCALA' | 'PYTHON' | 'SQL';

/** 从源码提取 package（与原项目 compileService 的正则一致） */
export function extractSourcePackage(code: string): string {
    const match = code.match(/^package\s+([\w.]+)\s*;?\s*$/m);
    return match ? match[1] : '';
}

/** 只有 Java/Scala 源码需要编译并上传 jar */
export function isCompilableFile(fileName: string, taskType?: string): boolean {
    const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
    if (!taskType) {
        return false;
    }
    if (taskType === 'SPARK' || taskType === 'FLINK') {
        return ext === 'java' || ext === 'scala';
    }
    return taskType === 'JAVA' && ext === 'java';
}

export function splitPath(value: string): string[] {
    return value.replace(/\\/g, '/').split('/').filter(Boolean);
}

/** 文件相对项目根目录的目录部分（用于资源中心目录层级） */
export function dirPathOf(filePath: string, rootPath?: string): string {
    const normalized = filePath.replace(/\\/g, '/');
    const root = (rootPath ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    const rel = root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized;
    const idx = rel.lastIndexOf('/');
    return idx <= 0 ? '' : rel.slice(0, idx);
}

export function formatUploadStamp(date: Date): string {
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** 与原项目一致：{源文件名去扩展名}_{yyyyMMddHHmmss}.jar */
export function buildUploadFileName(fileName: string, date: Date): string {
    const base = fileName.replace(/\.[^.]+$/, '') || 'app';
    return `${base}_${formatUploadStamp(date)}.jar`;
}

/** 资源中心内创建的目录：/项目编码/相对目录 */
export function buildResourceDir(projectCode: string | undefined, dirPath: string): string {
    return `/${[projectCode, dirPath].filter(Boolean).join('/')}`;
}

/** 回填到 mainJar 的完整资源路径 */
export function buildResourceFullName(baseDir: string, projectCode: string | undefined, dirPath: string, uploadFileName: string): string {
    return [baseDir.replace(/\/+$/, ''), projectCode, dirPath, uploadFileName].filter(Boolean).join('/');
}

export function sparkProgramType(ext: string): SparkProgramType {
    switch (ext.toLowerCase()) {
        case 'java': return 'JAVA';
        case 'scala': return 'SCALA';
        case 'py': return 'PYTHON';
        case 'sql': return 'SQL';
        default: return 'SCALA';
    }
}

/** 安全解析 taskParams（非法 JSON 回退空对象） */
export function parseTaskParams(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object') {
        return { ...(value as Record<string, unknown>) };
    }
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    }
    return {};
}

/** 把上传后的资源路径写入 mainJar，并补齐 SPARK 程序类型/主类 */
export function applyCompiledJar(
    taskParams: unknown,
    input: { resourcePath: string; ext: string; mainClass: string }
): string {
    const params = parseTaskParams(taskParams);
    params.mainJar = input.resourcePath;
    params.programType = sparkProgramType(input.ext);
    if (input.mainClass) {
        params.mainClass = input.mainClass;
    }
    return JSON.stringify(params);
}

/** appName = {开发项目编码}.{最终工作流名}.{任务名}，与原项目保存前重建口径一致 */
export function applySparkAppName(
    taskParams: unknown,
    input: { projectCode?: string; workflowName: string; taskName: string }
): string {
    const params = parseTaskParams(taskParams);
    const prefix = [input.projectCode, input.workflowName, input.taskName].filter(Boolean).join('.');
    params.appName = prefix;
    return JSON.stringify(params);
}
