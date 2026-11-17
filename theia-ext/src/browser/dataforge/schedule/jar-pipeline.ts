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
  needsCompiledJar
} from './jar-resource';
import { dirNameOf, scheduleScopeOf } from './name-rules';
import type { DeployEnv } from '../utils/deployEnv';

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
  input: { projectCode?: string; scope: string; env: DeployEnv; jarPath: string; uploadFileName: string }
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

  // 目录按层级逐个创建（项目编码 → 中段 → 环境）：DS 的 /resources/directory 只保证
  // 在已存在的父目录下建一级，逐级创建可避免父目录缺失时整条路径建不出来。
  const resourceDir = buildResourceDir(input.projectCode, input.scope, input.env);
  const segments = resourceDir.split('/').filter(Boolean);
  let parentDir = baseDir.replace(/\/+$/, '');
  for (const segment of segments) {
    try {
      await api.resource.createDir({
        type: 'FILE',
        name: segment,
        currentDir: parentDir || '/',
        description: `Auto-created for project ${input.projectCode || ''}`
      });
    } catch {
      // 目录已存在时 DS 会报错，忽略后继续下一级/上传
    }
    parentDir = `${parentDir}/${segment}`;
  }

  const bytes = await readJarBytes(input.jarPath);
  const blob = new Blob([new Uint8Array(bytes)], { type: 'application/java-archive' });
  const file = new File([blob], input.uploadFileName, { type: 'application/java-archive' });
  try {
    const res = await api.resource.upload({
      type: 'FILE',
      name: input.uploadFileName,
      file,
      currentDir: parentDir || '/'
    });
    if (res.code !== 0) {
      return { error: `资源上传失败：code=${res.code}，msg=${res.msg || '(空)'}` };
    }
    return { path: buildResourceFullName(baseDir, input.projectCode, input.scope, input.env, input.uploadFileName) };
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
  /** 部署环境：参与资源中心目录（/项目编码/中段/环境） */
  deployEnv: DeployEnv;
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
  // 资源目录与工作流/任务名同口径：{项目编码}/{包名去 groupId | sql 目录 | python 包}/{环境}
  const scope = scheduleScopeOf({
    dirPath: dirNameOf(file.relativePath),
    packageName: plan.packageName || undefined
  });
  const uploaded = await uploadJar(api, readJarBytes, {
    projectCode: options.projectCode,
    scope,
    env: options.deployEnv,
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
  // YARN 应用名 = 调度任务名（任务名已含 项目编码_中段_环境_类名）
  params = applyAppName(params, node.name);
  return { node: { ...node, taskParams: params }, errors: [], logs };
}
