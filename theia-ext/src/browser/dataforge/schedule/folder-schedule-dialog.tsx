import * as React from '@theia/core/shared/react';
import {
    DolphinSchedulerApi,
    DSProject,
    DSWorkflowGlobalParam,
    DSWorkflowTaskNode,
    ExecutionType,
    EXECUTION_TYPE_OPTIONS,
    FailureStrategy,
    GLOBAL_PARAM_DIRECT_OPTIONS,
    GLOBAL_PARAM_TYPE_OPTIONS,
    ReleaseState,
    WarningType
} from '../types/dolphinscheduler';
import {
    DeployEnv,
    DEFAULT_DEPLOY_ENV,
    EnvRadio,
    Field,
    RawResponse,
    ScheduleFile,
    ValidationBox,
    deriveFolderWorkflowName,
    formatSize,
    sanitizeDsName,
    useDsCatalog,
    withDeployEnvSuffix
} from './schedule-shared';
import { ResolvedDependency, parseDependencyHeader } from './workflow-dependencies';
import {
    ScheduleGraph,
    TaskNodePreview,
    UnresolvedDependency,
    buildScheduleGraph,
    buildSubmitResults,
    buildWorkflowPayload,
    collectValidationErrors,
    formatDsError
} from './workflow-builder';
import { parseFileHeader } from '../utils/fileHeader';
import { PROD_SCHEDULE_ROLE_DENIED_MESSAGE, SCHEDULE_ROLE_DENIED_MESSAGE } from '../utils/roleAccess';
import { JarReader, prepareSparkNode } from './spark-pipeline';
import { applyLineageToOthers, buildOpenLineageArgs } from './lineage';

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
    close: () => void;
}

type Step = 'config' | 'submitting' | 'done';

interface FileResult {
    relativePath: string;
    taskName: string;
    state: 'success' | 'failed';
    message: string;
}

/** 与 DS 名称规范一致的依赖匹配键 */
const depKey = (name: string): string => sanitizeDsName(name);

