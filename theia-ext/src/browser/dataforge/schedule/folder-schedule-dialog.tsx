import * as React from '@theia/core/shared/react';
import { AlertTriangle, FolderKanban, Info, Loader2, Send, X } from 'lucide-react';
import {
  DolphinSchedulerApi,
  DSAlertGroup,
  DSEnvironment,
  DSTenant,
  DSWorkerGroup,
  DSWorkflowEdge,
  DSWorkflowGlobalParam,
  DSWorkflowTaskNode,
  ExecutionType,
  ReleaseState
} from '../types/dolphinscheduler';
import WorkflowDefinitionEditor from '../views/schedule-management/components/WorkflowDefinitionEditor';
import type { EditorValidateResult } from '../views/schedule-management/components/WorkflowDefinitionEditor';
import {
  DeployEnv,
  DEFAULT_DEPLOY_ENV,
  EnvRadio,
  ScheduleFile,
  sanitizeDsName,
  useDsCatalog,
  withDeployEnvSuffix
} from './schedule-shared';
import { composeWorkflowBaseName, scheduleScopeOf } from './name-rules';
import { ScheduleGraph, UnresolvedDependency, buildScheduleGraph } from './workflow-builder';
import { JarReader, prepareJarNodes } from './jar-pipeline';
import type { JarPackageType } from './jar-pipeline';
import { applyLineageToOthers, buildOpenLineageArgs, shouldInjectLineage } from './lineage';
import { ResolvedDependency, findDependencyCycle, layoutByDependency } from './workflow-dependencies';
import { applyAppNameToNodes } from '../utils/appName';
import { parseFileHeader } from '../utils/fileHeader';
import { updateWorkflowDefinition } from './workflow-update';
import { validateWorkflowNodes } from '../utils/workflowNodeValidation';
import { findNonProdDatabases, prodDatabaseViolationMessage } from '../utils/prodDatabaseGuard';
import { PROD_SCHEDULE_ROLE_DENIED_MESSAGE, SCHEDULE_ROLE_DENIED_MESSAGE } from '../utils/roleAccess';
// 内嵌编辑器复用调度模块的 sm-* 基础样式（保存弹窗 sm-modal 等），不引入会丢样式
import '../views/schedule-management/ScheduleManagementPanel.css';

export interface FolderScheduleDialogProps {
  api: DolphinSchedulerApi | null;
  /** 未配置 API 地址 / Token 时的真实原因 */
  configError?: string;
  folderPath: string;
  projectRoot: string;
  files: ScheduleFile[];
  /** 扫描是否被截断（文件过多） */
  truncated?: boolean;
  projectName?: string;
  projectCode?: string;
  /** 提交调度（灰度/测试）角色准入；不传视为放行 */
  canSubmitSchedule?: boolean;
  /** 生产环境提交调度角色准入；不传视为放行 */
  canSubmitProd?: boolean;
  readFile: (path: string) => Promise<string>;
  /** 读取编译产物 jar（由 FileService 实现） */
  readJarBytes: JarReader;
  /** OpenLineage transport url（生产 SPARK 任务注入用；未配置则只注入 listener 参数） */
  openlineageTransportUrl?: string;
  onLog: (level: 'INFO' | 'WARN' | 'ERROR' | 'OK', text: string) => void;
  /** 提交成功后的回调（记录设计文档/代码 MD5 基线） */
  onSubmitted?: () => void | Promise<void>;
  close: () => void;
}

type Phase = 'loading' | 'ready' | 'error';

/** 「需要主 Jar 包」的任务类型：与 jar-pipeline 的 needsCompiledJar 判定保持一致 */
const COMPILABLE_TASK_TYPES = new Set(['SPARK', 'FLINK', 'FLINK_STREAM', 'MR', 'JAVA']);

/** 与 DS 名称规范一致的依赖匹配键 */
const depKey = (name: string): string => sanitizeDsName(name);

