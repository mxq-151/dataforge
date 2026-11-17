import * as React from '@theia/core/shared/react';
import {
    DolphinSchedulerApi,
    ExecutionType,
    FailureStrategy,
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
    buildTaskNode,
    deriveSingleTaskName,
    deriveSingleWorkflowName,
    formatSize,
    stripFileHeader,
    taskTypeLabel,
    useDsCatalog,
    withDeployEnvSuffix
} from './schedule-shared';
import { prepareSparkNode } from './spark-pipeline';
import { applyLineageToOthers, buildOpenLineageArgs } from './lineage';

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
    readJarBytes: (jarPath: string) => Promise<Uint8Array>;
    /** 生产 SPARK 血缘注入用 */
    openlineageTransportUrl?: string;
    onLog: (level: 'INFO' | 'WARN' | 'ERROR' | 'OK', text: string) => void;
    close: () => void;
}

type Step = 'config' | 'submitting' | 'success' | 'error';

/**
 * 单任务提交调度（文件右键）。
 *
 * 与批量提交调度是两套独立弹窗：本弹窗只有一个文件，字段按原项目
 * `SubmitToSchedulerModal` 单文件口径组织——任务类型 / 数据源 / 目标项目（含环境后缀、
 * 自动生成的工作流名与任务名）/ 执行配置 / 校验 → 提交 → 结果。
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

    const [deployEnv, setDeployEnv] = React.useState<DeployEnv>(DEFAULT_DEPLOY_ENV);
    const [description, setDescription] = React.useState('');
    const [failureStrategy, setFailureStrategy] = React.useState<FailureStrategy>(FailureStrategy.END);
    const [warningType, setWarningType] = React.useState<WarningType>(WarningType.NONE);
    const [autoTrigger, setAutoTrigger] = React.useState(false);
    const [step, setStep] = React.useState<Step>('config');
    const [checked, setChecked] = React.useState(false);
    const [validating, setValidating] = React.useState(false);
    const [errors, setErrors] = React.useState<string[]>([]);
    const [content, setContent] = React.useState('');
    const [statusText, setStatusText] = React.useState('');
    const [statusOk, setStatusOk] = React.useState(false);
    const [rawText, setRawText] = React.useState('');
    const [resultSummary, setResultSummary] = React.useState<{ project: string; workflow: string } | undefined>(undefined);

    // 只读派生名称：工作流 = 相对目录 + 环境后缀；任务 = 文件名
    const baseWorkflowName = React.useMemo(() => deriveSingleWorkflowName(file), [file]);
    const workflowName = React.useMemo(() => withDeployEnvSuffix(baseWorkflowName, deployEnv), [baseWorkflowName, deployEnv]);
    const taskName = React.useMemo(() => deriveSingleTaskName(file), [file]);

    React.useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' && step !== 'submitting') {
                close();
            }
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, [close, step]);

    // 打开即读取文件正文：校验与提交都用它，失败时如实报错
    React.useEffect(() => {
        let alive = true;
        readFile(file.path)
            .then(text => { if (alive) { setContent(text); } })
            .catch(err => {
                if (alive) {
                    setContent('');
                    setStatusText(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
                }
            });
        return () => { alive = false; };
    }, [file.path, readFile]);

    const validate = async (): Promise<boolean> => {
        const next: string[] = [];
        if (configError) {
            next.push(configError);
        } else if (!api) {
            next.push('未配置 DolphinScheduler API 地址或 Token');
        }
        if (!file.taskType) {
            next.push(file.reason ?? '该文件类型暂不支持提交调度');
        }
        if (loading) {
            next.push('正在加载 DolphinScheduler 项目信息，请稍后再试');
        }
        if (!selectedProjectCode) {
            next.push('请选择目标调度项目');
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
        if (file.taskType === 'SQL') {
            if (datasources.length === 0) {
                next.push('调度系统中暂无数据源，SQL 任务需要先在 DolphinScheduler 数据源管理中创建数据源');
            } else if (!datasources.find(d => d.id === datasourceId)) {
                next.push('SQL 任务需要选择数据源');
            }
        }
        try {
            const text = content || await readFile(file.path);
            if (!text.trim()) {
                next.push('文件内容为空，无法生成任务节点');
            }
            if (file.taskType && !stripFileHeader(text)) {
                next.push('去除文件头 @xxx: 注释后没有可执行内容');
            }
        } catch (err) {
            next.push(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
        }
        setErrors(next);
        setChecked(true);
        return next.length === 0;
    };

    const handleSubmit = async (): Promise<void> => {
        if (!api) {
            return;
        }
        setStep('submitting');
        setStatusText('正在提交到调度系统…');
        setRawText('');
        try {
            const datasource = datasources.find(d => d.id === datasourceId);
            const body = content || await readFile(file.path);
            const node = buildTaskNode(file, body, 0, {
                datasource,
                workerGroup: workerGroup || 'default',
                environmentCode,
                description
            });
            const compileLogs: string[] = [];
            let finalNode = node;
            if (node.taskType === 'SPARK' || node.taskType === 'FLINK') {
                const prepared = await prepareSparkNode({
                    api,
                    readJarBytes,
                    node,
                    file,
                    content: body,
                    projectCode,
                    projectRoot,
                    workflowName
                });
                compileLogs.push(...prepared.logs);
                if (prepared.errors.length > 0) {
                    throw new Error(prepared.errors.join('；'));
                }
                finalNode = prepared.node;
                if (node.taskType === 'SPARK' && deployEnv === 'prod') {
                    const args = buildOpenLineageArgs({
                        env: deployEnv,
                        projectCode,
                        globalTransportUrl: openlineageTransportUrl
                    });
                    if (args.length > 0) {
                        finalNode = { ...finalNode, taskParams: applyLineageToOthers(finalNode.taskParams, args) };
                        compileLogs.push('已注入 OpenLineage 参数（生产环境）');
                    }
                }
            }
            const project = matchedProject;
            if (!project) {
                throw new Error('未找到目标调度项目');
            }
            const createRes = await api.workflowDefinition.createWithTasks(project.code, {
                name: workflowName,
                description,
                executionType: ExecutionType.PARALLEL,
                timeout: 0,
                globalParams: [],
                nodes: [finalNode],
                edges: []
            });
            const lines: string[] = [...compileLogs, `创建工作流响应：${JSON.stringify(createRes)}`];
            if (createRes.code !== 0) {
                setRawText(lines.join('\n'));
                setStatusText(`提交失败：code=${createRes.code}，msg=${createRes.msg || '(空)'}`);
                setStatusOk(false);
                setStep('error');
                onLog('ERROR', `[schedule] 单任务提交 ${workflowName} 失败：code=${createRes.code}，msg=${createRes.msg || '(空)'}`);
                return;
            }

            let createdCode: number | undefined;
            try {
                const listRes = await api.workflowDefinition.list(project.code, { pageNo: 1, pageSize: 10, searchVal: workflowName });
                lines.push(`工作流查询响应：${JSON.stringify(listRes)}`);
                createdCode = listRes.data?.totalList?.find(item => item.name === workflowName)?.code
                    ?? listRes.data?.totalList?.[0]?.code;
            } catch (err) {
                lines.push(`工作流查询失败：${err instanceof Error ? err.message : String(err)}`);
            }

            if (autoTrigger && createdCode !== undefined) {
                const triggerRes = await api.workflowDefinition.trigger(project.code, {
                    processDefinitionCode: createdCode,
                    failureStrategy,
                    warningType,
                    workerGroup: workerGroup || 'default',
                    environmentCode: environmentCode >= 0 ? environmentCode : undefined
                });
                lines.push(`触发响应：${JSON.stringify(triggerRes)}`);
                if (triggerRes.code === 0 && Array.isArray(triggerRes.data) && triggerRes.data.length > 0) {
                    lines.push(`实例 ID：${triggerRes.data.join(', ')}`);
                } else if (triggerRes.code !== 0) {
                    lines.push(`触发失败：code=${triggerRes.code}，msg=${triggerRes.msg || '(空)'}`);
                }
            } else if (autoTrigger) {
                lines.push('未查询到刚创建的工作流 code，跳过立即执行');
            }

            lines.push('');
            lines.push(`工作流：${workflowName}（code=${createdCode ?? '未知'}）`);
            lines.push(`任务节点：${node.name}[${node.taskType}]`);
            setRawText(lines.join('\n'));
            setStatusText('提交成功');
            setStatusOk(true);
            setResultSummary({ project: project.name, workflow: workflowName });
            setStep('success');
            onLog('OK', `[schedule] 单任务已提交工作流 ${workflowName}（code=${createdCode ?? '未知'}），任务 ${node.name}`);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            setStatusText(message);
            setStatusOk(false);
            setStep('error');
            onLog('ERROR', `[schedule] 单任务提交失败：${message}`);
        }
    };

    const workflowEditingDisabled = step !== 'config';

    return (
        <div className='df-modal-overlay' onMouseDown={() => { if (step !== 'submitting') { close(); } }}>
            <div className='df-modal df-sched-dialog df-sched-dialog--single' onMouseDown={event => event.stopPropagation()}>
                <div className='df-modal__header'>
                    <h3>提交到调度系统</h3>
                    <button className='df-modal__close' onClick={close} disabled={step === 'submitting'}>×</button>
                </div>

                <div className='df-modal__body df-modal__body--scroll'>
                    {(configError || loadError) && <div className='df-form__error'>{configError ?? loadError}</div>}

                    {step === 'config' && (
                        <>
                            <ValidationBox errors={errors} checked={checked} />

                            {file.taskType === 'SQL' && (
                                <div className='df-sched__section'>
                                    <div className='df-sched__section-title'>数据源</div>
                                    <Field label='数据源' required hint='SQL 任务必须选择 DolphinScheduler 数据源'>
                                        <select
                                            className='df-form__input'
                                            value={datasourceId ?? ''}
                                            onChange={event => setDatasourceId(event.target.value ? Number(event.target.value) : undefined)}
                                        >
                                            <option value=''>选择数据源…</option>
                                            {datasources.map(ds => (
                                                <option key={ds.id} value={ds.id}>{ds.name}（{ds.type}）</option>
                                            ))}
                                        </select>
                                    </Field>
                                    {datasources.length === 0 && (
                                        <div className='df-form__hint'>暂无数据源，请先在调度系统数据源管理中创建数据源</div>
                                    )}
                                </div>
                            )}

                            <div className='df-sched__section'>
                                <div className='df-sched__section-title'>任务类型</div>
                                <input
                                    className='df-form__input'
                                    value={file.taskType ? taskTypeLabel(file.taskType) : '不支持'}
                                    readOnly
                                    disabled
                                />
                                <div className='df-form__hint'>
                                    {file.taskType
                                        ? `由文件扩展名 .${file.ext} 自动识别（推荐类型）`
                                        : (file.reason ?? '该文件类型暂不支持提交调度')}
                                </div>
                            </div>

                            <div className='df-sched__section'>
                                <div className='df-sched__section-title'>目标项目</div>
                                <Field label='调度项目' required hint={matchedProject
                                    ? `调度项目「${matchedProject.name}」已存在，提交后使用该调度项目`
                                    : `将与项目编码「${projectCode ?? projectName ?? ''}」同名匹配`}>
                                    <select
                                        className='df-form__input'
                                        value={selectedProjectCode ?? ''}
                                        onChange={event => setSelectedProjectCode(event.target.value ? Number(event.target.value) : undefined)}
                                        disabled={loading || projects.length === 0}
                                    >
                                        {projects.length === 0 && <option value=''>（无可选项目）</option>}
                                        {projects.map(project => (
                                            <option key={project.code} value={project.code}>{project.name}（code={project.code}）</option>
                                        ))}
                                    </select>
                                </Field>

                                <Field label='环境' hint='环境作为工作流名称后缀，不同环境互不影响'>
                                    <EnvRadio value={deployEnv} onChange={setDeployEnv} />
                                </Field>

                                <Field label='工作流名称' hint='由文件所在相对目录 + 环境后缀自动生成'>
                                    <input className='df-form__input' value={workflowName} readOnly disabled />
                                </Field>

                                <Field label='任务名称' hint='由文件名自动生成'>
                                    <input className='df-form__input' value={taskName} readOnly disabled />
                                </Field>

                                <Field label='任务描述'>
                                    <input
                                        className='df-form__input'
                                        value={description}
                                        onChange={event => setDescription(event.target.value)}
                                        placeholder='工作流描述（可选）'
                                        disabled={workflowEditingDisabled}
                                    />
                                </Field>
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
                            </div>

                            <div className='df-sched__section'>
                                <div className='df-sched__section-title'>将提交的文件</div>
                                <div className='df-sched__file'>
                                    {file.path}
                                    {'\n'}相对路径：{file.relativePath} · 类型：{file.ext || '(无扩展名)'} · 大小：{formatSize(file.size)}
                                </div>
                                <div className='df-sched__kv'>
                                    <span>项目根</span><code>{projectRoot}</code>
                                </div>
                            </div>
                        </>
                    )}

                    {step === 'submitting' && (
                        <div className='df-sched__status'>{statusText || '正在提交到调度系统…'}</div>
                    )}

                    {(step === 'success' || step === 'error') && (
                        <div className='df-sched__section'>
                            <div className={`df-sched__status ${statusOk ? 'df-sched__status--ok' : 'df-sched__status--fail'}`}>
                                {statusText}
                            </div>
                            {resultSummary && (
                                <div className='df-sched__kv'>
                                    <span>项目</span><code>{resultSummary.project}</code>
                                    <span>工作流</span><code>{resultSummary.workflow}</code>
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
                                disabled={!checked || errors.length > 0 || validating}
                                onClick={() => void handleSubmit()}
                            >
                                提交
                            </button>
                        </>
                    )}
                    {step !== 'config' && (
                        <>
                            {step === 'error' && (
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
