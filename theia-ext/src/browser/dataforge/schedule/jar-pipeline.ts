/**
 * 浏览器侧「编译 → 上传 JAR → 回填任务参数」流水线（SPARK / FLINK 共用）。
 *
 * 单文件与文件夹两个提交入口共用。SPARK / FLINK 的 Java/Scala 源码编译成薄 jar、
 * 上传到 DS 资源中心并回填 mainJar/mainClass/programType/appName；
 * SQL、SHELL、PYTHON 等任务由 needsCompiledJar 判为不需要 jar，原样返回。
 *
 * 真实失败（编译错误 / 上传失败）逐条返回，不吞异常，也不在没有 jar 的情况下继续提交。
 */
import { DolphinSchedulerApi, DSWorkflowTaskNode } from '../types/dolphinscheduler';
import { ScheduleFile } from './task-node';
import { compileJavaScala, extractSourcePackage } from './compile-client';
import { buildFrameworkOf } from '../services/projectLayout';
import {
  applyAppName,
  applyJarParams,
  buildResourceDir,
  buildResourceFullName,
  buildUploadFileName,
  dirPathOf,
  needsCompiledJar
} from './jar-resource';

export interface PreparedNode {
  node: DSWorkflowTaskNode;
  errors: string[];
  logs: string[];
}

/** 读取编译产物 jar 的字节（由调用方用 FileService 实现，避免把 Theia DI 带进纯流程） */
export type JarReader = (jarPath: string) => Promise<Uint8Array>;

export interface JarCompilePlan {
  codeType: 'java' | 'scala';
  packageName: string;
  /** spark-app / flink-app 各自独立 Maven 工程，框架依赖随之切换（均 provided） */
  framework?: 'spark' | 'flink';
}

/** 编译参数：语言由扩展名决定，框架由所在 app 目录决定 */
export function jarCompilePlan(file: ScheduleFile, content: string): JarCompilePlan {
  return {
    codeType: file.ext === 'scala' ? 'scala' : 'java',
    packageName: extractSourcePackage(content),
    framework: buildFrameworkOf(file.relativePath)
  };
}

async function uploadJar(
  api: DolphinSchedulerApi,
  readJarBytes: JarReader,
  input: { projectCode?: string; dirPath: string; jarPath: string; uploadFileName: string }
): Promise<{ path?: string; error?: string }> {
  let baseDir = '/';
  try {
    const baseDirRes = await api.resource.queryBaseDir('FILE');
    if (baseDirRes.code === 0 && baseDirRes.data) {
      baseDir = baseDirRes.data;
    }
  } catch {
    // 保持默认根目录；真正上传失败会在下面返回
  }

  const resourceDir = buildResourceDir(input.projectCode, input.dirPath);
  try {
    await api.resource.createDir({
      type: 'FILE',
      name: resourceDir,
      currentDir: baseDir,
      description: `Auto-created for project ${input.projectCode || ''}`
    });
  } catch {
    // 目录已存在时 DS 会报错，忽略后继续上传
  }

  const bytes = await readJarBytes(input.jarPath);
  const blob = new Blob([new Uint8Array(bytes)], { type: 'application/java-archive' });
  const file = new File([blob], input.uploadFileName, { type: 'application/java-archive' });
  try {
    const res = await api.resource.upload({
      type: 'FILE',
      name: input.uploadFileName,
      file,
      currentDir: `${baseDir.replace(/\/+$/, '')}${resourceDir}`
    });
    if (res.code !== 0) {
      return { error: `资源上传失败：code=${res.code}，msg=${res.msg || '(空)'}` };
    }
    return { path: buildResourceFullName(baseDir, input.projectCode, input.dirPath, input.uploadFileName) };
  } catch (err) {
    return { error: `资源上传异常：${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * 对单个需要 jar 的节点（SPARK / FLINK 的 Java/Scala）：读源码 → 编译 → 上传 → 回填参数。
 * 其余任务类型与不需要编译的文件原样返回。
 */
export async function prepareJarNode(options: {
  api: DolphinSchedulerApi;
  readJarBytes: JarReader;
  node: DSWorkflowTaskNode;
  file: ScheduleFile;
  content: string;
  projectCode?: string;
  projectRoot: string;
  workflowName: string;
}): Promise<PreparedNode> {
  const { api, readJarBytes, node, file, content } = options;
  if (!needsCompiledJar(node.taskType, file.name)) {
    return { node, errors: [], logs: [] };
  }

  const plan = jarCompilePlan(file, content);
  const compile = await compileJavaScala({
    codeContent: content,
    codeType: plan.codeType,
    packageName: plan.packageName,
    fileName: file.name,
    projectCode: options.projectCode,
    entryPath: file.path,
    projectRoot: options.projectRoot,
    framework: plan.framework
  });
  const logs = [compile.command, compile.output].filter(Boolean);
  if (!compile.success) {
    return { node, errors: [`「${file.relativePath}」编译失败：${compile.error || '未知错误'}`], logs };
  }

  const uploadName = buildUploadFileName(file.name, new Date());
  const uploaded = await uploadJar(api, readJarBytes, {
    projectCode: options.projectCode,
    dirPath: dirPathOf(file.path, options.projectRoot),
    jarPath: compile.jarPath,
    uploadFileName: uploadName
  });
  if (!uploaded.path) {
    return { node, errors: [`「${file.relativePath}」${uploaded.error ?? 'JAR 上传失败'}`], logs };
  }
  logs.push(`JAR 已上传：${uploaded.path}`);

  let params = applyJarParams(node.taskParams, {
    resourcePath: uploaded.path,
    ext: file.ext,
    mainClass: compile.mainClass
  });
  params = applyAppName(params, {
    projectCode: options.projectCode,
    workflowName: options.workflowName,
    taskName: node.name
  });
  return { node: { ...node, taskParams: params }, errors: [], logs };
}