/** 编辑器保存载荷（与 WorkflowDefinitionEditorProps.onSave 对齐） */
interface WorkflowSavePayload {
  name: string;
  description: string;
  executionType: ExecutionType;
  timeout: number;
  globalParams: DSWorkflowGlobalParam[];
  nodes: DSWorkflowTaskNode[];
  edges: DSWorkflowEdge[];
  release: boolean;
}

/**
 * 批量提交调度（文件夹右键）—— 对齐原项目 `views/dev-assistant/FolderSubmitScheduleModal.tsx`。
 *
 * 形态：读取文件夹下代码文件 → 按文件生成任务节点与依赖边（代码头 @依赖，跨文件夹/跨项目
 * 依赖自动解析成「前置依赖」DEPENDENT 节点）→ 交给**调度管理工作流编辑器（DAG 画布）**
 * 让用户在画布上调整 → 画布「校验」编译 Java/Scala、上传 Jar、回填主 Jar 包 →
 * 「保存」创建/更新调度工作流（可选上线）。
 *
 * 与原项目一致的关键点：
 * - 不显示左侧任务类型面板（节点由代码文件生成）；不提供「运行」，只保存；
 * - 保存前必须通过「校验」（编辑器自带闸门）：参数校验 + 编译上传回填；
 * - 生产环境额外闸门：库名必须 _prod 结尾、注入 OpenLineage、角色准入；
 * - 名称口径按平台新规则：工作流 `{项目编码}_{中段}_{环境}`，任务名含环境段（见 name-rules）。
 */
