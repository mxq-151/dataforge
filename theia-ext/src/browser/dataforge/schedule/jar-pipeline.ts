/**
 * 浏览器侧「编译 → 上传 JAR → 回填任务参数」流水线（SPARK / FLINK 共用）。
 *
 * 单文件与文件夹两个提交入口共用。SPARK / FLINK 的 Java/Scala 源码编译成 jar、
 * 上传到 DS 资源中心并回填 mainJar/mainClass/programType/appName；
 * SQL、SHELL、PYTHON 等任务由 needsCompiledJar 判为不需要 jar，原样返回。
 *
 * 批量提交（prepareJarNodes）：
 * - 同一框架（spark-app / flink-app）的多个程序**铺进同一个 Maven 工程，只编译一次**，
 *   产物是一个 jar；因此一批任务只**上传一次**，各节点共用同一个 mainJar，只回填各自的 mainClass；
 * - 只有跨框架（spark-app + flink-app）时才分成两个工程，文件名用框架段区分避免互相覆盖；
 * - 文件名统一为 `{项目编码}_{中段}_{环境}_{时间}.jar`（见 jar-resource.buildUploadFileName）。
 *
 * 真实失败（编译错误 / 上传失败）逐条返回，不吞异常，也不在没有 jar 的情况下继续提交。
 */
import { DolphinSchedulerApi, DSWorkflowTaskNode } from '../types/dolphinscheduler';
import { ScheduleFile } from './task-node';
import { compileJavaScala, extractSourcePackage } from './compile-client';
import { firstPackageOf } from '../../../common/package-name';
import type { CompileEntryResult } from './compile-client';
import { buildFrameworkOf } from '../services/projectLayout';
import {
  applyAppName,
  applyJarParams,
  buildResourceDir,
  buildResourceFullName,
  buildUploadFileName,
  needsCompiledJar
} from './jar-resource';
import { dirNameOf, sanitizeNameSegment, scheduleScopeOf } from './name-rules';
import type { DeployEnv } from '../utils/deployEnv';

export interface PreparedNode {
  node: DSWorkflowTaskNode;
  errors: string[];
  logs: string[];
}

/** 一批节点（或单个节点）的编译上传结果，nodes 与入参同序 */
export interface PreparedNodes {
  nodes: DSWorkflowTaskNode[];
  errors: string[];
  logs: string[];
}

/** 读取编译产物 jar 的字节（由调用方用 FileService 实现，避免把 Theia DI 带进纯流程） */
export type JarReader = (jarPath: string) => Promise<Uint8Array>;

export interface JarCompilePlan {
  /** 语言：扩展名决定 */
  codeType: 'java' | 'scala';
  /** 完整包名（连续 package 子句按嵌套拼接）：编译兜底推 mainClass 用 */
  packageName: string;
  /** 第一条 package 子句：命名中段用（不能被误留的后续 package 撑爆） */
  firstPackageName: string;
  /** 入口所在的 app 目录（spark-app / flink-app）：批量分组用——每个模块单独编译成一个 jar */
  framework?: 'spark' | 'flink';
}

/** 打包方式：默认薄 jar；fat 会把模块 pom.xml 里 compile/runtime 依赖一起打进 jar（版本取自模块 pom） */
export type JarPackageType = 'thin' | 'fat';

/** 编译参数：语言由扩展名决定，框架由所在 app 目录决定 */
export function jarCompilePlan(file: ScheduleFile, content: string): JarCompilePlan {
  return {
    codeType: file.ext === 'scala' ? 'scala' : 'java',
    packageName: extractSourcePackage(content),
    firstPackageName: firstPackageOf(content),
    framework: buildFrameworkOf(file.relativePath)
  };
}

/** 一个参与编译的节点 */
export interface JarNodeInput {
  node: DSWorkflowTaskNode;
  file: ScheduleFile;
  content: string;
}

interface CompilableNode extends JarNodeInput {
  plan: JarCompilePlan;
  /** 在入参 nodes 里的下标，回填结果时保持同序 */
  index: number;
}

