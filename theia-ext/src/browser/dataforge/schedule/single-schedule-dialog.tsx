import * as React from '@theia/core/shared/react';
import { AlertTriangle, CheckCircle, Database, FolderKanban, GitBranch, Info, Loader2, Send, Shield, X } from 'lucide-react';
import {
  DolphinSchedulerApi,
  DSTaskType,
  ExecutionType,
  Priority,
  ReleaseState,
  TASK_CATEGORIES,
  TASK_TYPE_LABELS,
  getDefaultTaskParams,
  parseReleaseState
} from '../types/dolphinscheduler';
import { DeployEnv, DEFAULT_DEPLOY_ENV, ScheduleFile, useDsCatalog, withDeployEnvSuffix } from './schedule-shared';
import DeployEnvRadio from './deploy-env-radio';
import { composeTaskName, composeWorkflowBaseName, dirNameOf, leafNameOf, scheduleScopeOf } from './name-rules';
import { firstPackageOf } from '../services/projectLayout';
import { detectSqlType, sanitizeDsName, stripFileHeader } from './task-node';
import { updateWorkflowDefinition } from './workflow-update';
import { parseDependencyHeader } from './workflow-dependencies';
import { parseFileHeader } from '../utils/fileHeader';
import { packageOfSource } from '../services/projectLayout';
import { JarReader, prepareJarNode } from './jar-pipeline';
import type { JarPackageType } from './jar-pipeline';
import { applyLineageToOthers, buildOpenLineageArgs, shouldInjectLineage } from './lineage';
import { defaultTaskTypeParams, mergeCompiledJarParams, taskTypeParamsConfigOf } from './task-type-params';
import { findNonProdDatabases, prodDatabaseViolationMessage } from '../utils/prodDatabaseGuard';
import { PROD_SCHEDULE_ROLE_DENIED_MESSAGE, SCHEDULE_ROLE_DENIED_MESSAGE } from '../utils/roleAccess';
import './submit-to-scheduler.css';

export interface SingleScheduleDialogProps {
  api: DolphinSchedulerApi | null;
  /** 未配置 API 地址 / Token 时的真实原因 */
  configError?: string;
  file: ScheduleFile;
  projectRoot: string;
  projectName?: string;
  projectCode?: string;
  readFile: (path: string) => Promise<string>;
  /** 读取编译产物 jar（由 FileService 实现） */
  readJarBytes: JarReader;
  /** 生产 SPARK 血缘注入用 */
  openlineageTransportUrl?: string;
  /** 角色准入：灰度 / 测试 */
  canSubmitSchedule?: boolean;
  /** 角色准入：生产 */
  canSubmitProd?: boolean;
  onLog: (level: 'INFO' | 'WARN' | 'ERROR' | 'OK', text: string) => void;
  /** 提交成功后的回调（记录设计文档/代码 MD5 基线） */
  onSubmitted?: () => void | Promise<void>;
  close: () => void;
}

type Step = 'config' | 'submitting' | 'success' | 'error';

interface CompileResult {
  success: boolean;
  error?: string;
  output?: string;
}

/** 所有可选的调度任务类型（与原项目一致：按分类列出全部类型） */
const TASK_TYPE_OPTIONS: { value: DSTaskType; label: string; category: string }[] = TASK_CATEGORIES.flatMap(category =>
  category.tasks.map(task => ({ value: task, label: TASK_TYPE_LABELS[task] ?? task, category: category.label }))
);

const depKey = (name: string): string => sanitizeDsName(name);

/**
 * 单任务提交调度（文件右键）—— 界面与流程对齐原项目
 * `views/dev-assistant/SubmitToSchedulerModal.tsx`（样式同 `SubmitToSchedulerModal.css`）。
 *
 * 结构：标题栏 → 校验/编译提示区 → 数据源 / 任务类型 / 前置依赖 / 目标项目 /
 * 任务参数（按类型配置）/ 执行配置 → 底部「取消 / 校验 / 提交」（必须先校验通过才能提交）。
 *
 * 名称口径仍按平台新规则（见 name-rules）：工作流 `{项目编码}_{中段}_{环境}`、
 * 任务 `{项目编码}_{中段}_{环境}_{类名}`；YARN 应用名 = 任务名。
 */
