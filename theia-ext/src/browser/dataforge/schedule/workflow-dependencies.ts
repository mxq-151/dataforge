/**
 * 批量提交调度的依赖关系重建（Theia 版）。
 *
 * 原项目 `utils/schedulerMapping.ts` 中与「代码头 @依赖」相关的最小实现：
 * - 解析 `@依赖: {调度项目}.{前置任务}`；
 * - 同工作流内的依赖直接连边；
 * - 跨文件夹/跨项目的依赖解析为调度系统中真实存在的任务后，生成专属
 *   `前置依赖_{任务名}` DEPENDENT 节点并连边；
 * - 提交前检查依赖图无环，并按依赖分层布局。
 *
 * 画布式工作流编辑器未移植（见 `FolderScheduleDialog` 的说明），这里只保留
 * 提交链路真正需要的图计算，节点坐标由分层布局直接算出。
 */
import {
    DSDependentTaskParams,
    DSWorkflowEdge,
    DSWorkflowTaskNode,
    Priority
} from '../types/dolphinscheduler';

/** 代码头 @依赖 的前置任务引用：{调度项目}.{前置任务名称} */
export interface HeaderDependency {
    projectCode: string;
    taskName: string;
}

/** 已解析并确认存在的前置任务 */
export interface ResolvedDependency {
    projectCode: number;
    definitionCode: number;
    taskCode: number;
    taskName: string;
    label: string;
}