/**
 * 批量提交调度（文件夹右键）。
 *
 * 对齐原项目 `FolderSubmitScheduleModal` 的**可移植部分**：
 * 文件清单（递归扫描、不可提交项与原因）→ 工作流定义（项目/环境/名称/描述/执行类型/
 * 超时/全局参数/是否上线）→ 任务节点（按代码文件生成，代码头 @依赖 连边、跨项目依赖
 * 生成「前置依赖」DEPENDENT 节点）→ 校验（含生产库闸门、角色闸门）→ 创建或按名称更新
 * → 上线/触发 → 逐项结果与真实接口返回。
 *
 * 未移植且不伪造的能力：
 * - 画布式工作流编辑器（原 `WorkflowDefinitionEditor`，基于 x6 的 DAG 画布）；
 * - 画布上的任务节点参数编辑（本端以只读节点预览替代）。
 * Java/Scala 节点会在提交前编译、上传 JAR 并回填 mainJar/mainClass/appName。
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
    close
}) => {
    const catalog = useDsCatalog(api, projectName, projectCode);
    const {
        projects, selectedProjectCode, setSelectedProjectCode, matchedProject,
        workerGroups, workerGroup, setWorkerGroup,
        environments, environmentCode, setEnvironmentCode,
        datasources, datasourceId, setDatasourceId,
        loading, loadError
    } = catalog;

    const submittable = React.useMemo(() => files.filter(file => file.taskType), [files]);
    const blocked = React.useMemo(() => files.filter(file => !file.taskType), [files]);

    const [deployEnv, setDeployEnv] = React.useState<DeployEnv>(DEFAULT_DEPLOY_ENV);
    const [baseWorkflowName, setBaseWorkflowName] = React.useState(() => deriveFolderWorkflowName(folderPath, projectRoot));
    const [description, setDescription] = React.useState(() => {
        const relative = folderPath.startsWith(`${projectRoot}/`) ? folderPath.slice(projectRoot.length + 1) : folderPath;
        return `由文件夹 ${relative} 下的代码文件生成`;
    });
    const [executionType, setExecutionType] = React.useState<ExecutionType>(ExecutionType.PARALLEL);
    const [timeoutFlag, setTimeoutFlag] = React.useState(false);
    const [timeoutMinutes, setTimeoutMinutes] = React.useState(60);
    const [globalParams, setGlobalParams] = React.useState<DSWorkflowGlobalParam[]>([]);
    const [releaseAfterSave, setReleaseAfterSave] = React.useState(false);
    const [selectedPaths, setSelectedPaths] = React.useState<Set<string>>(() => new Set(submittable.map(file => file.path)));
    const [failureStrategy, setFailureStrategy] = React.useState<FailureStrategy>(FailureStrategy.END);
    const [warningType, setWarningType] = React.useState<WarningType>(WarningType.NONE);
    const [autoTrigger, setAutoTrigger] = React.useState(false);
    const [step, setStep] = React.useState<Step>('config');
    const [checked, setChecked] = React.useState(false);
    const [validating, setValidating] = React.useState(false);
    const [errors, setErrors] = React.useState<string[]>([]);
    const [statusText, setStatusText] = React.useState('');
    const [rawText, setRawText] = React.useState('');
    const [fileResults, setFileResults] = React.useState<FileResult[]>([]);
    const [workflowCodeResult, setWorkflowCodeResult] = React.useState<number | undefined>(undefined);
    const [preview, setPreview] = React.useState<TaskNodePreview[]>([]);
    const [unresolved, setUnresolved] = React.useState<UnresolvedDependency[]>([]);
    const [cycle, setCycle] = React.useState<string[] | null>(null);
    const [depScan, setDepScan] = React.useState(false);
    const [graphNodeCount, setGraphNodeCount] = React.useState(0);

    const workflowName = React.useMemo(() => withDeployEnvSuffix(baseWorkflowName, deployEnv), [baseWorkflowName, deployEnv]);
    const selectedFiles = React.useMemo(() => submittable.filter(file => selectedPaths.has(file.path)), [submittable, selectedPaths]);
    const needDatasource = selectedFiles.some(file => file.taskType === 'SQL');
    const projectLabel = (matchedProject?.name || projectName || '').trim();
    const envLocked = !canSubmitProd;

    React.useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' && step !== 'submitting') {
                close();
            }
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, [close, step]);

    const invalidate = (): void => {
        setChecked(false);
        setErrors([]);
        setPreview([]);
        setUnresolved([]);
        setCycle(null);
        setGraphNodeCount(0);
    };

    const toggleFile = (path: string): void => {
        const next = new Set(selectedPaths);
        if (next.has(path)) {
            next.delete(path);
        } else {
            next.add(path);
        }
        setSelectedPaths(next);
        invalidate();
    };

    // ---------- 全局参数 ----------
    const addGlobalParam = (): void => {
        setGlobalParams(prev => [...prev, { key: '', direct: 'IN', type: 'VARCHAR', value: '' }]);
        invalidate();
    };
    const updateGlobalParam = (index: number, patch: Partial<DSWorkflowGlobalParam>): void => {
        setGlobalParams(prev => prev.map((item, idx) => idx === index ? { ...item, ...patch } : item));
        invalidate();
    };
    const removeGlobalParam = (index: number): void => {
        setGlobalParams(prev => prev.filter((_, idx) => idx !== index));
        invalidate();
    };

    // ---------- 生成任务节点 / 依赖图 ----------
    /** 扫描调度项目中已有任务，建立「任务名 → 任务引用」索引（供跨项目/跨文件夹依赖解析） */
    const buildTaskIndex = async (scanProjectCodes: Set<number>): Promise<Map<string, ResolvedDependency>> => {
        const byName = new Map<string, ResolvedDependency>();
        if (!api) {
            return byName;
        }
        let scannedDefinitions = 0;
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
                        if (scannedDefinitions >= 200) {
                            break;
                        }
                        scannedDefinitions += 1;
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
                // 项目扫描失败时按未解析处理，界面会列出
            }
        }
        return byName;
    };

    /** 一次性读取所有勾选文件；单个读取失败不阻塞其他文件，错误原样汇总 */
    const readSelectedContents = async (): Promise<{ contents: Map<string, string>; errors: string[] }> => {
        const contents = new Map<string, string>();
        const errors: string[] = [];
        for (const file of selectedFiles) {
            try {
                contents.set(file.path, await readFile(file.path));
            } catch (err) {
                errors.push(`${file.relativePath} 读取失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        return { contents, errors };
    };

    /** 跨项目依赖要先知道扫哪些调度项目：从代码头 @依赖 里提取外部项目名 */
    const externalProjectNames = (contents: Map<string, string>): Set<string> => {
        const names = new Set<string>();
        const currentName = (matchedProject?.name || projectName || '').trim().toLowerCase();
        for (const file of selectedFiles) {
            const header = parseFileHeader(contents.get(file.path) ?? '');
            for (const dep of parseDependencyHeader(header?.dependency)) {
                if (!dep.projectCode) {
                    continue;
                }
                const same = dep.projectCode.toLowerCase() === currentName
                    || (!!projectCode && dep.projectCode === projectCode);
                if (!same) {
                    names.add(dep.projectCode);
                }
            }
        }
        return names;
    };

    const buildGraph = async (contents: Map<string, string>): Promise<ScheduleGraph> => {
        const datasource = datasources.find(ds => ds.id === datasourceId);
        const projectByToken = (token: string): DSProject | undefined =>
            projects.find(project => project.name === token)
            || projects.find(project => project.name.toLowerCase() === token.toLowerCase());
        const externalTokens = externalProjectNames(contents);
        const scanCodes = new Set<number>();
        if (externalTokens.size > 0 && matchedProject) {
            scanCodes.add(matchedProject.code);
        }
        for (const token of externalTokens) {
            const hit = projectByToken(token);
            if (hit) {
                scanCodes.add(hit.code);
            }
        }

        let index = new Map<string, ResolvedDependency>();
        if (api && scanCodes.size > 0) {
            setDepScan(true);
            try {
                index = await buildTaskIndex(scanCodes);
            } finally {
                setDepScan(false);
            }
        }

        return buildScheduleGraph({
            selectedFiles,
            contents,
            datasource,
            workerGroup: workerGroup || 'default',
            environmentCode,
            description,
            projectName: matchedProject?.name || projectName,
            projectCode,
            externalResolver: api && externalTokens.size > 0
                ? { resolve: async dep => index.get(depKey(dep.taskName)) }
                : undefined
        });
    };

    // ---------- 校验 ----------
    const validate = async (): Promise<boolean> => {
        const { contents, errors: readErrors } = await readSelectedContents();
        const next = readErrors.concat(collectValidationErrors({
            canSubmitSchedule,
            canSubmitProd,
            deployEnv,
            configError,
            hasApi: !!api,
            submittableCount: submittable.length,
            selectedFiles,
            loading,
            selectedProjectCode,
            baseWorkflowName,
            workflowName,
            timeoutFlag,
            timeoutMinutes,
            globalParams,
            needDatasource,
            datasourceCount: datasources.length,
            datasourceId,
            contents
        }));

        if (next.length === 0 && api) {
            try {
                const graph = await buildGraph(contents);
                setPreview(graph.preview);
                setUnresolved(graph.unresolved);
                setCycle(graph.cycle);
                setGraphNodeCount(graph.nodes.length);
                if (graph.cycle) {
                    next.push(`代码头声明的依赖存在环：${graph.cycle.join(' → ')}，无法提交`);
                }
            } catch (err) {
                next.push(`生成任务节点失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }

        setErrors(next);
        setChecked(true);
        return next.length === 0;
    };

    // ---------- 提交 ----------
    const handleSubmit = async (): Promise<void> => {
        if (!api || !matchedProject) {
            return;
        }
        if (!canSubmitSchedule) {
            setStatusText(SCHEDULE_ROLE_DENIED_MESSAGE);
            setStep('done');
            return;
        }
        if (deployEnv === 'prod' && !canSubmitProd) {
            setStatusText(PROD_SCHEDULE_ROLE_DENIED_MESSAGE);
            setStep('done');
            return;
        }
        setStep('submitting');
        setStatusText(`正在提交 ${selectedFiles.length} 个文件到调度系统…`);
        setRawText('');
        setFileResults([]);
        setWorkflowCodeResult(undefined);
        try {
            const { contents } = await readSelectedContents();
            const graph = await buildGraph(contents);
            setPreview(graph.preview);
            setUnresolved(graph.unresolved);
            setCycle(graph.cycle);
            setGraphNodeCount(graph.nodes.length);
            if (graph.cycle) {
                setStatusText(`提交失败：依赖关系存在环（${graph.cycle.join(' → ')}）`);
                setStep('done');
                return;
            }
            if (graph.nodes.length === 0) {
                throw new Error('没有生成任何任务节点');
            }

            const lines: string[] = [];

            // Java/Scala → 编译 → 上传 JAR → 回填 mainJar/mainClass/appName
            const fileByTaskName = new Map<string, ScheduleFile>();
            selectedFiles.forEach(file => {
                const taskName = graph.taskNameByPath.get(file.path);
                if (taskName) {
                    fileByTaskName.set(taskName, file);
                }
            });
            const preparedNodes: DSWorkflowTaskNode[] = [];
            const compileErrors: string[] = [];
            for (const node of graph.nodes) {
                const file = fileByTaskName.get(node.name);
                if ((node.taskType !== 'SPARK' && node.taskType !== 'FLINK') || !file) {
                    preparedNodes.push(node);
                    continue;
                }
                const prepared = await prepareSparkNode({
                    api,
                    readJarBytes,
                    node,
                    file,
                    content: contents.get(file.path) ?? '',
                    projectCode,
                    projectRoot,
                    workflowName
                });
                lines.push(...prepared.logs);
                if (prepared.errors.length > 0) {
                    compileErrors.push(...prepared.errors);
                } else {
                    preparedNodes.push(prepared.node);
                }
            }
            if (compileErrors.length > 0) {
                const message = compileErrors[0];
                setFileResults(buildSubmitResults(selectedFiles, 'failed', message, graph.taskNameByRelativePath));
                setRawText([message, ...compileErrors.slice(1), '', ...lines].join('\n'));
                setStatusText(`提交失败：${message}`);
                setStep('done');
                onLog('ERROR', `[schedule] 编译/上传失败，未提交工作流：${compileErrors.join('；')}`);
                return;
            }

            // 生产环境：SPARK 节点注入 OpenLineage 参数（与原项目同一闸门与参数格式）
            let finalNodes = preparedNodes;
            if (deployEnv === 'prod') {
                let injected = 0;
                finalNodes = preparedNodes.map(node => {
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
                    lines.push(`已为 ${injected} 个 SPARK 节点注入 OpenLineage 参数（生产环境）`);
                }
            }
            const finalGraph = { ...graph, nodes: finalNodes };

            const payload = buildWorkflowPayload({
                name: workflowName,
                description,
                executionType,
                timeoutFlag,
                timeoutMinutes,
                globalParams,
                graph: finalGraph
            });

            // 按名称查重：存在则更新，不存在则创建（与原项目保存口径一致）
            const listRes = await api.workflowDefinition.list(matchedProject.code, { pageNo: 1, pageSize: 100, searchVal: workflowName });
            lines.push(`工作流查询响应：${JSON.stringify(listRes)}`);
            const existing = listRes.code === 0
                ? (listRes.data?.totalList ?? []).find(item => item.name === workflowName)
                : undefined;

            let targetCode: number | undefined;
            if (existing) {
                const updateRes = await api.workflowDefinition.update(matchedProject.code, existing.code, { ...payload, release: releaseAfterSave });
                lines.push(`更新工作流响应：${JSON.stringify(updateRes)}`);
                if (updateRes.code !== 0) {
                    throw new Error(`更新工作流失败：${formatDsError(updateRes)}`);
                }
                targetCode = existing.code;
            } else {
                const createRes = await api.workflowDefinition.createWithTasks(matchedProject.code, payload);
                lines.push(`创建工作流响应：${JSON.stringify(createRes)}`);
                if (createRes.code !== 0) {
                    const message = formatDsError(createRes);
                    setFileResults(buildSubmitResults(
                        selectedFiles,
                        'failed',
                        `工作流创建失败：${message}`,
                        graph.taskNameByRelativePath
                    ));
                    setRawText(lines.join('\n'));
                    setStatusText(`提交失败：${message}`);
                    setStep('done');
                    onLog('ERROR', `[schedule] 批量提交 ${workflowName} 失败：${message}`);
                    return;
                }
                const afterRes = await api.workflowDefinition.list(matchedProject.code, { pageNo: 1, pageSize: 100, searchVal: workflowName });
                lines.push(`工作流回查响应：${JSON.stringify(afterRes)}`);
                targetCode = (afterRes.data?.totalList ?? []).find(item => item.name === workflowName)?.code
                    ?? afterRes.data?.totalList?.[0]?.code;
                if (releaseAfterSave && targetCode !== undefined) {
                    const releaseRes = await api.workflowDefinition.release(matchedProject.code, targetCode, ReleaseState.ONLINE);
                    lines.push(`上线响应：${JSON.stringify(releaseRes)}`);
                    if (releaseRes.code !== 0) {
                        throw new Error(`工作流已创建，但上线失败：${formatDsError(releaseRes)}`);
                    }
                }
            }

            if (autoTrigger && targetCode !== undefined) {
                const triggerRes = await api.workflowDefinition.trigger(matchedProject.code, {
                    processDefinitionCode: targetCode,
                    failureStrategy,
                    warningType,
                    workerGroup: workerGroup || 'default',
                    environmentCode: environmentCode >= 0 ? environmentCode : undefined
                });
                lines.push(`触发响应：${JSON.stringify(triggerRes)}`);
                if (triggerRes.code === 0 && Array.isArray(triggerRes.data) && triggerRes.data.length > 0) {
                    lines.push(`实例 ID：${triggerRes.data.join(', ')}`);
                } else if (triggerRes.code !== 0) {
                    lines.push(`触发失败：${formatDsError(triggerRes)}`);
                }
            } else if (autoTrigger) {
                lines.push('未查询到刚提交的工作流 code，跳过立即执行');
            }

            lines.push('');
            lines.push(`工作流：${workflowName}（code=${targetCode ?? '未知'}，${existing ? '已更新' : '已创建'}）`);
            lines.push(`任务节点（${graph.nodes.length}）：${graph.nodes.map(node => `${node.name}[${node.taskType}]`).join('、')}`);
            if (releaseAfterSave) {
                lines.push(`上线：${existing ? '随更新提交（release=true）' : '创建后已调用 release 接口'}`);
            }
            if (graph.unresolved.length > 0) {
                lines.push(`未解析依赖（未建立）：${graph.unresolved.map(item => `${item.label}（被 ${item.from} 依赖，${item.reason}）`).join('；')}`);
            }
            setWorkflowCodeResult(targetCode);
            setFileResults(buildSubmitResults(
                selectedFiles,
                'success',
                `已加入工作流 ${workflowName}（code=${targetCode ?? '未知'}）`,
                graph.taskNameByRelativePath
            ));
            setRawText(lines.join('\n'));
            setStatusText(`提交成功：${selectedFiles.length} 个文件已加入工作流`);
            setStep('done');
            onLog('OK', `[schedule] 批量已提交工作流 ${workflowName}（code=${targetCode ?? '未知'}），节点 ${graph.nodes.length} 个`);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            setFileResults(buildSubmitResults(selectedFiles, 'failed', message));
            setStatusText(`提交失败：${message}`);
            setStep('done');
            onLog('ERROR', `[schedule] 批量提交失败：${message}`);
            setRawText(prev => prev ? `${prev}\n提交异常：${message}` : `提交异常：${message}`);
        }
    };

    const headerTitle = folderPath.replace(`${projectRoot}/`, '') || folderPath.split('/').pop() || folderPath;

    return (
        <div className='df-modal-overlay' onMouseDown={() => { if (step !== 'submitting') { close(); } }}>
            <div className='df-modal df-sched-dialog df-sched-dialog--folder' onMouseDown={event => event.stopPropagation()}>
                <div className='df-modal__header'>
                    <div className='df-sched__header-main'>
                        <h3>提交调度</h3>
                        <div className='df-sched__subtitle' title={folderPath}>
                            {projectLabel ? `${projectLabel} ` : ''}工作流名称：{workflowName}
                        </div>
                        <div className='df-sched__header-meta'>
                            <span>{selectedFiles.length}/{submittable.length} 个可提交文件</span>
                            <span>{graphNodeCount > 0 ? graphNodeCount : submittable.length} 个任务节点</span>
                            {blocked.length > 0 && <span>{blocked.length} 个不可提交</span>}
                            <EnvRadio
                                value={deployEnv}
                                onChange={env => { setDeployEnv(env); invalidate(); }}
                                disabledValues={envLocked ? ['prod'] : []}
                            />
                        </div>
                    </div>
                    <button className='df-modal__close' onClick={close} disabled={step === 'submitting'}>×</button>
                </div>

                <div className='df-modal__body df-modal__body--scroll'>
                    {(configError || loadError) && <div className='df-form__error'>{configError ?? loadError}</div>}
                    {!canSubmitSchedule && <div className='df-form__error'>{SCHEDULE_ROLE_DENIED_MESSAGE}</div>}
                    {envLocked && deployEnv === 'prod' && <div className='df-form__error'>{PROD_SCHEDULE_ROLE_DENIED_MESSAGE}</div>}

                    {step === 'config' && (
                        <>
                            <ValidationBox errors={errors} checked={checked} />

                            <div className='df-sched__section'>
                                <div className='df-sched__section-title'>
                                    文件清单（共 {files.length} 个代码文件{truncated ? '，已截断' : ''}）
                                </div>
                                <p className='df-form__hint'>
                                    递归扫描该文件夹及其子目录（跳过 . 开头目录、node_modules/target/build 与 python 虚拟环境内部目录）。
                                    只有 sqls/、python/、spark-app/、flink-app/ 下且路径包含 ods/dwd/dws/dim/ads 分层目录的文件才可提交；
                                    其余文件列在下方不可提交清单并给出原因。Java/Scala 提交前会编译并上传 JAR（spark-app/flink-app 各自独立 Maven 工程）。
                                    节点间依赖取自各文件代码头的 @依赖：同文件夹内直接连边，跨项目依赖会在调度系统中查找对应任务并生成「前置依赖」节点。
                                </p>
                                <div className='df-sched__list'>
                                    {submittable.map(file => (
                                        <label key={file.path} className='df-sched__list-item'>
                                            <input
                                                type='checkbox'
                                                checked={selectedPaths.has(file.path)}
                                                onChange={() => toggleFile(file.path)}
                                            />
                                            <code>{file.relativePath}</code>
                                            <span className='df-sched__list-size'>{formatSize(file.size)}</span>
                                            <span className='df-sched__badge'>{file.taskType}</span>
                                        </label>
                                    ))}
                                    {submittable.length === 0 && <span className='df-sched__list-item df-sched__list-item--disabled'>没有可提交的 .sql / .py / .sh / .bash 文件</span>}
                                </div>
                            </div>

                            {blocked.length > 0 && (
                                <div className='df-sched__section'>
                                    <div className='df-sched__section-title'>不可提交（{blocked.length}）</div>
                                    <div className='df-sched__list'>
                                        {blocked.map(file => (
                                            <span key={file.path} className='df-sched__list-item df-sched__list-item--disabled'>
                                                <code>{file.relativePath}</code>
                                                <span className='df-sched__badge'>{file.reason ?? '不支持'}</span>
                                            </span>
                                        ))}
                                    </div>
                                </div>
                            )}

                            <div className='df-sched__section'>
                                <div className='df-sched__section-title'>工作流定义</div>
                                <Field label='调度项目' required hint={matchedProject ? `已匹配调度项目「${matchedProject.name}」（code=${matchedProject.code}）` : undefined}>
                                    <select
                                        className='df-form__input'
                                        value={selectedProjectCode ?? ''}
                                        onChange={event => { setSelectedProjectCode(event.target.value ? Number(event.target.value) : undefined); invalidate(); }}
                                        disabled={loading || projects.length === 0}
                                    >
                                        {projects.length === 0 && <option value=''>（无可选项目）</option>}
                                        {projects.map(project => (
                                            <option key={project.code} value={project.code}>{project.name}（code={project.code}）</option>
                                        ))}
                                    </select>
                                </Field>
                                <Field label='环境' hint='环境作为工作流名称后缀，不同环境互不影响；生产环境会额外校验库名必须以 _prod 结尾'>
                                    <EnvRadio
                                        value={deployEnv}
                                        onChange={env => { setDeployEnv(env); invalidate(); }}
                                        disabledValues={envLocked ? ['prod'] : []}
                                    />
                                </Field>
                                <Field label='工作流名称' required hint={`提交名称：${workflowName}`}>
                                    <input
                                        className='df-form__input'
                                        value={baseWorkflowName}
                                        onChange={event => { setBaseWorkflowName(event.target.value); invalidate(); }}
                                        placeholder='由文件夹路径自动生成'
                                    />
                                </Field>
                                <Field label='描述'>
                                    <input
                                        className='df-form__input'
                                        value={description}
                                        onChange={event => { setDescription(event.target.value); invalidate(); }}
                                        placeholder='工作流描述（可选）'
                                    />
                                </Field>
                                <div className='df-sched__row'>
                                    <Field label='执行类型'>
                                        <select
                                            className='df-form__input'
                                            value={executionType}
                                            onChange={event => { setExecutionType(Number(event.target.value) as ExecutionType); invalidate(); }}
                                        >
                                            {EXECUTION_TYPE_OPTIONS.map(option => (
                                                <option key={option.value} value={option.value}>{option.label}</option>
                                            ))}
                                        </select>
                                    </Field>
                                    <Field label='超时告警'>
                                        <div className='df-sched__inline'>
                                            <label className='df-sched__checkbox'>
                                                <input type='checkbox' checked={timeoutFlag} onChange={event => { setTimeoutFlag(event.target.checked); invalidate(); }} />
                                                启用
                                            </label>
                                            <input
                                                className='df-form__input df-sched__timeout'
                                                type='number'
                                                min={1}
                                                value={timeoutMinutes}
                                                disabled={!timeoutFlag}
                                                onChange={event => { setTimeoutMinutes(Number(event.target.value) || 0); invalidate(); }}
                                            />
                                            <span className='df-form__hint'>分钟</span>
                                        </div>
                                    </Field>
                                </div>
                                <Field label='全局参数'>
                                    <div className='df-sched__global-params'>
                                        {globalParams.map((param, index) => (
                                            <div key={index} className='df-sched__global-param'>
                                                <input
                                                    className='df-form__input'
                                                    value={param.key}
                                                    placeholder='参数名'
                                                    onChange={event => updateGlobalParam(index, { key: event.target.value })}
                                                />
                                                <select
                                                    className='df-form__input'
                                                    value={param.direct}
                                                    onChange={event => updateGlobalParam(index, { direct: event.target.value as DSWorkflowGlobalParam['direct'] })}
                                                >
                                                    {GLOBAL_PARAM_DIRECT_OPTIONS.map(option => (
                                                        <option key={option.value} value={option.value}>{option.label}</option>
                                                    ))}
                                                </select>
                                                <select
                                                    className='df-form__input'
                                                    value={param.type}
                                                    onChange={event => updateGlobalParam(index, { type: event.target.value as DSWorkflowGlobalParam['type'] })}
                                                >
                                                    {GLOBAL_PARAM_TYPE_OPTIONS.map(option => (
                                                        <option key={option.value} value={option.value}>{option.label}</option>
                                                    ))}
                                                </select>
                                                <input
                                                    className='df-form__input'
                                                    value={param.value}
                                                    placeholder='参数值'
                                                    onChange={event => updateGlobalParam(index, { value: event.target.value })}
                                                />
                                                <button className='df-modal__btn' onClick={() => removeGlobalParam(index)}>删除</button>
                                            </div>
                                        ))}
                                        <button className='df-modal__btn' onClick={addGlobalParam}>添加参数</button>
                                    </div>
                                </Field>
                                <label className='df-sched__checkbox'>
                                    <input type='checkbox' checked={releaseAfterSave} onChange={event => { setReleaseAfterSave(event.target.checked); invalidate(); }} />
                                    保存后自动上线（原项目「是否直接上线」）
                                </label>
                            </div>

                            <div className='df-sched__section'>
                                <div className='df-sched__section-title'>
                                    任务节点（只读预览，本端未移植画布式工作流编辑器）
                                </div>
                                <p className='df-form__hint'>
                                    每个可提交文件生成一个任务节点；节点参数在提交时按代码头与文件正文生成，无法在此逐节点编辑。
                                </p>
                                {depScan && <div className='df-sched__status'>正在解析跨项目前置依赖…</div>}
                                {cycle && cycle.length > 0 && (
                                    <div className='df-form__error'>依赖存在环：{cycle.join(' → ')}，请修正代码头 @依赖 后再提交</div>
                                )}
                                {unresolved.length > 0 && (
                                    <div className='df-form__error'>
                                        以下前置依赖未解析（提交后不会建立）：
                                        {unresolved.slice(0, 5).map((item, index) => (
                                            <div key={index}>· {item.label}（被 {item.from} 依赖，{item.reason}）</div>
                                        ))}
                                        {unresolved.length > 5 && <div>等 {unresolved.length} 项</div>}
                                    </div>
                                )}
                                <div className='df-sched__result-list'>
                                    {preview.length === 0 && <span className='df-sched__list-item df-sched__list-item--disabled'>点击「校验」生成节点预览</span>}
                                    {preview.map(item => (
                                        <div key={item.relativePath} className='df-sched__result-item df-sched__result-item--preview'>
                                            <code>{item.relativePath}</code>
                                            <span className='df-sched__result-task'>{item.taskName}[{item.taskType}]</span>
                                            <span className='df-sched__result-msg'>
                                                {item.dependencies.length > 0 ? `前置：${item.dependencies.join('、')}` : '无前置依赖'}
                                                {item.unresolved.length > 0 ? `；未解析：${item.unresolved.join('、')}` : ''}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            </div>

                            <div className='df-sched__section'>
                                <div className='df-sched__section-title'>执行配置</div>
                                <Field label='Worker 分组'>
                                    <select className='df-form__input' value={workerGroup} onChange={event => setWorkerGroup(event.target.value)}>
                                        {(workerGroups.length > 0 ? workerGroups : ['default']).map(group => (
                                            <option key={group} value={group}>{group}</option>
                                        ))}
                                    </select>
                                </Field>
                                <Field label='执行环境'>
                                    <select className='df-form__input' value={environmentCode} onChange={event => setEnvironmentCode(Number(event.target.value))}>
                                        <option value={-1}>默认环境</option>
                                        {environments.map(env => (
                                            <option key={env.code} value={env.code}>{env.name}{env.description ? `（${env.description}）` : ''}</option>
                                        ))}
                                    </select>
                                </Field>
                                <Field label='失败策略'>
                                    <select className='df-form__input' value={failureStrategy} onChange={event => setFailureStrategy(event.target.value as FailureStrategy)}>
                                        <option value={FailureStrategy.END}>结束（END）</option>
                                        <option value={FailureStrategy.CONTINUE}>继续（CONTINUE）</option>
                                    </select>
                                </Field>
                                <Field label='告警类型'>
                                    <select className='df-form__input' value={warningType} onChange={event => setWarningType(event.target.value as WarningType)}>
                                        <option value={WarningType.NONE}>不告警（NONE）</option>
                                        <option value={WarningType.SUCCESS}>成功告警（SUCCESS）</option>
                                        <option value={WarningType.FAILURE}>失败告警（FAILURE）</option>
                                        <option value={WarningType.ALL}>全部告警（ALL）</option>
                                    </select>
                                </Field>
                                <label className='df-sched__checkbox'>
                                    <input type='checkbox' checked={autoTrigger} onChange={event => setAutoTrigger(event.target.checked)} />
                                    提交后立即执行一次（调用 workflowDefinition.trigger）
                                </label>
                                {needDatasource && (
                                    <Field label='数据源（勾选的 SQL 文件必填）' required hint='SQL 任务节点使用该数据源'>
                                        <select
                                            className='df-form__input'
                                            value={datasourceId ?? ''}
                                            onChange={event => { setDatasourceId(event.target.value ? Number(event.target.value) : undefined); invalidate(); }}
                                        >
                                            <option value=''>选择数据源…</option>
                                            {datasources.map(ds => (
                                                <option key={ds.id} value={ds.id}>{ds.name}（{ds.type}）</option>
                                            ))}
                                        </select>
                                    </Field>
                                )}
                            </div>

                            <div className='df-sched__section'>
                                <div className='df-sched__kv'>
                                    <span>项目根</span><code>{projectRoot}</code>
                                    <span>提交目标</span><code>{folderPath}</code>
                                </div>
                            </div>
                        </>
                    )}

                    {step === 'submitting' && (
                        <div className='df-sched__status'>{statusText}</div>
                    )}

                    {step === 'done' && (
                        <div className='df-sched__section'>
                            <div className={`df-sched__status ${fileResults.every(item => item.state === 'success') ? 'df-sched__status--ok' : 'df-sched__status--fail'}`}>
                                {statusText}
                            </div>
                            <div className='df-sched__section-title'>逐项结果</div>
                            <div className='df-sched__result-list'>
                                {fileResults.map(item => (
                                    <div key={item.relativePath} className={`df-sched__result-item df-sched__result-item--${item.state}`}>
                                        <code>{item.relativePath}</code>
                                        <span className='df-sched__result-task'>{item.taskName}</span>
                                        <span className='df-sched__result-state'>{item.state === 'success' ? '成功' : '失败'}</span>
                                        <span className='df-sched__result-msg'>{item.message}</span>
                                    </div>
                                ))}
                            </div>
                            {workflowCodeResult !== undefined && (
                                <div className='df-sched__kv'>
                                    <span>工作流 code</span><code>{String(workflowCodeResult)}</code>
                                </div>
                            )}
                            {rawText && (
                                <>
                                    <div className='df-sched__section-title'>接口原始返回</div>
                                    <RawResponse text={rawText} />
                                </>
                            )}
                        </div>
                    )}
                </div>

                <div className='df-modal__footer'>
                    {step === 'config' && (
                        <>
                            <button className='df-modal__btn' onClick={close}>取消</button>
                            <button
                                className='df-modal__btn'
                                disabled={validating}
                                onClick={() => {
                                    setValidating(true);
                                    void validate().finally(() => setValidating(false));
                                }}
                            >
                                {validating ? '校验中…' : '校验'}
                            </button>
                            <button
                                className='df-modal__btn df-modal__btn--primary'
                                disabled={!checked || errors.length > 0 || validating || !canSubmitSchedule || (deployEnv === 'prod' && !canSubmitProd)}
                                onClick={() => void handleSubmit()}
                            >
                                提交
                            </button>
                        </>
                    )}
                    {step !== 'config' && (
                        <>
                            {step === 'done' && fileResults.some(item => item.state === 'failed') && (
                                <button className='df-modal__btn' onClick={() => { setStep('config'); setChecked(false); setErrors([]); }}>
                                    重试
                                </button>
                            )}
                            <button className='df-modal__btn' onClick={close}>关闭</button>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
};