export const SingleScheduleDialog: React.FC<SingleScheduleDialogProps> = ({
  api,
  configError,
  file,
  projectRoot,
  projectName,
  projectCode,
  readFile,
  readJarBytes,
  openlineageTransportUrl,
  canSubmitSchedule = true,
  canSubmitProd = true,
  onLog,
  onSubmitted,
  close
}) => {
  const catalog = useDsCatalog(api, projectName, projectCode);
  const {
    selectedProjectCode,
    matchedProject,
    workerGroups,
    workerGroup,
    setWorkerGroup,
    environments,
    environmentCode,
    setEnvironmentCode,
    datasources,
    datasourceId,
    setDatasourceId,
    loading,
    loadError
  } = catalog;

  const [step, setStep] = React.useState<Step>('config');
  const [deployEnv, setDeployEnv] = React.useState<DeployEnv>(DEFAULT_DEPLOY_ENV);
  /** 打包方式：默认 fat（与 app 的 pom 一致，把第三方依赖打进 jar）；取消勾选得到薄 jar */
  const [packageType, setPackageType] = React.useState<JarPackageType>('fat');
  const [description, setDescription] = React.useState('');
  const [taskType, setTaskType] = React.useState<DSTaskType>(
    () => (file.taskType as DSTaskType) ?? TASK_TYPE_OPTIONS[0]?.value ?? 'SHELL'
  );
  const [paramValues, setParamValues] = React.useState<Record<string, string | number | boolean>>(() =>
    defaultTaskTypeParams((file.taskType as DSTaskType) ?? 'SHELL')
  );
  const [content, setContent] = React.useState('');
  const [validationErrors, setValidationErrors] = React.useState<string[]>([]);
  const [showValidation, setShowValidation] = React.useState(false);
  const [validationPassed, setValidationPassed] = React.useState(false);
  const [isCompiling, setIsCompiling] = React.useState(false);
  const [compileResult, setCompileResult] = React.useState<CompileResult | null>(null);
  /** 校验阶段编译出的节点（含回填后的 mainJar/mainClass/appName），提交时直接复用 */
  const [preparedNode, setPreparedNode] = React.useState<import('../types/dolphinscheduler').DSWorkflowTaskNode | null>(null);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [successInfo, setSuccessInfo] = React.useState<{ projectName: string; workflowName: string } | null>(null);
  const [checkingName, setCheckingName] = React.useState(false);
  const [workflowHit, setWorkflowHit] = React.useState<{ code: number; name: string } | null>(null);
  /** 同名工作流里是否已有同名任务（存在=更新，否则=创建） */
  const [taskExistsInWorkflow, setTaskExistsInWorkflow] = React.useState<boolean | null>(null);

  const currentConfig = taskTypeParamsConfigOf(taskType);
  const recommendedType = (file.taskType as DSTaskType | undefined) ?? undefined;
  const isRecommended = !recommendedType || taskType === recommendedType;
  const needsDatasource = taskType === 'SQL';
  /** SPARK / FLINK 的 Java/Scala 才会编译成 jar，打包方式对它才有意义 */
  const needsJar = (taskType === 'SPARK' || taskType === 'FLINK') && (file.ext === 'java' || file.ext === 'scala');
  const workerGroupOptions = workerGroups.length > 0 ? workerGroups : ['default'];

  // 切换任务类型：重置参数为该类型默认值，并让校验失效
  React.useEffect(() => {
    setParamValues(defaultTaskTypeParams(taskType));
    setValidationPassed(false);
    setCompileResult(null);
    setPreparedNode(null);
  }, [taskType]);

  // 只读派生名称（规则见 name-rules）
  const scope = React.useMemo(
    () =>
      scheduleScopeOf({
        dirPath: dirNameOf(file.relativePath),
        packageName: file.ext === 'java' || file.ext === 'scala' ? firstPackageOf(content) : undefined
      }),
    [file.relativePath, file.ext, content]
  );
  const baseWorkflowName = React.useMemo(() => composeWorkflowBaseName({ projectCode, scope }), [projectCode, scope]);
  const workflowName = React.useMemo(() => withDeployEnvSuffix(baseWorkflowName, deployEnv), [baseWorkflowName, deployEnv]);
  const taskName = React.useMemo(
    () => composeTaskName({ projectCode, scope, env: deployEnv, leaf: leafNameOf(file.name) }),
    [projectCode, scope, deployEnv, file.name]
  );

  const declaredDatasource = React.useMemo(() => parseFileHeader(content)?.dataSource?.trim() ?? '', [content]);
  const headerDeps = React.useMemo(() => parseDependencyHeader(parseFileHeader(content)?.dependency), [content]);
  const matchedDatasource = React.useMemo(
    () => (declaredDatasource ? datasources.find(ds => ds.name === declaredDatasource) : undefined),
    [declaredDatasource, datasources]
  );
  const datasourceMismatch = !!declaredDatasource && !matchedDatasource && datasources.length > 0;

  // 代码头数据源命中时自动选中
  React.useEffect(() => {
    if (datasourceId || !matchedDatasource) {
      return;
    }
    setDatasourceId(matchedDatasource.id);
  }, [datasourceId, matchedDatasource, setDatasourceId]);

  // 打开即读取文件正文
  React.useEffect(() => {
    let alive = true;
    readFile(file.path)
      .then(text => {
        if (alive) {
          setContent(text);
        }
      })
      .catch(err => {
        if (alive) {
          setContent('');
          setErrorMsg(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
    return () => {
      alive = false;
    };
  }, [file.path, readFile]);

  // 工作流名称查重（500ms 防抖）
  React.useEffect(() => {
    if (!api || !selectedProjectCode || !workflowName.trim()) {
      setWorkflowHit(null);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      setCheckingName(true);
      api.workflowDefinition
        .list(selectedProjectCode, { pageNo: 1, pageSize: 20, searchVal: workflowName })
        .then(res => {
          if (!alive) {
            return;
          }
          const hit = res.code === 0 ? (res.data?.totalList ?? []).find(item => item.name === workflowName) : undefined;
          setWorkflowHit(hit ? { code: hit.code, name: hit.name } : null);
        })
        .catch(() => {
          if (alive) {
            setWorkflowHit(null);
          }
        })
        .finally(() => {
          if (alive) {
            setCheckingName(false);
          }
        });
    }, 500);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [api, selectedProjectCode, workflowName]);

  /**
   * 任何会影响提交内容的改动都让「校验通过」失效，必须重新校验（与原项目同口径）。
   * 但 `mainJar` / `mainClass` 是「校验」阶段编译回填的派生值，参与签名会导致
   * 回填后立刻把刚通过的校验清掉，这里排除它们。
   */
  const paramsSignature = JSON.stringify(
    Object.fromEntries(Object.entries(paramValues).filter(([key]) => key !== 'mainJar' && key !== 'mainClass'))
  );
  React.useEffect(() => {
    setValidationPassed(false);
    setPreparedNode(null);
  }, [paramsSignature, deployEnv, packageType, description, datasourceId, workerGroup, environmentCode, workflowName, taskName]);

  /** 组装节点参数：正文永远取文件内容，其余以参数表单为准 */
  const buildParams = React.useCallback(
    (body: string): Record<string, unknown> => {
      const params: Record<string, unknown> = { ...getDefaultTaskParams(taskType), ...paramValues };
      if (taskType === 'SQL') {
        params.sql = body;
        // 用户没改过 sqlType 时按正文自动判定（手改优先）
        if (params.sqlType === undefined || params.sqlType === '0') {
          params.sqlType = detectSqlType(body);
        }
        const ds = datasources.find(item => item.id === datasourceId);
        if (ds) {
          params.datasource = ds.id;
          params.type = ds.type || params.type;
        }
      } else if (['SPARK', 'FLINK', 'FLINK_STREAM', 'MR', 'JAVA'].includes(taskType)) {
        params.rawScript = body;
        if (!params.programType && (file.ext === 'java' || file.ext === 'scala')) {
          params.programType = file.ext === 'java' ? 'JAVA' : 'SCALA';
        }
      } else {
        params.rawScript = body;
      }
      // 带「应用名称」项的类型：YARN 应用名 = 调度任务名（只读派生，不随表单改）
      if (taskTypeParamsConfigOf(taskType)?.params.some(param => param.key === 'appName')) {
        params.appName = taskName;
      }
      return params;
    },
    [taskType, paramValues, datasources, datasourceId, file.ext, taskName]
  );

  const buildNode = React.useCallback(
    (body: string): import('../types/dolphinscheduler').DSWorkflowTaskNode => ({
      code: Date.now(),
      name: taskName,
      taskType,
      description,
      taskParams: JSON.stringify(buildParams(body)),
      flag: 'YES',
      taskPriority: Priority.MEDIUM,
      workerGroup: workerGroup || 'default',
      environmentCode,
      failRetryTimes: 0,
      failRetryInterval: 1,
      timeoutFlag: 'CLOSE',
      timeout: 0,
      delayTime: 0,
      x: 300,
      y: 140
    }),
    [taskName, taskType, description, buildParams, workerGroup, environmentCode]
  );

  /** 提交前校验：配置、角色、生产库、文件内容；返回错误清单 */
  const collectErrors = React.useCallback(
    async (body: string): Promise<string[]> => {
      const next: string[] = [];
      if (configError) {
        next.push(configError);
      } else if (!api) {
        next.push('未配置 DolphinScheduler API 地址或 Token');
      }
      if (!file.taskType) {
        next.push(file.reason ?? '该文件类型暂不支持提交调度');
      }
      if (!canSubmitSchedule) {
        next.push(SCHEDULE_ROLE_DENIED_MESSAGE);
      }
      if (deployEnv === 'prod' && !canSubmitProd) {
        next.push(PROD_SCHEDULE_ROLE_DENIED_MESSAGE);
      }
      if (loading) {
        next.push('正在加载 DolphinScheduler 项目信息，请稍后再试');
      }
      if (loadError) {
        next.push(loadError);
      }
      if (!matchedProject) {
        next.push(
          projectCode
            ? `调度系统中不存在名称为「${projectCode}」的项目，请联系管理员创建该调度项目后再提交`
            : '缺少项目编码，无法定位调度项目'
        );
      }
      if (!workflowName.trim()) {
        next.push('工作流名称不能为空');
      }
      if (workflowName.length > 200) {
        next.push('工作流名称不能超过 200 个字符');
      }
      if (!taskName.trim()) {
        next.push('任务名称不能为空');
      }
      if (needsDatasource && (datasources.length === 0 || !datasources.some(ds => ds.id === datasourceId))) {
        next.push('SQL 任务必须选择数据源，请在调度系统数据源管理中创建数据源');
      }
      if (!body.trim()) {
        next.push('文件内容为空，无法生成任务节点');
      } else if (file.taskType && !stripFileHeader(body)) {
        next.push('去除文件头 @xxx: 注释后没有可执行内容');
      }
      if (deployEnv === 'prod') {
        findNonProdDatabases([{ file: file.name, content: body }])
          .slice(0, 5)
          .forEach(violation => next.push(prodDatabaseViolationMessage(violation, true)));
      }
      return next;
    },
    [
      configError,
      api,
      file,
      canSubmitSchedule,
      canSubmitProd,
      deployEnv,
      loading,
      loadError,
      matchedProject,
      projectCode,
      workflowName,
      taskName,
      needsDatasource,
      datasources,
      datasourceId
    ]
  );

  // ---------- 校验（含编译 → 上传 → 回填主 Jar 包） ----------
  const handleValidate = React.useCallback(async (): Promise<void> => {
    if (step !== 'config' || isCompiling) {
      return;
    }
    setShowValidation(true);
    setValidationPassed(false);
    setCompileResult(null);
    setPreparedNode(null);

    let body = content;
    try {
      body = content || (await readFile(file.path));
    } catch (err) {
      setValidationErrors([`读取文件失败：${err instanceof Error ? err.message : String(err)}`]);
      return;
    }
    const errors = await collectErrors(body);
    if (errors.length > 0) {
      setValidationErrors(errors);
      return;
    }

    if (!api) {
      setValidationErrors(['未配置 DolphinScheduler API 地址或 Token']);
      return;
    }
    setIsCompiling(true);
    try {
      const prepared = await prepareJarNode({
        api,
        readJarBytes,
        node: buildNode(body),
        file,
        content: body,
        projectCode,
        projectRoot,
        deployEnv,
        packageType
      });
      prepared.logs.forEach(line => onLog('INFO', line));
      if (prepared.errors.length > 0) {
        setCompileResult({ success: false, error: prepared.errors.join('；'), output: prepared.logs.join('\n') });
        setValidationErrors(prepared.errors);
        return;
      }
      setCompileResult({ success: true, output: prepared.logs.join('\n') });
      setPreparedNode(prepared.node);
      // 编译产物回填到表单：主 Class / 主 Jar 包（与原项目一致，校验后直接可见）
      setParamValues(prev => mergeCompiledJarParams(prev, prepared.node.taskParams));
      setValidationErrors([]);
      setValidationPassed(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCompileResult({ success: false, error: message });
      setValidationErrors([`编译校验失败：${message}`]);
    } finally {
      setIsCompiling(false);
    }
  }, [step, isCompiling, content, readFile, collectErrors, api, readJarBytes, buildNode, file, projectCode, projectRoot, deployEnv, packageType, onLog]);

  // ---------- 提交 ----------
  const handleSubmit = React.useCallback(async (): Promise<void> => {
    if (!api || !validationPassed) {
      return;
    }
    const project = matchedProject;
    if (!project) {
      setErrorMsg('未找到目标调度项目');
      setStep('error');
      return;
    }
    setStep('submitting');
    setErrorMsg(null);
    try {
      const body = content || (await readFile(file.path));
      // 提交前再查一次角色 / 生产库闸门，防止校验通过后又改环境
      const errors = await collectErrors(body);
      if (errors.length > 0) {
        setValidationErrors(errors);
        setShowValidation(true);
        setValidationPassed(false);
        setStep('config');
        return;
      }

      let node = preparedNode ?? buildNode(body);
      if (taskType === 'SPARK' && shouldInjectLineage(deployEnv)) {
        const args = buildOpenLineageArgs({ env: deployEnv, projectCode, globalTransportUrl: openlineageTransportUrl });
        if (args.length > 0) {
          node = { ...node, taskParams: applyLineageToOthers(node.taskParams, args) };
        }
      }

      // 提交前再确认一次同名工作流（查重有防抖，避免刚打开就提交时漏判成「新建」）
      let existingWorkflow = workflowHit;
      if (!existingWorkflow) {
        try {
          const probe = await api.workflowDefinition.list(project.code, { pageNo: 1, pageSize: 20, searchVal: workflowName });
          const hit = probe.code === 0 ? (probe.data?.totalList ?? []).find(item => item.name === workflowName) : undefined;
          existingWorkflow = hit ? { code: hit.code, name: hit.name } : null;
        } catch {
          existingWorkflow = null;
        }
      }

      if (existingWorkflow) {
        // 已有同名工作流：同名任务原地更新内容，新任务追加；原有依赖边一律保留
        const detailRes = await api.workflowDefinition.detail(project.code, existingWorkflow.code);
        if (detailRes.code !== 0 || !detailRes.data) {
          throw new Error(`获取工作流详情失败：code=${detailRes.code}，msg=${detailRes.msg || '(空)'}`);
        }
        const { taskNodes, edges, globalParams, workflowDefinition } = detailRes.data;
        const existingIndex = taskNodes.findIndex(item => depKey(item.name) === depKey(node.name));
        const existingCodes = taskNodes.map(item => item.code);
        const taskCode = existingIndex >= 0 ? taskNodes[existingIndex].code : Math.max(Date.now(), 0, ...existingCodes) + 1;
        const placedNode = {
          ...node,
          code: taskCode,
          x: existingIndex >= 0 ? taskNodes[existingIndex].x : 300 + (taskNodes.length % 3) * 450,
          y: existingIndex >= 0 ? taskNodes[existingIndex].y : 140 + Math.floor(taskNodes.length / 3) * 260
        };
        const nodes =
          existingIndex >= 0
            ? taskNodes.map((item, index) => (index === existingIndex ? placedNode : item))
            : [...taskNodes, placedNode];

        // 代码头 @依赖：只补本次任务缺失的边，不改动工作流既有依赖
        const nextEdges = [...edges];
        if (existingIndex < 0) {
          for (const dep of headerDeps) {
            const key = depKey(dep.taskName);
            const source = nodes.find(
              item => item.code !== taskCode && (depKey(item.name) === key || depKey(item.name).endsWith(`_${deployEnv}_${key}`))
            );
            if (source && !nextEdges.some(edge => edge.sourceCode === source.code && edge.targetCode === taskCode)) {
              nextEdges.push({ id: `edge_${source.code}_${taskCode}`, sourceCode: source.code, targetCode: taskCode });
            }
          }
        }

        const keepOnline = parseReleaseState(workflowDefinition.releaseState) === ReleaseState.ONLINE;
        const { autoOfflined } = await updateWorkflowDefinition(api, project.code, existingWorkflow.code, workflowDefinition, {
          name: workflowDefinition.name,
          description: '',
          executionType: workflowDefinition.executionType,
          timeout: workflowDefinition.timeout,
          globalParams,
          nodes,
          edges: nextEdges,
          release: keepOnline
        });
        if (autoOfflined) {
          onLog('INFO', `[schedule] 工作流 ${workflowDefinition.name} 当前已上线，已自动下线后更新${keepOnline ? '并重新上线' : ''}`);
        }
        onLog('OK', `[schedule] 单任务已更新工作流 ${workflowDefinition.name}（code=${existingWorkflow.code}），任务 ${taskName}`);
        await onSubmitted?.();
        setSuccessInfo({ projectName: project.name, workflowName: workflowDefinition.name });
        setStep('success');
        return;
      }

      // 新建工作流：description 是任务属性，工作流描述置空（与原项目一致）
      const createRes = await api.workflowDefinition.createWithTasks(project.code, {
        name: workflowName,
        description: '',
        executionType: ExecutionType.PARALLEL,
        timeout: 0,
        globalParams: [],
        nodes: [node],
        edges: []
      });
      if (createRes.code !== 0) {
        throw new Error(`创建工作流失败：code=${createRes.code}，msg=${createRes.msg || '(空)'}`);
      }
      onLog('OK', `[schedule] 单任务已提交工作流 ${workflowName}，任务 ${taskName}`);
      await onSubmitted?.();
      setSuccessInfo({ projectName: project.name, workflowName });
      setStep('success');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setErrorMsg(message);
      setStep('error');
      onLog('ERROR', `[schedule] 单任务提交失败：${message}`);
    }
  }, [
    api,
    validationPassed,
    matchedProject,
    content,
    readFile,
    collectErrors,
    preparedNode,
    buildNode,
    taskType,
    deployEnv,
    projectCode,
    openlineageTransportUrl,
    workflowHit,
    workflowName,
    headerDeps,
    taskName,
    file.path,
    onLog,
    onSubmitted
  ]);

  const envHint = shouldInjectLineage(deployEnv)
    ? `工作流名称将以 _${deployEnv} 结尾，提交时注入数据血缘参数`
    : `工作流名称将以 _${deployEnv} 结尾，不注入数据血缘参数`;

  return (
    <div className="submit-scheduler__overlay" onClick={close}>
      <div className="submit-scheduler" onClick={event => event.stopPropagation()}>
        <div className="submit-scheduler__header">
          <div className="submit-scheduler__title">
            <Send size={16} />
            <span>提交到调度系统</span>
          </div>
          <button className="submit-scheduler__close" onClick={close} title="关闭">
            <X size={16} />
          </button>
        </div>

        <div className="submit-scheduler__body">
          {showValidation && validationErrors.length > 0 && step === 'config' && (
            <div className="submit-scheduler__validation-errors">
              <div className="submit-scheduler__validation-title">
                <Shield size={14} />
                <span>校验未通过 ({validationErrors.length})</span>
              </div>
              {validationErrors.map((message, index) => (
                <div key={index} className="submit-scheduler__validation-item">
                  <AlertTriangle size={12} />
                  <span>{message}</span>
                </div>
              ))}
            </div>
          )}

          {showValidation && validationErrors.length === 0 && step === 'config' && (
            <div className="submit-scheduler__validation-pass">
              <CheckCircle size={14} />
              <span>校验通过，可以提交</span>
            </div>
          )}

          {isCompiling && step === 'config' && (
            <div className="submit-scheduler__validation-errors" style={{ borderColor: '#e6a817' }}>
              <div className="submit-scheduler__validation-title" style={{ color: '#e6a817' }}>
                <Loader2 size={14} className="submit-scheduler__spin" />
                <span>正在编译代码...</span>
              </div>
            </div>
          )}

          {!isCompiling && compileResult && !compileResult.success && step === 'config' && (
            <div className="submit-scheduler__validation-errors">
              <div className="submit-scheduler__validation-title">
                <AlertTriangle size={14} />
                <span>编译失败</span>
              </div>
              {compileResult.error && (
                <div className="submit-scheduler__validation-item">
                  <AlertTriangle size={12} />
                  <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{compileResult.error}</span>
                </div>
              )}
              {compileResult.output && (
                <details style={{ marginTop: 4 }}>
                  <summary style={{ fontSize: 11, color: '#858585', cursor: 'pointer' }}>编译输出</summary>
                  <pre
                    style={{
                      fontSize: 11,
                      color: '#858585',
                      maxHeight: 120,
                      overflow: 'auto',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-all'
                    }}
                  >
                    {compileResult.output}
                  </pre>
                </details>
              )}
            </div>
          )}

          {step === 'config' && (
            <>
              {needsDatasource && (
                <div className="submit-scheduler__section">
                  <div className="submit-scheduler__section-title">
                    <Database size={14} />
                    数据源
                  </div>
                  {declaredDatasource && (
                    <div className="submit-scheduler__project-code-hint">
                      代码中数据源: <strong>{declaredDatasource}</strong>
                      {matchedDatasource ? (
                        <span className="submit-scheduler__project-code-match">
                          <CheckCircle size={12} /> 已匹配调度数据源
                        </span>
                      ) : datasources.length > 0 ? (
                        <span className="submit-scheduler__project-code-mismatch">
                          <AlertTriangle size={12} /> 未找到匹配的数据源
                        </span>
                      ) : null}
                    </div>
                  )}
                  <select
                    className="submit-scheduler__select"
                    value={datasourceId ?? ''}
                    onChange={event => setDatasourceId(event.target.value ? Number(event.target.value) : undefined)}
                  >
                    <option value="">选择数据源...</option>
                    {datasources.map(ds => (
                      <option key={ds.id} value={ds.id}>
                        {ds.name === declaredDatasource ? '✓ ' : ''}
                        {ds.name}（{ds.type}）
                      </option>
                    ))}
                  </select>
                  {datasourceMismatch && (
                    <div className="submit-scheduler__project-mismatch-warning">
                      <AlertTriangle size={14} />
                      <span>
                        调度系统中不存在名称为「{declaredDatasource}」的数据源，请联系管理员在调度系统数据源管理中创建该数据源
                      </span>
                    </div>
                  )}
                  {datasources.length === 0 && (
                    <div className="submit-scheduler__empty-hint">暂无数据源，请先在调度系统数据源管理中创建数据源</div>
                  )}
                </div>
              )}

              <div className="submit-scheduler__section">
                <div className="submit-scheduler__section-title">任务类型</div>
                <div className="submit-scheduler__task-type-row">
                  <select
                    className="submit-scheduler__select submit-scheduler__task-type-select"
                    value={taskType}
                    onChange={event => setTaskType(event.target.value as DSTaskType)}
                  >
                    {TASK_TYPE_OPTIONS.map(option => (
                      <option key={option.value} value={option.value}>
                        [{option.category}] {option.label}
                        {option.value === recommendedType ? ' ★ 推荐' : ''}
                      </option>
                    ))}
                  </select>
                  {recommendedType && !isRecommended && (
                    <div className="submit-scheduler__recommend-hint">
                      <AlertTriangle size={12} />
                      <span>
                        推荐类型: {TASK_TYPE_LABELS[recommendedType] ?? recommendedType}（由文件扩展名 .{file.ext} 自动识别）
                      </span>
                    </div>
                  )}
                  {isRecommended && (
                    <div className="submit-scheduler__recommend-hint submit-scheduler__recommend-hint--ok">
                      <CheckCircle size={12} />
                      <span>已选择推荐类型</span>
                    </div>
                  )}
                </div>
              </div>

              {headerDeps.length > 0 && (
                <div className="submit-scheduler__section">
                  <div className="submit-scheduler__section-title">
                    <GitBranch size={14} />
                    前置依赖
                  </div>
                  <div className="submit-scheduler__deps-list">
                    {headerDeps.map((dep, index) => (
                      <span key={`${dep.projectCode}.${dep.taskName}.${index}`} className="submit-scheduler__dep-tag">
                        {[dep.projectCode, dep.taskName].filter(Boolean).join('.')}
                      </span>
                    ))}
                  </div>
                  <div className="submit-scheduler__deps-hint">
                    提交新增任务时按代码头 @依赖 补齐前置依赖（不修改工作流已有依赖关系），等待以上任务完成后运行
                  </div>
                </div>
              )}

              <div className="submit-scheduler__section">
                <div className="submit-scheduler__section-title">
                  <FolderKanban size={14} />
                  目标项目
                </div>

                <div className="submit-scheduler__field">
                  <div className="submit-scheduler__field-row">
                    <label className="submit-scheduler__label">调度项目</label>
                    {matchedProject ? (
                      <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--ok">
                        <CheckCircle size={12} />
                        <span>调度项目「{projectCode}」已存在，提交后将使用该调度项目</span>
                      </div>
                    ) : (
                      <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--warning">
                        <AlertTriangle size={12} />
                        <span>调度系统中不存在项目「{projectCode ?? ''}」，必须先在调度管理中创建该调度项目后才能提交</span>
                      </div>
                    )}
                  </div>
                  <input
                    className="submit-scheduler__input"
                    value={
                      matchedProject
                        ? `${matchedProject.name}（${projectCode}）`
                        : projectCode
                          ? `未匹配项目编码：${projectCode}`
                          : '未识别到项目编码'
                    }
                    readOnly
                    disabled
                  />
                </div>

                <div className="submit-scheduler__field">
                  <div className="submit-scheduler__field-row">
                    <label className="submit-scheduler__label">环境</label>
                    <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--info">
                      <Info size={12} />
                      <span>环境决定工作流名后缀与任务名环境段（不同环境互不影响）</span>
                    </div>
                  </div>
                  <DeployEnvRadio
                    value={deployEnv}
                    onChange={setDeployEnv}
                    disabledValues={canSubmitProd ? [] : ['prod']}
                    hint={envHint}
                  />
                </div>

                {needsJar && (
                  <div className="submit-scheduler__field">
                    <div className="submit-scheduler__field-row">
                      <label className="submit-scheduler__label">打包方式</label>
                      <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--info">
                        <Info size={12} />
                        <span>默认 fat jar：把 app 目录 pom.xml 里的第三方依赖（非 provided）一起打进 jar；取消勾选只打项目自身 class</span>
                      </div>
                    </div>
                    <label className="submit-scheduler__checkbox">
                      <input
                        type="checkbox"
                        checked={packageType === 'fat'}
                        onChange={event => setPackageType(event.target.checked ? 'fat' : 'thin')}
                      />
                      <span>打包 fat jar</span>
                    </label>
                  </div>
                )}

                <div className="submit-scheduler__field">
                  <div className="submit-scheduler__field-row">
                    <label className="submit-scheduler__label">工作流名称</label>
                    {checkingName ? (
                      <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--loading">
                        <Loader2 size={12} className="submit-scheduler__spin" />
                        <span>正在检查工作流名称...</span>
                      </div>
                    ) : workflowHit ? (
                      <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--warning">
                        <AlertTriangle size={12} />
                        <span>工作流「{workflowName}」已存在，提交后将更新该工作流</span>
                      </div>
                    ) : (
                      <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--ok">
                        <CheckCircle size={12} />
                        <span>工作流「{workflowName}」不存在，提交后将自动创建</span>
                      </div>
                    )}
                  </div>
                  <input className="submit-scheduler__input" value={workflowName} readOnly disabled />
                </div>

                <div className="submit-scheduler__field">
                  <div className="submit-scheduler__field-row">
                    <label className="submit-scheduler__label">任务名称</label>
                    {workflowHit && taskExistsInWorkflow ? (
                      <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--warning">
                        <AlertTriangle size={12} />
                        <span>工作流中已存在任务「{taskName}」，提交后将更新该任务内容</span>
                      </div>
                    ) : workflowHit ? (
                      <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--ok">
                        <CheckCircle size={12} />
                        <span>工作流中将自动创建任务「{taskName}」</span>
                      </div>
                    ) : (
                      <div className="submit-scheduler__name-check-hint submit-scheduler__name-check-hint--ok">
                        <CheckCircle size={12} />
                        <span>提交后将随新工作流自动创建任务「{taskName}」</span>
                      </div>
                    )}
                  </div>
                  <input className="submit-scheduler__input" value={taskName} readOnly disabled />
                </div>

                <div className="submit-scheduler__field">
                  <label className="submit-scheduler__label">任务描述</label>
                  <input
                    className="submit-scheduler__input"
                    value={description}
                    onChange={event => setDescription(event.target.value)}
                    placeholder="任务描述（可选）"
                  />
                </div>
              </div>

              {currentConfig && currentConfig.params.length > 0 && (
                <div className="submit-scheduler__section">
                  <div className="submit-scheduler__section-title">
                    <Info size={14} />
                    {currentConfig.label}
                  </div>
                  <div className="submit-scheduler__params-grid">
                    {currentConfig.params.map(param => (
                      <div key={param.key} className="submit-scheduler__param-item">
                        {param.type === 'checkbox' ? (
                          <label className="submit-scheduler__checkbox">
                            <input
                              type="checkbox"
                              checked={paramValues[param.key] !== undefined ? !!paramValues[param.key] : !!param.default}
                              onChange={event => setParamValues(prev => ({ ...prev, [param.key]: event.target.checked }))}
                            />
                            <span>{param.label}</span>
                          </label>
                        ) : (
                          <>
                            <label className="submit-scheduler__label submit-scheduler__param-label">
                              {param.label}
                              {param.unit && <span className="submit-scheduler__param-unit">({param.unit})</span>}
                            </label>
                            {param.key === 'appName' ? (
                              <input
                                className="submit-scheduler__input"
                                type="text"
                                value={taskName}
                                readOnly
                                disabled
                                title={taskName}
                              />
                            ) : param.type === 'select' ? (
                              <select
                                className="submit-scheduler__select"
                                value={String(paramValues[param.key] ?? param.default ?? '')}
                                onChange={event => setParamValues(prev => ({ ...prev, [param.key]: event.target.value }))}
                              >
                                {param.options?.map(option => (
                                  <option key={option.value} value={option.value}>
                                    {option.label}
                                  </option>
                                ))}
                              </select>
                            ) : param.type === 'number' ? (
                              <input
                                className="submit-scheduler__input"
                                type="number"
                                value={String(paramValues[param.key] ?? param.default ?? '')}
                                onChange={event => setParamValues(prev => ({ ...prev, [param.key]: event.target.value }))}
                              />
                            ) : param.type === 'textarea' ? (
                              <textarea
                                className="submit-scheduler__input"
                                value={String(paramValues[param.key] ?? param.default ?? '')}
                                onChange={event => setParamValues(prev => ({ ...prev, [param.key]: event.target.value }))}
                                placeholder={param.placeholder || ''}
                                rows={2}
                              />
                            ) : (
                              <input
                                className="submit-scheduler__input"
                                type="text"
                                value={String(paramValues[param.key] ?? param.default ?? '')}
                                onChange={event => setParamValues(prev => ({ ...prev, [param.key]: event.target.value }))}
                                placeholder={param.placeholder || param.unit || ''}
                              />
                            )}
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="submit-scheduler__section">
                <div className="submit-scheduler__section-title">执行配置</div>
                <div className="submit-scheduler__field">
                  <label className="submit-scheduler__label">Worker组</label>
                  <select className="submit-scheduler__select" value={workerGroup} onChange={event => setWorkerGroup(event.target.value)}>
                    {workerGroupOptions.map(group => (
                      <option key={group} value={group}>
                        {group}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="submit-scheduler__field">
                  <label className="submit-scheduler__label">执行环境</label>
                  <select
                    className="submit-scheduler__select"
                    value={environmentCode}
                    onChange={event => setEnvironmentCode(parseInt(event.target.value, 10))}
                  >
                    <option value={-1}>默认环境</option>
                    {environments
                      .filter(
                        env =>
                          !workerGroup || !env.workerGroups || env.workerGroups.length === 0 || env.workerGroups.includes(workerGroup)
                      )
                      .map(env => (
                        <option key={env.code} value={env.code}>
                          {env.name}
                          {env.description ? ` (${env.description})` : ''}
                        </option>
                      ))}
                  </select>
                </div>
              </div>
            </>
          )}

          {step === 'submitting' && (
            <div className="submit-scheduler__status">
              <Loader2 size={32} className="submit-scheduler__spin" />
              <span>正在提交到调度系统...</span>
            </div>
          )}

          {step === 'success' && successInfo && (
            <div className="submit-scheduler__status submit-scheduler__status--success">
              <CheckCircle size={32} />
              <span>提交成功！</span>
              <div className="submit-scheduler__success-detail">
                <div>项目: {successInfo.projectName}</div>
                <div>工作流: {successInfo.workflowName}</div>
              </div>
            </div>
          )}

          {step === 'error' && errorMsg && (
            <div className="submit-scheduler__status submit-scheduler__status--error">
              <AlertTriangle size={32} />
              <span>提交失败</span>
              <div className="submit-scheduler__error-detail">{errorMsg}</div>
              <button
                className="submit-scheduler__retry-btn"
                onClick={() => {
                  setStep('config');
                  setErrorMsg(null);
                }}
              >
                重试
              </button>
            </div>
          )}
        </div>

        {step === 'config' && (
          <div className="submit-scheduler__footer">
            <button className="submit-scheduler__cancel-btn" onClick={close}>
              取消
            </button>
            <button className="submit-scheduler__validate-btn" onClick={() => void handleValidate()}>
              {isCompiling ? <Loader2 size={14} className="submit-scheduler__spin" /> : <Shield size={14} />}
              <span>{isCompiling ? '编译校验中...' : '校验'}</span>
            </button>
            <button className="submit-scheduler__submit-btn" disabled={!validationPassed} onClick={() => void handleSubmit()}>
              <Send size={14} />
              <span>提交</span>
            </button>
          </div>
        )}

        {(step === 'success' || step === 'error') && (
          <div className="submit-scheduler__footer">
            <button className="submit-scheduler__cancel-btn" onClick={close}>
              关闭
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default SingleScheduleDialog;
