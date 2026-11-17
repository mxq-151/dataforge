/**
 * 单任务提交调度的「任务参数」表单配置 —— 移植自原项目
 * `views/dev-assistant/SubmitToSchedulerModal.tsx` 的 `TASK_TYPE_PARAMS_CONFIG`。
 *
 * 与原项目保持一致：
 * - 每种任务类型固定一组字段（顺序、文案、默认值同原项目）；
 * - `appName` 由提交入口以「任务名」只读回填（YARN 应用名 = 调度任务名），不让手改；
 * - `mainJar` 是编译上传后回填的派生值，表单里只展示、不校验；
 * - 未配置的类型不渲染参数区（只提交任务正文）。
 */
import type { DSTaskType } from '../types/dolphinscheduler';

export interface TaskTypeParamOption {
  value: string;
  label: string;
}

export interface TaskTypeParamField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select' | 'textarea' | 'checkbox';
  default?: string | number | boolean;
  options?: TaskTypeParamOption[];
  placeholder?: string;
  /** 单位/说明（显示在标签后） */
  unit?: string;
}

export interface TaskTypeParamsConfig {
  label: string;
  params: TaskTypeParamField[];
}

export const TASK_TYPE_PARAMS_CONFIG: Partial<Record<DSTaskType, TaskTypeParamsConfig>> = {
  SQL: {
    label: 'SQL 配置',
    params: [
      {
        key: 'type',
        label: '数据源类型',
        type: 'select',
        default: 'MYSQL',
        options: [
          { value: 'MYSQL', label: 'MYSQL' },
          { value: 'POSTGRESQL', label: 'POSTGRESQL' },
          { value: 'HIVE', label: 'HIVE' },
          { value: 'SPARK', label: 'SPARK' },
          { value: 'CLICKHOUSE', label: 'CLICKHOUSE' },
          { value: 'ORACLE', label: 'ORACLE' },
          { value: 'SQLSERVER', label: 'SQLSERVER' },
          { value: 'DB2', label: 'DB2' },
          { value: 'PRESTO', label: 'PRESTO' }
        ]
      },
      {
        key: 'sqlType',
        label: 'SQL类型',
        type: 'select',
        default: '0',
        options: [
          { value: '0', label: '查询' },
          { value: '1', label: '非查询' }
        ]
      },
      { key: 'displayRows', label: '显示行数', type: 'number', default: 10 },
      { key: 'connParams', label: '连接参数', type: 'text', placeholder: 'Hive连接参数' }
    ]
  },
  SPARK: {
    label: 'Spark 配置',
    params: [
      {
        key: 'programType',
        label: '程序类型',
        type: 'select',
        default: 'SCALA',
        options: [
          { value: 'JAVA', label: 'JAVA' },
          { value: 'SCALA', label: 'SCALA' },
          { value: 'PYTHON', label: 'PYTHON' },
          { value: 'SQL', label: 'SQL' }
        ]
      },
      { key: 'mainClass', label: '主Class', type: 'text', placeholder: 'com.example.MainClass' },
      { key: 'mainJar', label: '主Jar包', type: 'text', placeholder: '编译后自动填入' },
      {
        key: 'deployMode',
        label: '部署模式',
        type: 'select',
        default: 'cluster',
        options: [
          { value: 'cluster', label: 'cluster' },
          { value: 'client', label: 'client' },
          { value: 'local', label: 'local' }
        ]
      },
      { key: 'driverCores', label: 'Driver核心数', type: 'number', default: 1 },
      { key: 'driverMemory', label: 'Driver内存', type: 'text', default: '1G', unit: '如: 512M, 1G, 2G' },
      { key: 'numExecutors', label: 'Executor数量', type: 'number', default: 2 },
      { key: 'executorMemory', label: 'Executor内存', type: 'text', default: '2G', unit: '如: 1G, 2G, 4G' },
      { key: 'executorCores', label: 'Executor核心数', type: 'number', default: 2 },
      { key: 'appName', label: '应用名称', type: 'text', placeholder: 'Spark Application' },
      { key: 'mainArgs', label: '主参数', type: 'textarea', placeholder: '程序运行参数' },
      { key: 'yarnQueue', label: 'YARN队列', type: 'text', default: 'default' },
      { key: 'others', label: '其他参数', type: 'textarea', placeholder: '--conf spark.xxx=yyy' }
    ]
  },
  FLINK: {
    label: 'Flink 配置',
    params: [
      {
        key: 'programType',
        label: '程序类型',
        type: 'select',
        default: 'SCALA',
        options: [
          { value: 'JAVA', label: 'JAVA' },
          { value: 'SCALA', label: 'SCALA' },
          { value: 'PYTHON', label: 'PYTHON' },
          { value: 'SQL', label: 'SQL' }
        ]
      },
      { key: 'mainClass', label: '主Class', type: 'text', placeholder: 'com.example.MainClass' },
      { key: 'mainJar', label: '主Jar包', type: 'text', placeholder: '编译后自动填入' },
      {
        key: 'flinkVersion',
        label: 'Flink版本',
        type: 'select',
        default: '<1.10',
        options: [
          { value: '<1.10', label: '<1.10' },
          { value: '1.10-1.12', label: '1.10-1.12' },
          { value: '>=1.12', label: '>=1.12' }
        ]
      },
      {
        key: 'deployMode',
        label: '部署模式',
        type: 'select',
        default: 'cluster',
        options: [
          { value: 'cluster', label: 'cluster' },
          { value: 'application', label: 'application' },
          { value: 'local', label: 'local' }
        ]
      },
      { key: 'jobManagerMemory', label: 'JobManager内存', type: 'text', default: '1G' },
      { key: 'taskManagerMemory', label: 'TaskManager内存', type: 'text', default: '2G' },
      { key: 'slot', label: 'Slot数', type: 'number', default: 1 },
      { key: 'taskManager', label: 'TaskManager数', type: 'number', default: 2 },
      { key: 'parallelism', label: '并行度', type: 'number', default: 1 },
      { key: 'appName', label: '应用名称', type: 'text', placeholder: 'Flink Application' },
      { key: 'mainArgs', label: '主参数', type: 'textarea', placeholder: '程序运行参数' },
      { key: 'yarnQueue', label: 'YARN队列', type: 'text', default: 'default' },
      { key: 'others', label: '其他参数', type: 'textarea', placeholder: '-Dkey=value' }
    ]
  },
  FLINK_STREAM: {
    label: 'Flink Stream 配置',
    params: [
      {
        key: 'programType',
        label: '程序类型',
        type: 'select',
        default: 'SCALA',
        options: [
          { value: 'JAVA', label: 'JAVA' },
          { value: 'SCALA', label: 'SCALA' },
          { value: 'PYTHON', label: 'PYTHON' }
        ]
      },
      {
        key: 'flinkVersion',
        label: 'Flink版本',
        type: 'select',
        default: '<1.10',
        options: [
          { value: '<1.10', label: '<1.10' },
          { value: '1.10-1.12', label: '1.10-1.12' },
          { value: '>=1.12', label: '>=1.12' }
        ]
      },
      {
        key: 'deployMode',
        label: '部署模式',
        type: 'select',
        default: 'cluster',
        options: [
          { value: 'cluster', label: 'cluster' },
          { value: 'local', label: 'local' },
          { value: 'standalone', label: 'standalone' }
        ]
      },
      { key: 'jobManagerMemory', label: 'JobManager内存', type: 'text', default: '1G' },
      { key: 'taskManagerMemory', label: 'TaskManager内存', type: 'text', default: '2G' },
      { key: 'slot', label: 'Slot数', type: 'number', default: 1 },
      { key: 'taskManager', label: 'TaskManager数', type: 'number', default: 2 },
      { key: 'parallelism', label: '并行度', type: 'number', default: 1 },
      { key: 'yarnQueue', label: 'YARN队列', type: 'text', default: 'default' }
    ]
  },
  MR: {
    label: 'MapReduce 配置',
    params: [
      {
        key: 'programType',
        label: '程序类型',
        type: 'select',
        default: 'JAVA',
        options: [
          { value: 'JAVA', label: 'JAVA' },
          { value: 'SCALA', label: 'SCALA' },
          { value: 'PYTHON', label: 'PYTHON' }
        ]
      },
      { key: 'mainClass', label: '主Class', type: 'text', placeholder: 'com.example.MainClass' },
      { key: 'mainJar', label: '主Jar包', type: 'text', placeholder: '编译后自动填入' },
      { key: 'appName', label: '应用名称', type: 'text', placeholder: 'MapReduce Application' },
      { key: 'mainArgs', label: '主参数', type: 'textarea', placeholder: '程序运行参数' },
      { key: 'yarnQueue', label: 'YARN队列', type: 'text', default: 'default' },
      { key: 'others', label: '其他参数', type: 'textarea', placeholder: '-Dmapred.xxx=yyy' }
    ]
  },
  PYTHON: {
    label: 'Python 运行时参数',
    params: [
      { key: 'cpuQuota', label: 'CPU配额', type: 'number', default: -1, unit: '-1表示不限制' },
      { key: 'memoryMax', label: '最大内存(MB)', type: 'number', default: -1, unit: '-1表示不限制' }
    ]
  },
  SHELL: {
    label: 'Shell 运行时参数',
    params: [
      { key: 'cpuQuota', label: 'CPU配额', type: 'number', default: -1, unit: '-1表示不限制' },
      { key: 'memoryMax', label: '最大内存(MB)', type: 'number', default: -1, unit: '-1表示不限制' }
    ]
  },
  JAVA: {
    label: 'Java 配置',
    params: [
      {
        key: 'runType',
        label: '运行类型',
        type: 'select',
        default: 'FAT_JAR',
        options: [
          { value: 'FAT_JAR', label: 'FAT_JAR' },
          { value: 'NORMAL_JAR', label: 'NORMAL_JAR' }
        ]
      },
      { key: 'mainClass', label: '主Class', type: 'text', placeholder: 'com.example.MainClass' },
      { key: 'mainJar', label: '主Jar包', type: 'text', placeholder: '编译后自动填入' },
      { key: 'mainArgs', label: '主参数', type: 'textarea', placeholder: '程序运行参数' },
      { key: 'jvmArgs', label: 'JVM参数', type: 'textarea', placeholder: '-Xmx4g -Xms1g' }
    ]
  }
};