export const FolderScheduleDialog: React.FC<FolderScheduleDialogProps> = ({
  api,
  configError,
  folderPath,
  projectRoot,
  files,
  truncated,
  projectName,
  projectCode,
  canSubmitSchedule = true,
  canSubmitProd = true,
  readFile,
  readJarBytes,
  openlineageTransportUrl,
  onLog,
  onSubmitted,
  close
}) => {
  const catalog = useDsCatalog(api, projectName, projectCode);
  const { projects, matchedProject, datasources, datasourceId, setDatasourceId, loading, loadError } = catalog;

  const [deployEnv, setDeployEnv] = React.useState<DeployEnv>(DEFAULT_DEPLOY_ENV);
  /** 打包方式：默认 fat（与 app 的 pom 一致，把第三方依赖打进 jar）；取消勾选得到薄 jar */
  const [packageType, setPackageType] = React.useState<JarPackageType>('fat');
  const [phase, setPhase] = React.useState<Phase>('loading');
  const [error, setError] = React.useState<string | undefined>(undefined);
  const [graph, setGraph] = React.useState<ScheduleGraph | null>(null);
  const [contents, setContents] = React.useState<Map<string, string>>(new Map());
  const [saving, setSaving] = React.useState(false);
  const [savingLabel, setSavingLabel] = React.useState('正在提交到调度系统…');
  const [workerGroups, setWorkerGroups] = React.useState<DSWorkerGroup[]>([]);
  const [environments, setEnvironments] = React.useState<DSEnvironment[]>([]);
  const [alertGroups, setAlertGroups] = React.useState<DSAlertGroup[]>([]);
  const [tenants, setTenants] = React.useState<DSTenant[]>([]);
  const [workflowDefinitions, setWorkflowDefinitions] = React.useState<{ code: number; name: string }[]>([]);

  const submittable = React.useMemo(() => files.filter(file => !!file.taskType), [files]);
  const blocked = React.useMemo(() => files.filter(file => !file.taskType), [files]);
  const needDatasource = React.useMemo(() => submittable.some(file => file.taskType === 'SQL'), [submittable]);
  const envLocked = !canSubmitProd;
  const projectLabel = (matchedProject?.name || projectName || '').trim();

  /** 文件夹在项目内的相对目录 → 工作流名中段（与单文件同口径：去掉 sqls/、python/ 等代码区根） */
  const folderRelativeDir = React.useMemo(() => {
    const root = projectRoot.replace(/[/\\]+$/, '');
    const target = folderPath.replace(/[/\\]+$/, '');
    if (root && target.startsWith(`${root}/`)) {
      return target.slice(root.length + 1);
    }
    return target.split('/').pop() ?? '';
  }, [folderPath, projectRoot]);
  const baseWorkflowName = React.useMemo(
    () => composeWorkflowBaseName({ projectCode, scope: scheduleScopeOf({ dirPath: folderRelativeDir }) }),
    [projectCode, folderRelativeDir]
  );
  /** 编辑器保存弹窗的默认名 = 基础名 + 环境后缀（与真正提交给 DS 的名称同规范） */
  const workflowName = React.useMemo(() => withDeployEnvSuffix(baseWorkflowName, deployEnv), [baseWorkflowName, deployEnv]);

  /** 编辑器只读上下文：worker 组 / 执行环境 / 告警组 / 租户 / 已有工作流（任一失败都不阻断提交） */
  React.useEffect(() => {
    if (!api || !matchedProject) {
      return;
    }
    let alive = true;
    const projectCodeNumber = matchedProject.code;
    void Promise.allSettled([
      api.workflowDefinition.list(projectCodeNumber, { pageNo: 1, pageSize: 200 }),
      api.workerGroup.list(projectCodeNumber, { pageNo: 1, pageSize: 200 }),
      api.environment.list({ pageNo: 1, pageSize: 200 }),
      api.alertGroup.list({ pageNo: 1, pageSize: 200 }),
      api.tenant.list({ pageNo: 1, pageSize: 200 })
    ]).then(([wfRes, wgRes, envRes, agRes, tenantRes]) => {
      if (!alive) {
        return;
      }
      if (wfRes.status === 'fulfilled' && wfRes.value.code === 0) {
        setWorkflowDefinitions((wfRes.value.data?.totalList ?? []).map(d => ({ code: d.code, name: d.name })));
      }
      if (wgRes.status === 'fulfilled' && wgRes.value.code === 0) {
        setWorkerGroups(wgRes.value.data?.totalList ?? []);
      }
      if (envRes.status === 'fulfilled' && envRes.value.code === 0) {
        setEnvironments(envRes.value.data?.totalList ?? []);
      }
      if (agRes.status === 'fulfilled' && agRes.value.code === 0) {
        setAlertGroups(agRes.value.data?.totalList ?? []);
      }
      if (tenantRes.status === 'fulfilled' && tenantRes.value.code === 0) {
        setTenants(tenantRes.value.data?.totalList ?? []);
      }
    });
    return () => {
      alive = false;
    };
  }, [api, matchedProject]);

  /** 代码头 @数据源 声明的数据源名（第一个 SQL 文件） */
  const declaredDatasourceName = React.useCallback(
    (read: Map<string, string>): string => {
      for (const file of submittable) {
        if (file.taskType !== 'SQL') {
          continue;
        }
        const declared = parseFileHeader(read.get(file.path) ?? '')?.dataSource?.trim();
        if (declared) {
          return declared;
        }
      }
      return '';
    },
    [submittable]
  );

  /** 跨项目/跨文件夹依赖解析：扫描 DS 项目内全部工作流的任务节点建索引 */
  const buildTaskIndex = React.useCallback(
    async (scanProjectCodes: Set<number>): Promise<Map<string, ResolvedDependency>> => {
      const byName = new Map<string, ResolvedDependency>();
      if (!api) {
        return byName;
      }
      for (const scanCode of scanProjectCodes) {
        try {
          const pageSize = 100;
          for (let page = 1; page <= 5; page++) {
            const listRes = await api.workflowDefinition.list(scanCode, { pageNo: page, pageSize });
            if (listRes.code !== 0) {
              break;
            }
            const definitions = listRes.data?.totalList ?? [];
            for (const definition of definitions) {
              try {
                const detailRes = await api.workflowDefinition.detail(scanCode, definition.code);
                if (detailRes.code !== 0 || !detailRes.data) {
                  continue;
                }
                for (const node of detailRes.data.taskNodes) {
                  const key = depKey(node.name);
                  if (key && !byName.has(key)) {
                    byName.set(key, {
                      projectCode: scanCode,
                      definitionCode: definition.code,
                      taskCode: node.code,
                      taskName: node.name,
                      label: `${definition.name}.${node.name}`
                    });
                  }
                }
              } catch {
                // 单个工作流查询失败不影响其余索引
              }
            }
            if (definitions.length < pageSize) {
              break;
            }
          }
        } catch {
          // 项目扫描失败按未解析处理，界面会提示
        }
      }
      return byName;
    },
    [api]
  );

  /** @依赖 仍写「作业名」时，按 `_{环境}_{作业名}` 后缀回落到新口径任务名 */
  const makeResolver = React.useCallback(
    (index: Map<string, ResolvedDependency>) => (taskName: string): ResolvedDependency | undefined => {
      const key = depKey(taskName);
      const exact = index.get(key);
      if (exact) {
        return exact;
      }
      const suffix = `_${deployEnv}_${key}`;
      for (const [name, dep] of index) {
        if (name.endsWith(suffix)) {
          return dep;
        }
      }
      return undefined;
    },
    [deployEnv]
  );

  // ---------- 读取代码文件并生成工作流草稿（画布初始内容） ----------
  const filesKey = React.useMemo(() => submittable.map(file => `${file.path}:${file.taskType}`).join('|'), [submittable]);

  React.useEffect(() => {
    let alive = true;
    if (submittable.length === 0) {
      setPhase('error');
      setGraph(null);
      setError('该文件夹下没有可提交调度的代码文件（仅支持 SQL / Python / Shell / Java / Scala）');
      return;
    }
    if (loading) {
      setPhase('loading');
      return;
    }
    setPhase('loading');
    setError(undefined);
    (async () => {
      try {
        const read: Map<string, string> = new Map();
        for (const file of submittable) {
          try {
            read.set(file.path, await readFile(file.path));
          } catch {
            read.set(file.path, '');
          }
        }
        // 代码头 @数据源 命中时自动选中；含 SQL 却没有可用数据源时明确报错（不伪造 0 号数据源）
        const autoDatasource = declaredDatasourceName(read);
        let effectiveDatasourceId = datasourceId;
        if (!effectiveDatasourceId && autoDatasource) {
          const hit = datasources.find(ds => ds.name === autoDatasource);
          if (hit) {
            effectiveDatasourceId = hit.id;
            setDatasourceId(hit.id);
          }
        }
        if (submittable.some(file => file.taskType === 'SQL') && !effectiveDatasourceId) {
          setPhase('error');
          setError(
            autoDatasource
              ? `调度系统中不存在名称为「${autoDatasource}」的数据源，无法生成 SQL 任务节点`
              : '该文件夹含 SQL 文件，请先在顶部选择调度数据源'
          );
          return;
        }
        const datasource = datasources.find(ds => ds.id === effectiveDatasourceId);
        const projectByToken = (token: string): typeof projects[number] | undefined =>
          projects.find(project => project.name === token) ||
          projects.find(project => project.name.toLowerCase() === token.toLowerCase());
        const externalTokens = new Set<string>();
        read.forEach(text => {
          const header = /@依赖[:\s]+([^\n*]+)/.exec(text);
          (header?.[1] ?? '')
            .split(',')
            .map(token => token.trim())
            .filter(token => token && token !== '无')
            .forEach(token => {
              const dot = token.indexOf('.');
              if (dot > 0) {
                externalTokens.add(token.slice(0, dot).trim());
              }
            });
        });
        const scanCodes = new Set<number>();
        if (externalTokens.size > 0 && matchedProject) {
          scanCodes.add(matchedProject.code);
        }
        externalTokens.forEach(token => {
          const hit = projectByToken(token);
          if (hit) {
            scanCodes.add(hit.code);
          }
        });
        let index = new Map<string, ResolvedDependency>();
        if (api && scanCodes.size > 0) {
          index = await buildTaskIndex(scanCodes);
          if (!alive) {
            return;
          }
        }
        const resolve = makeResolver(index);
        const next = await buildScheduleGraph({
          selectedFiles: submittable,
          contents: read,
          datasource,
          workerGroup: 'default',
          environmentCode: -1,
          description: `由文件夹 ${folderRelativeDir || folderPath} 下的代码文件生成`,
          deployEnv,
          projectName: matchedProject?.name || projectName,
          projectCode,
          externalResolver: index.size > 0 ? { resolve: async dep => resolve(dep.taskName) } : undefined
        });
        if (!alive) {
          return;
        }
        layoutByDependency(next.nodes, next.edges);
        setContents(read);
        setGraph(next);
        setPhase('ready');
      } catch (err) {
        if (!alive) {
          return;
        }
        setGraph(null);
        setError(err instanceof Error ? err.message : String(err));
        setPhase('error');
      }
    })();
    return () => {
      alive = false;
    };
    // datasourceId 变化时重建：SQL 节点参数里的数据源跟着变
  }, [
    filesKey,
    deployEnv,
    datasourceId,
    datasources,
    loading,
    matchedProject,
    projects,
    projectCode,
    projectName,
    api,
    readFile,
    buildTaskIndex,
    makeResolver,
    folderRelativeDir,
    folderPath,
    submittable,
    declaredDatasourceName,
    setDatasourceId
  ]);

  /** 任务名（净化）→ 源文件：编译阶段按画布节点名反查源文件 */
  const fileByTaskName = React.useMemo(() => {
    const map = new Map<string, ScheduleFile>();
    if (!graph) {
      return map;
    }
    submittable.forEach(file => {
      const name = graph.taskNameByPath.get(file.path);
      if (name) {
        map.set(depKey(name), file);
      }
    });
    return map;
  }, [graph, submittable]);

  // ---------- 工具栏「校验」：参数校验 + 编译上传并回填主 Jar 包 ----------
  const handleValidate = React.useCallback(
    async (nodes: DSWorkflowTaskNode[]): Promise<EditorValidateResult> => {
      const report = validateWorkflowNodes(nodes);
      if (!report.ok) {
        return { ok: false, report };
      }
      if (!api) {
        return { ok: false, message: '调度系统不可用，无法上传编译产物' };
      }

      const filled: DSWorkflowTaskNode[] = [];
      const compilable = nodes
        .map(node => ({ node, file: fileByTaskName.get(depKey(node.name)) }))
        .filter(
          (input): input is { node: DSWorkflowTaskNode; file: ScheduleFile } =>
            !!input.file &&
            (input.file.ext === 'java' || input.file.ext === 'scala') &&
            COMPILABLE_TASK_TYPES.has(String(input.node.taskType))
        );
      if (compilable.length === 0) {
        return { ok: true, nodes, message: `校验通过：${nodes.length} 个任务节点参数完整` };
      }

      // 批量：同一框架的多个程序一次构建、一次上传（只产出一个 jar），再逐节点回填主类
      const prepared = await prepareJarNodes({
        api,
        readJarBytes,
        nodes: compilable.map(input => ({
          node: input.node,
          file: input.file,
          content: contents.get(input.file.path) ?? ''
        })),
        projectCode,
        projectRoot,
        deployEnv,
        packageType,
        scopeHint: scheduleScopeOf({ dirPath: folderRelativeDir })
      });
      prepared.logs.forEach(line => onLog('INFO', line));
      const preparedByNode = new Map<DSWorkflowTaskNode, DSWorkflowTaskNode>();
      compilable.forEach((input, index) => {
        preparedByNode.set(input.node, prepared.nodes[index] ?? input.node);
      });
      for (const node of nodes) {
        filled.push(preparedByNode.get(node) ?? node);
      }

      if (prepared.errors.length > 0) {
        prepared.errors.slice(0, 5).forEach(message => onLog('ERROR', message));
        return { ok: false, nodes: filled, message: prepared.errors[0] };
      }
      const jarCount = filled.filter((node, index) => node.taskParams !== nodes[index]?.taskParams).length;
      return {
        ok: true,
        nodes: filled,
        message: jarCount > 0 ? `校验通过：已编译并回填 ${jarCount} 个任务的主 Jar 包` : `校验通过：${nodes.length} 个任务节点参数完整`
      };
    },
    [api, fileByTaskName, contents, projectCode, projectRoot, deployEnv, packageType, folderRelativeDir, readJarBytes, onLog]
  );

  // ---------- 保存：创建或更新调度工作流 ----------
  const handleSave = React.useCallback(
    async (data: WorkflowSavePayload) => {
      if (!api) {
        onLog('ERROR', '调度系统不可用，无法提交');
        return;
      }
      if (!matchedProject) {
        onLog('ERROR', loadError || `未找到名称与项目编码「${projectCode ?? ''}」一致的调度项目，无法提交`);
        return;
      }
      if (!canSubmitSchedule) {
        onLog('ERROR', SCHEDULE_ROLE_DENIED_MESSAGE);
        return;
      }
      if (deployEnv === 'prod' && !canSubmitProd) {
        onLog('ERROR', PROD_SCHEDULE_ROLE_DENIED_MESSAGE);
        return;
      }

      const name = sanitizeDsName(data.name);
      setSaving(true);
      setSavingLabel('正在校验代码中的库环境…');
      try {
        // 生产环境闸门：代码引用的库必须都是生产库（_prod 结尾）
        if (deployEnv === 'prod') {
          const violations = findNonProdDatabases(
            submittable.map(file => ({ file: file.name, content: contents.get(file.path) ?? '' }))
          );
          if (violations.length > 0) {
            violations.slice(0, 5).forEach(violation => onLog('ERROR', prodDatabaseViolationMessage(violation, true)));
            return;
          }
        }

        // SPARK 节点注入 OpenLineage 参数（仅生产环境；非生产不改写 others）
        let nodes = data.nodes;
        if (shouldInjectLineage(deployEnv)) {
          let injected = 0;
          nodes = nodes.map(node => {
            if (node.taskType !== 'SPARK') {
              return node;
            }
            const args = buildOpenLineageArgs({
              env: deployEnv,
              projectCode,
              globalTransportUrl: openlineageTransportUrl
            });
            if (args.length === 0) {
              return node;
            }
            injected += 1;
            return { ...node, taskParams: applyLineageToOthers(node.taskParams, args) };
          });
          if (injected > 0) {
            onLog('INFO', `已为 ${injected} 个 SPARK 节点注入 OpenLineage 参数（生产环境）`);
          }
        }

        // 任务节点的应用名称统一取任务名（YARN 应用名 = 调度任务名）
        nodes = applyAppNameToNodes(nodes);
        const cycle = findDependencyCycle(nodes, data.edges);
        if (cycle) {
          onLog('ERROR', `依赖关系存在环（${cycle.join(' -> ')}），无法保存，请在画布上修正`);
          return;
        }
        layoutByDependency(nodes, data.edges);

        setSavingLabel('正在提交到调度系统…');
        const { release, ...rest } = data;
        const listRes = await api.workflowDefinition.list(matchedProject.code, { pageNo: 1, pageSize: 100, searchVal: name });
        const existing = listRes.code === 0 ? (listRes.data?.totalList ?? []).find(item => item.name === name) : undefined;

        if (existing) {
          const { autoOfflined } = await updateWorkflowDefinition(api, matchedProject.code, existing.code, existing, {
            ...rest,
            name,
            nodes,
            release
          });
          if (autoOfflined) {
            onLog(
              'INFO',
              release
                ? `工作流「${name}」当前已上线，已自动下线后更新并重新上线`
                : `工作流「${name}」当前已上线，已自动下线后更新（未勾选自动上线，更新后保持下线）`
            );
          }
          onLog('OK', `已更新调度工作流「${name}」（code=${existing.code}）`);
        } else {
          const res = await api.workflowDefinition.createWithTasks(matchedProject.code, { ...rest, name, nodes });
          if (res.code !== 0) {
            throw new Error(res.msg || '创建工作流失败');
          }
          if (release) {
            const after = await api.workflowDefinition.list(matchedProject.code, { pageNo: 1, pageSize: 100, searchVal: name });
            const created = (after.data?.totalList ?? []).find(item => item.name === name);
            if (created) {
              const releaseRes = await api.workflowDefinition.release(matchedProject.code, created.code, ReleaseState.ONLINE);
              if (releaseRes.code !== 0) {
                throw new Error(releaseRes.msg || '工作流已创建，但上线失败');
              }
            }
          }
          onLog('OK', `已创建调度工作流「${name}」`);
        }
        try {
          await onSubmitted?.();
        } catch {
          // 记录基线失败不阻断提交流程
        }
        close();
      } catch (err) {
        onLog('ERROR', err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
        setSavingLabel('正在提交到调度系统…');
      }
    },
    [
      api,
      matchedProject,
      loadError,
      projectCode,
      canSubmitSchedule,
      canSubmitProd,
      deployEnv,
      submittable,
      contents,
      openlineageTransportUrl,
      onLog,
      onSubmitted,
      close
    ]
  );

  const unresolved: UnresolvedDependency[] = graph?.unresolved ?? [];
  const programArgWarnings: UnresolvedDependency[] = graph?.programArgWarnings ?? [];
  const dependentNodes = graph?.nodes.filter(node => node.taskType === 'DEPENDENT') ?? [];
  const nodeCount = graph ? graph.nodes.length : submittable.length;

  return (
    <div
      className="df-modal-overlay"
      onMouseDown={() => {
        if (!saving) {
          close();
        }
      }}
    >
      <div className="df-modal df-sched-dialog df-sched-dialog--editor" onMouseDown={event => event.stopPropagation()}>
        <div className="df-modal__header">
          <div className="df-sched__header-main">
            <h3>提交调度</h3>
            <div className="df-sched__subtitle" title={folderPath}>
              <FolderKanban size={13} />
              {projectLabel ? `${projectLabel} ` : ''}工作流名称：{workflowName}
            </div>
            <div className="df-sched__header-meta">
              <span>{submittable.length} 个可提交文件</span>
              <span>{nodeCount} 个任务节点</span>
              {blocked.length > 0 && <span>{blocked.length} 个不可提交</span>}
              <EnvRadio
                value={deployEnv}
                onChange={setDeployEnv}
                disabledValues={envLocked ? ['prod'] : []}
              />
              <label
                className={`df-sched__env-option ${packageType === 'fat' ? 'df-sched__env-option--active' : ''}`}
                title="默认 fat jar：把 app 目录 pom.xml 里的第三方依赖（非 provided）一起打进 jar；取消勾选只打项目自身 class。切换后请重新点「校验」再保存"
              >
                <input
                  type="checkbox"
                  checked={packageType === 'fat'}
                  onChange={event => setPackageType(event.target.checked ? 'fat' : 'thin')}
                />
                <span>fat jar</span>
              </label>
              {needDatasource && datasources.length > 0 && (
                <select
                  className="df-form__input df-sched__inline-select"
                  value={datasourceId ?? ''}
                  onChange={event => setDatasourceId(event.target.value ? Number(event.target.value) : undefined)}
                  title="SQL 任务使用的调度数据源（代码头 @数据源 命中时自动选中）"
                >
                  <option value="">选择数据源…</option>
                  {datasources.map(ds => (
                    <option key={ds.id} value={ds.id}>
                      {ds.name}（{ds.type}）
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
          <button
            className="df-modal__close df-sched__close"
            onClick={close}
            disabled={saving}
            title={saving ? '正在提交，请稍候' : '关闭（不保存）'}
          >
            <X size={14} />
            <span>关闭</span>
          </button>
        </div>

        {(configError || loadError || error) && (
          <div className="df-sched__notice df-sched__notice--error">
            <AlertTriangle size={14} />
            <span>{configError || loadError || error}</span>
          </div>
        )}

        {truncated && (
          <div className="df-sched__notice df-sched__notice--info">
            <Info size={14} />
            <span>该文件夹下代码文件过多，仅扫描了前 500 个，未列出的文件不会提交。</span>
          </div>
        )}

        {phase === 'loading' && (
          <div className="df-sched__state">
            <Loader2 size={18} className="df-sched__spin" />
            <span>正在读取 {submittable.length} 个代码文件并生成任务节点…</span>
          </div>
        )}

        {phase === 'error' && (
          <div className="df-sched__state df-sched__state--error">
            <AlertTriangle size={18} />
            <span>{error}</span>
          </div>
        )}

        {phase === 'ready' && graph && (
          <>
            {graph.cycle && graph.cycle.length > 0 && (
              <div className="df-sched__notice df-sched__notice--error">
                <AlertTriangle size={14} />
                <span>代码头声明的依赖存在环：{graph.cycle.join(' → ')}。可在画布上删除多余的连线后再保存。</span>
              </div>
            )}
            {dependentNodes.length > 0 && (
              <div className="df-sched__notice df-sched__notice--info">
                <Info size={14} />
                <span>
                  已为 {dependentNodes.length} 个跨工作流前置依赖自动生成「前置依赖」任务节点并连线：
                  {dependentNodes.map(node => node.name).join('、')}
                </span>
              </div>
            )}
            {unresolved.length > 0 && (
              <div className="df-sched__notice df-sched__notice--error">
                <AlertTriangle size={14} />
                <span>
                  以下前置依赖在调度系统中未找到对应任务，未能自动配置：
                  {unresolved
                    .slice(0, 5)
                    .map(item => `${item.label}（被 ${item.from} 依赖）`)
                    .join('；')}
                  {unresolved.length > 5 ? ` 等 ${unresolved.length} 项` : ''}
                </span>
              </div>
            )}
            {programArgWarnings.length > 0 && (
              <div className="df-sched__notice df-sched__notice--info">
                <Info size={14} />
                <span>
                  以下 @程序参数 变量未映射到调度内置时间变量，已按原变量名保留，请在调度任务参数中人工对齐：
                  {programArgWarnings
                    .slice(0, 5)
                    .map(item => `${item.label}（${item.from}）`)
                    .join('；')}
                  {programArgWarnings.length > 5 ? ` 等 ${programArgWarnings.length} 项` : ''}
                </span>
              </div>
            )}

            <div className="df-sched__editor">
              <WorkflowDefinitionEditor
                key={`${filesKey}-${graph.nodes.length}-${deployEnv}`}
                workflowName={workflowName}
                description={`由文件夹 ${folderRelativeDir || folderPath} 下的代码文件生成`}
                existingNodes={graph.nodes}
                existingEdges={graph.edges}
                showTaskTypeSidebar={false}
                hideToolbarHeader
                appNameContext={{ project: projectLabel, workflow: workflowName }}
                workflowDefinitions={workflowDefinitions}
                workerGroups={workerGroups}
                environments={environments}
                alertGroups={alertGroups}
                tenants={tenants}
                api={api ?? undefined}
                onValidate={handleValidate}
                onSave={handleSave}
                onClose={close}
              />
            </div>

            {saving && (
              <div className="df-sched__saving">
                <Loader2 size={16} className="df-sched__spin" />
                <span>{savingLabel}</span>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export default FolderScheduleDialog;
