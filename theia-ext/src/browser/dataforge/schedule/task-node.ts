import { DSDataSource, DSTaskType, DSWorkflowEdge, DSWorkflowTaskNode, Priority, getDefaultTaskParams } from '../types/dolphinscheduler';
import { leafNameOf } from './name-rules';
import { parseFileHeader } from '../utils/fileHeader';
import { programArgsToLocalParams, programArgsToMainArgs } from '../utils/programArgs';

/** 一个可提交的代码文件（服务端扫描结果） */
export interface ScheduleFile {
  /** 绝对路径 */
  path: string;
  /** 相对项目根的路径 */
  relativePath: string;
  name: string;
  ext: string;
  size: number;
  /** 可提交的调度任务类型；undefined 表示不可提交（reason 说明原因） */
  taskType?: 'SQL' | 'PYTHON' | 'SHELL' | 'SPARK' | 'FLINK';
  reason?: string;
}

/** 与 DolphinScheduler 名称规范对齐：只保留字母数字中文下划线横线 */
export const sanitizeDsName = (name: string): string => {
  const cleaned = name
    .replace(/\.[^.]+$/, '')
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || 'task').slice(0, 200);
};

/**
 * 去掉代码文件头部的 @xxx: 元数据注释，只保留脚本正文。
 *
 * v2 代码头是块注释（`/* ... *\/`），旧文件可能是行注释（`--` / `//` / `#`）。
 * 只剥离「确实含 @字段:」的块注释，避免误删脚本自身的普通块注释。
 */
export const stripFileHeader = (content: string): string => {
  let body = content.replace(/^\uFEFF/, '');
  const leading = body.trimStart();
  if (leading.startsWith('/*')) {
    const close = leading.indexOf('*/');
    if (close !== -1) {
      const block = leading.slice(0, close + 2);
      if (/@\S+:/.test(block)) {
        body = leading.slice(close + 2).replace(/^\r?\n/, '');
      }
    }
  }
  const lines = body.split('\n');
  let headerEnded = false;
  const code: string[] = [];
  for (const line of lines) {
    if (!headerEnded) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const isComment = trimmed.startsWith('--') || trimmed.startsWith('//') || trimmed.startsWith('#');
      // 剥离 v2/旧代码头字段行与 VDS 锚点/参数区注释，避免进入提交正文影响 sqlType 判定
      const isHeaderMeta = isComment && (
        /@\S+:/.test(trimmed) ||
        /^(?:--|\/\/|#)\s*@(?:segment|publish|entity|note)\b/.test(trimmed) ||
        /^(?:--|\/\/|#)\s*参数区[：:]/.test(trimmed)
      );
      if (isHeaderMeta) {
        continue;
      }
      headerEnded = true;
    }
    code.push(line);
  }
  return code.join('\n').trim();
};

/** SQL 是否为查询语句（决定 DS 的 sqlType） */
export const detectSqlType = (sql: string): '0' | '1' => {
  const upper = sql.trim().toUpperCase();
  if (['SELECT', 'WITH', 'SHOW', 'DESC', 'EXPLAIN'].some(prefix => upper.startsWith(prefix))) {
    return '0';
  }
  return '1';
};

export const formatSize = (size: number): string => (size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`);

const baseNameOf = (name: string): string => name.replace(/\.[^.]+$/, '');

/**
 * 任务名的末段（类名 / sql 文件名，去扩展名）。
 *
 * 完整的调度任务名由 `name-rules.composeTaskName` 拼出（项目编码_中段_环境_本段），
 * 这里只负责末段，供 `buildTaskNode` 在没有显式名字时兜底。
 */
export function deriveSingleTaskName(file: ScheduleFile): string {
  return leafNameOf(baseNameOf(file.name));
}

export interface TaskNodeOptions {
  /** DS 数据源（SQL 必填） */
  datasource?: DSDataSource;
  workerGroup: string;
  environmentCode: number;
  description: string;
  /** 覆盖节点名（批量时用于同名文件去重） */
  name?: string;
  /** 节点 code 基数，默认 Date.now()；批量生成时统一传入避免重复 */
  codeBase?: number;
}

/** 生成一个调度任务节点（SQL / PYTHON / SHELL / SPARK），两个弹窗共用 */
export function buildTaskNode(file: ScheduleFile, content: string, index: number, options: TaskNodeOptions): DSWorkflowTaskNode {
  const taskType = file.taskType as DSTaskType;
  const params = getDefaultTaskParams(taskType);
  const header = parseFileHeader(content);
  const body = stripFileHeader(content) || content;
  if (taskType === 'SQL') {
    if (!options.datasource) {
      throw new Error(`SQL 文件 ${file.relativePath} 需要选择 DolphinScheduler 数据源`);
    }
    params.sql = body;
    params.sqlType = detectSqlType(body);
    params.type = options.datasource.type || 'MYSQL';
    params.datasource = options.datasource.id;
  } else if (taskType === 'SPARK') {
    // mainJar/mainClass/appName 在提交前由「编译 → 上传 → 回填」流水线补齐
    params.rawScript = body;
    params.programType = file.ext === 'java' ? 'JAVA' : 'SCALA';
    params.deployMode = 'client';
  } else if (taskType === 'FLINK') {
    // flink-app 独立工程；mainJar/mainClass/appName 同样由编译上传流水线补齐
    params.rawScript = body;
    params.programType = file.ext === 'java' ? 'JAVA' : 'SCALA';
  } else {
    params.rawScript = body;
  }
  // 代码头 @程序参数 → 调度任务参数（时间类变量映射到 DS 内置时间变量）
  const localParams = programArgsToLocalParams(header?.programArgs);
  if (localParams.length > 0 && Array.isArray((params as { localParams?: unknown }).localParams)) {
    (params as { localParams: typeof localParams }).localParams = localParams;
  }
  if ((taskType === 'SPARK' || taskType === 'FLINK') && header?.programArgs?.trim()) {
    const mainArgs = programArgsToMainArgs(header.programArgs);
    if (mainArgs) (params as { mainArgs?: string }).mainArgs = mainArgs;
  }
  return {
    code: (options.codeBase ?? Date.now()) + index,
    name: options.name ?? deriveSingleTaskName(file),
    taskType,
    description: options.description || '',
    taskParams: JSON.stringify(params),
    flag: 'YES',
    taskPriority: Priority.MEDIUM,
    workerGroup: options.workerGroup || 'default',
    environmentCode: options.environmentCode,
    failRetryTimes: 0,
    failRetryInterval: 1,
    timeoutFlag: 'CLOSE',
    timeout: 0,
    delayTime: 0,
    x: 300 + (index % 3) * 450,
    y: 140 + Math.floor(index / 3) * 260
  };
}

/** 串行连接节点与清单顺序一致（批量草稿） */
export function chainEdges(nodes: DSWorkflowTaskNode[]): DSWorkflowEdge[] {
  const edges: DSWorkflowEdge[] = [];
  for (let i = 1; i < nodes.length; i++) {
    edges.push({
      id: `e_${nodes[i - 1].code}_${nodes[i].code}`,
      sourceCode: nodes[i - 1].code,
      targetCode: nodes[i].code
    });
  }
  return edges;
}