export interface JarNodesOptions {
  api: DolphinSchedulerApi;
  readJarBytes: JarReader;
  nodes: JarNodeInput[];
  projectCode?: string;
  projectRoot: string;
  /** 部署环境：参与资源中心目录（/项目编码/中段/环境）与上传文件名 */
  deployEnv: DeployEnv;
  /** 打包方式，默认 fat（与 app 目录 pom.xml 里的 shade 打包保持一致） */
  packageType?: JarPackageType;
  /** 中段兜底：批量里多个包混编、又没有公共前缀时，用目录口径（如文件夹相对路径） */
  scopeHint?: string;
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

/** 多个程序混编时取公共前缀（`ods_daily` / `ods_hourly` → `ods`），没有公共前缀则用调用方给的口径 */
function commonScopeOf(items: CompilableNode[], hint?: string): string {
  const scopes = [
    ...new Set(
      items
        .map(item =>
          scheduleScopeOf({
            dirPath: dirNameOf(item.file.relativePath),
            // 命名中段用第一条 package（历史口径）；拼接后的完整包名只用于运行主类
            packageName: item.plan.firstPackageName || undefined
          })
        )
        .filter(Boolean)
    )
  ];
  if (scopes.length === 0) {
    return sanitizeNameSegment(hint) || '';
  }
  if (scopes.length === 1) {
    return scopes[0];
  }
  const parts = scopes.map(scope => scope.split('_'));
  const common: string[] = [];
  for (let index = 0; ; index++) {
    const segment = parts[0][index];
    if (!segment || !parts.every(list => list[index] === segment)) {
      break;
    }
    common.push(segment);
  }
  if (common.length > 0) {
    return common.join('_');
  }
  // 完全没有公共前缀：优先用目录口径（调用方给的中段兜底），否则把各段拼起来
  return sanitizeNameSegment(hint) || sanitizeNameSegment(scopes.join('_'));
}

/** 编译结果里没有该入口时（老版本编译服务）用源码内容兜底 */
function fallbackMainClass(item: CompilableNode): string {
  const pkg = (item.plan.packageName || extractSourcePackage(item.content)).trim();
  const leaf = item.file.name.replace(/\.[^.]+$/, '');
  return pkg ? `${pkg}.${leaf}` : leaf;
}

function mainClassOf(entry: CompileEntryResult | undefined, item: CompilableNode): string {
  return entry?.mainClass || fallbackMainClass(item);
}

/** 错误里列出的程序名（最多 3 个，避免一次性刷屏） */
function filesLabel(items: CompilableNode[]): string {
  const names = items.map(item => item.file.relativePath);
  const shown = names.slice(0, 3).join('、');
  return names.length > 3 ? `${shown} 等 ${names.length} 个` : shown;
}

/**
 * 批量：按框架分组建工程，**每组只编译一次、只上传一次**，再按节点回填。
 * 不需要 jar 的节点原样返回；任一组的编译/上传失败只影响该组的节点。
 */
export async function prepareJarNodes(options: JarNodesOptions): Promise<PreparedNodes> {
  const results = options.nodes.map(input => input.node);
  const errors: string[] = [];
  const logs: string[] = [];

  const compilable: CompilableNode[] = [];
  options.nodes.forEach((input, index) => {
    if (!needsCompiledJar(input.node.taskType, input.file.name)) {
      return;
    }
    compilable.push({ ...input, plan: jarCompilePlan(input.file, input.content), index });
  });
  if (compilable.length === 0) {
    return { nodes: results, errors, logs };
  }

  // 按框架分组：同一 app 下的多个程序合成一次构建；跨框架才拆成多个 jar
  const units = new Map<string, CompilableNode[]>();
  for (const item of compilable) {
    const key = item.plan.framework ?? 'auto';
    const list = units.get(key) ?? [];
    list.push(item);
    units.set(key, list);
  }
  const stamp = new Date();

  for (const [key, items] of units) {
    const framework = key === 'auto' ? undefined : (key as 'spark' | 'flink');
    const entryContents: Record<string, string> = {};
    for (const item of items) {
      entryContents[item.file.path] = item.content;
    }
    const codeType = items.some(item => item.plan.codeType === 'scala') ? 'scala' : 'java';
    if (items.length > 1) {
      logs.push(`[批量] 编译 ${items.length} 个程序（一次构建）：${filesLabel(items)}\n`);
    }

    const compile = await compileJavaScala({
      // 批量走 entryPaths：源码集合与依赖都由后端按 Maven 模块决定，这里不需要正文
      codeContent: '',
      codeType,
      entryPaths: items.map(item => item.file.path),
      entryContents,
      projectCode: options.projectCode,
      projectRoot: options.projectRoot,
      packageType: options.packageType ?? 'fat'
    });
    if (compile.command) {
      logs.push(compile.command);
    }
    if (compile.output) {
      logs.push(compile.output);
    }
    if (!compile.success) {
      errors.push(`「${filesLabel(items)}」编译失败：${compile.error || '未知错误'}`);
      continue;
    }

    const scope = commonScopeOf(items, options.scopeHint);
    // 一批只有一个 jar 时文件名严格是 项目编码_中段_环境_时间；跨框架拆成多个时才加框架段
    const uploadName = buildUploadFileName({
      projectCode: options.projectCode,
      scope,
      env: options.deployEnv,
      date: stamp,
      suffix: units.size > 1 ? framework ?? 'app' : undefined
    });
    const uploaded = await uploadJar(options.api, options.readJarBytes, {
      projectCode: options.projectCode,
      scope,
      env: options.deployEnv,
      jarPath: compile.jarPath,
      uploadFileName: uploadName
    });
    if (!uploaded.path) {
      errors.push(`「${filesLabel(items)}」${uploaded.error ?? 'JAR 上传失败'}`);
      continue;
    }
    logs.push(`JAR 已上传：${uploaded.path}`);

    for (const item of items) {
      // 同一次构建里各入口的主类不同：按 entryPath 精确回填；单入口直接用整体 mainClass，
      // 都没有时按源码（package + 文件名）兜底
      const entryInfo =
        compile.entries?.length === 1
          ? compile.entries[0]
          : compile.entries?.find(info => !!info.entryPath && info.entryPath === item.file.path);
      let params = applyJarParams(item.node.taskParams, {
        resourcePath: uploaded.path,
        ext: item.file.ext,
        mainClass: mainClassOf(entryInfo, item)
      });
      // YARN 应用名 = 调度任务名（任务名已含 项目编码_中段_环境_类名）
      params = applyAppName(params, item.node.name);
      results[item.index] = { ...item.node, taskParams: params };
    }
  }

  return { nodes: results, errors, logs };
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
  /** 打包方式，默认 fat（与 app 目录 pom.xml 里的 shade 打包保持一致） */
  packageType?: JarPackageType;
}): Promise<PreparedNode> {
  const prepared = await prepareJarNodes({
    api: options.api,
    readJarBytes: options.readJarBytes,
    nodes: [{ node: options.node, file: options.file, content: options.content }],
    projectCode: options.projectCode,
    projectRoot: options.projectRoot,
    deployEnv: options.deployEnv,
    packageType: options.packageType
  });
  return { node: prepared.nodes[0], errors: prepared.errors, logs: prepared.logs };
}