/** 某任务类型的参数区配置（未定义时返回 undefined，界面不渲染参数区） */
export function taskTypeParamsConfigOf(taskType: DSTaskType): TaskTypeParamsConfig | undefined {
  return TASK_TYPE_PARAMS_CONFIG[taskType];
}

/**
 * 把「校验」阶段编译上传后的派生参数（mainClass / mainJar / appName）合并回表单值。
 *
 * 只在任务参数是合法 JSON 且字段有值时覆盖，解析失败原样返回 —— 表单回填失败
 * 不能影响校验结论，提交仍然使用 preparedNode。
 */
export function mergeCompiledJarParams(
  values: Record<string, string | number | boolean>,
  taskParams: unknown
): Record<string, string | number | boolean> {
  let parsed: Record<string, unknown>;
  if (typeof taskParams === 'string') {
    try {
      const json = JSON.parse(taskParams);
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        return values;
      }
      parsed = json as Record<string, unknown>;
    } catch {
      return values;
    }
  } else if (taskParams && typeof taskParams === 'object' && !Array.isArray(taskParams)) {
    parsed = taskParams as Record<string, unknown>;
  } else {
    return values;
  }

  const next = { ...values };
  (['mainClass', 'mainJar'] as const).forEach(key => {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim()) {
      next[key] = value;
    }
  });
  return next;
}

/** 该类型参数区的初始值：按配置里的 default 生成 */
export function defaultTaskTypeParams(taskType: DSTaskType): Record<string, string | number | boolean> {
  const config = taskTypeParamsConfigOf(taskType);
  const values: Record<string, string | number | boolean> = {};
  (config?.params ?? []).forEach(param => {
    if (param.default !== undefined) {
      values[param.key] = param.default;
    }
  });
  return values;
}