/** 解析 @依赖 的值：逗号分隔、忽略「无」与空项、去重 */
export function parseDependencyHeader(value: string | null | undefined): HeaderDependency[] {
    if (!value) {
        return [];
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed === '无') {
        return [];
    }
    const deps: HeaderDependency[] = [];
    const seen = new Set<string>();
    for (const raw of trimmed.split(',')) {
        const token = raw.trim();
        if (!token || token === '无') {
            continue;
        }
        const dotIdx = token.indexOf('.');
        const projectCode = dotIdx >= 0 ? token.slice(0, dotIdx).trim() : '';
        const taskName = dotIdx >= 0 ? token.slice(dotIdx + 1).trim() : token.trim();
        if (!taskName) {
            continue;
        }
        const key = `${projectCode}.${taskName}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        deps.push({ projectCode, taskName });
    }
    return deps;
}

/** DEPENDENT 节点名：前置依赖_{任务名}，每个任务独立一个，避免互相覆盖 */
export function dependentNodeName(taskName: string): string {
    return `前置依赖_${taskName}`;
}

/** 构造 DEPENDENT 节点：AND 关系、任一前置失败即失败、每 10 秒轮询 */
export function buildDependentTaskNode(
    deps: ResolvedDependency[],
    code: number,
    x: number,
    y: number,
    name?: string
): DSWorkflowTaskNode {
    const taskParams: DSDependentTaskParams = {
        dependence: {
            relation: 'AND',
            dependTaskList: [
                {
                    relation: 'AND',
                    dependItemList: deps.map(dep => ({
                        projectCode: dep.projectCode,
                        definitionCode: dep.definitionCode,
                        depTaskCode: dep.taskCode,
                        cycle: 'day',
                        dateValue: 'today'
                    }))
                }
            ],
            failurePolicy: 'DEPENDENT_FAILURE_FAILURE',
            checkInterval: 10,
            failureWaitingTime: 0
        }
    };
    return {
        code,
        name: name ?? dependentNodeName(deps.map(dep => dep.taskName).join('_')),
        taskType: 'DEPENDENT',
        description: `等待前置任务完成: ${deps.map(dep => dep.label).join(', ')}`,
        taskParams: JSON.stringify(taskParams),
        flag: 'YES',
        taskPriority: Priority.MEDIUM,
        workerGroup: 'default',
        environmentCode: -1,
        failRetryTimes: 0,
        failRetryInterval: 1,
        timeoutFlag: 'CLOSE',
        timeout: 0,
        delayTime: 0,
        x,
        y
    };
}

/** 依赖图环检测：返回环上的节点名，无环返回 null */
export function findDependencyCycle(
    nodes: DSWorkflowTaskNode[],
    edges: DSWorkflowEdge[]
): string[] | null {
    const adjacency = new Map<number, number[]>();
    for (const edge of edges) {
        if (!adjacency.has(edge.sourceCode)) {
            adjacency.set(edge.sourceCode, []);
        }
        adjacency.get(edge.sourceCode)!.push(edge.targetCode);
    }
    const nameByCode = new Map<number, string>(nodes.map(node => [node.code, node.name] as const));
    const color = new Map<number, 0 | 1 | 2>();
    const path: number[] = [];

    const dfs = (current: number): number[] | null => {
        color.set(current, 1);
        path.push(current);
        for (const next of adjacency.get(current) || []) {
            const state = color.get(next) ?? 0;
            if (state === 1) {
                const start = path.indexOf(next);
                return [...path.slice(start), next];
            }
            if (state === 0) {
                const cycle = dfs(next);
                if (cycle) {
                    return cycle;
                }
            }
        }
        color.set(current, 2);
        path.pop();
        return null;
    };

    for (const node of nodes) {
        if ((color.get(node.code) ?? 0) === 0) {
            const cycle = dfs(node.code);
            if (cycle) {
                return cycle.map(code => nameByCode.get(code) || String(code));
            }
        }
    }
    return null;
}

export const GRID_START_X = 300;
export const GRID_START_Y = 140;
export const GRID_GAP_X = 450;
export const GRID_GAP_Y = 260;

/** 按依赖关系分层布局（就地修改 nodes 的 x / y）；有环时调用方应先拦住提交 */
export function layoutByDependency(nodes: DSWorkflowTaskNode[], edges: DSWorkflowEdge[]): void {
    if (nodes.length === 0) {
        return;
    }
    const predecessors = new Map<number, number[]>();
    for (const node of nodes) {
        predecessors.set(node.code, []);
    }
    for (const edge of edges) {
        if (predecessors.has(edge.sourceCode) && predecessors.has(edge.targetCode)) {
            predecessors.get(edge.targetCode)!.push(edge.sourceCode);
        }
    }
    const layerMemo = new Map<number, number>();
    const inProgress = new Set<number>();
    const layerOf = (code: number): number => {
        const cached = layerMemo.get(code);
        if (cached !== undefined) {
            return cached;
        }
        if (inProgress.has(code)) {
            return 0;
        }
        inProgress.add(code);
        let layer = 0;
        for (const predecessor of predecessors.get(code) || []) {
            layer = Math.max(layer, layerOf(predecessor) + 1);
        }
        inProgress.delete(code);
        layerMemo.set(code, layer);
        return layer;
    };

    const byLayer = new Map<number, DSWorkflowTaskNode[]>();
    for (const node of nodes) {
        const layer = layerOf(node.code);
        if (!byLayer.has(layer)) {
            byLayer.set(layer, []);
        }
        byLayer.get(layer)!.push(node);
    }
    for (const [layer, group] of [...byLayer.entries()].sort((a, b) => a[0] - b[0])) {
        const sorted = group.slice().sort((a, b) => a.y - b.y || a.x - b.x || a.code - b.code);
        const x = GRID_START_X + layer * GRID_GAP_X;
        sorted.forEach((node, index) => {
            node.x = x;
            node.y = GRID_START_Y + index * GRID_GAP_Y;
        });
    }
}

/** 任务名（净化后）→ 源文件路径：用于提交前按节点名反查代码文件 */
export function buildTaskNameToFilePathMap(filePaths: string[], sanitize: (name: string) => string): Map<string, string> {
    const map = new Map<string, string>();
    for (const filePath of filePaths) {
        const fileName = filePath.split(/[/\\]/).pop() || filePath;
        const taskName = sanitize(fileName.replace(/\.[^.]+$/, ''));
        if (taskName && !map.has(taskName)) {
            map.set(taskName, filePath);
        }
    }
    return map;
}
