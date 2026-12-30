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

/** 非查询语句（写操作 / DDL）顶层关键字 */
const SQL_WRITE_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'REPLACE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'LOAD',
  'SET',
  'USE',
  'GRANT',
  'REVOKE'
]);
/** CTE 主语句只可能是查询或 DML：WITH 之后出现这些顶层关键字即非查询 */
const CTE_DML_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE']);
const QUERY_LEAD_KEYWORDS = new Set(['SELECT', 'WITH', 'SHOW', 'DESC', 'DESCRIBE', 'EXPLAIN', 'VALUES']);

/** 去掉注释与字符串字面量，避免其中的关键字干扰语句类型判定 */
function stripSqlCommentsAndLiterals(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '\\' && quote !== '`') {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 括号外（depth=0）的单词序列：忽略 CTE 定义体、子查询与函数参数括号内的内容 */
function topLevelSqlWords(statement: string): string[] {
  const words: string[] = [];
  let depth = 0;
  let word = '';
  let wordDepth = 0;
  const flush = (): void => {
    if (word && wordDepth === 0) words.push(word.toUpperCase());
    word = '';
  };
  for (const ch of statement) {
    if (ch === '(') {
      flush();
      depth += 1;
      continue;
    }
    if (ch === ')') {
      flush();
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (!word) wordDepth = depth;
      word += ch;
      continue;
    }
    flush();
  }
  flush();
  return words;
}

/** 单条语句是否为查询：CTE（WITH ...）以顶层主语句关键字判定，不能只看开头关键字 */
function isQueryStatement(statement: string): boolean {
  const words = topLevelSqlWords(statement);
  if (words.length === 0) return true;
  const lead = words[0]!;
  if (SQL_WRITE_KEYWORDS.has(lead)) return false;
  if (lead === 'WITH') {
    return !words.slice(1).find(word => CTE_DML_KEYWORDS.has(word));
  }
  return QUERY_LEAD_KEYWORDS.has(lead);
}

/** SQL 是否为查询语句（决定 DS 的 sqlType：'0' 查询 / '1' 非查询） */
export const detectSqlType = (sql: string): '0' | '1' => {
  const cleaned = stripSqlCommentsAndLiterals(sql);
  const statements: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of cleaned) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ';' && depth === 0) {
      statements.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  statements.push(current);
  const meaningful = statements.filter(statement => topLevelSqlWords(statement).length > 0);
  if (meaningful.length === 0) return '1';
  return meaningful.every(isQueryStatement) ? '0' : '1';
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
