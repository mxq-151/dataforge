import * as React from '@theia/core/shared/react';
import {
    DolphinSchedulerApi,
    DSDataSource,
    DSEnvironment,
    DSProject,
    DSTaskType,
    DSTaskCategory,
    TASK_CATEGORIES,
    TASK_TYPE_LABELS
} from '../types/dolphinscheduler';
import {
    ScheduleFile,
    sanitizeDsName,
    stripFileHeader,
    detectSqlType,
    formatSize,
    deriveSingleWorkflowName,
    deriveSingleTaskName,
    deriveFolderWorkflowName,
    TaskNodeOptions,
    buildTaskNode,
    chainEdges
} from './task-node';

export {
    ScheduleFile,
    sanitizeDsName,
    stripFileHeader,
    detectSqlType,
    formatSize,
    deriveSingleWorkflowName,
    deriveSingleTaskName,
    deriveFolderWorkflowName,
    TaskNodeOptions,
    buildTaskNode,
    chainEdges
} from './task-node';

/** 部署环境：作为工作流名称后缀，不同环境互不影响（对齐原项目 DeployEnvRadio） */
export type DeployEnv = 'prod' | 'gray' | 'test';

export const DEFAULT_DEPLOY_ENV: DeployEnv = 'test';

export const DEPLOY_ENV_OPTIONS: { value: DeployEnv; label: string; hint: string }[] = [
    { value: 'prod', label: '生产', hint: '以 _prod 结尾' },
    { value: 'gray', label: '灰度', hint: '以 _gray 结尾' },
    { value: 'test', label: '测试', hint: '以 _test 结尾' }
];

export const withDeployEnvSuffix = (base: string, env: DeployEnv): string => {
    const cleaned = (base || '').trim().replace(/[\\/]+$/, '').replace(/_+$/, '');
    return cleaned ? `${cleaned}_${env}` : env;
};

/** 任务类型展示：`[分类] 名称` */
export function taskTypeLabel(taskType: DSTaskType): string {
    const category: DSTaskCategory | undefined = TASK_CATEGORIES.find(c => c.tasks.includes(taskType));
    const name = TASK_TYPE_LABELS[taskType] ?? taskType;
    return category ? `[${category.label}] ${name}` : name;
}

export interface DsCatalog {
    projects: DSProject[];
    selectedProjectCode: number | undefined;
    setSelectedProjectCode: (code: number | undefined) => void;
    matchedProject: DSProject | undefined;
    workerGroups: string[];
    workerGroup: string;
    setWorkerGroup: (group: string) => void;
    environments: DSEnvironment[];
    environmentCode: number;
    setEnvironmentCode: (code: number) => void;
    datasources: DSDataSource[];
    datasourceId: number | undefined;
    setDatasourceId: (id: number | undefined) => void;
    loading: boolean;
    loadError: string | undefined;
}

/** 加载 DS 项目 / worker 组 / 执行环境 / 数据源（两个弹窗共用同一份取数逻辑） */
export function useDsCatalog(
    api: DolphinSchedulerApi | null,
    projectName: string | undefined,
    projectCode: string | undefined
): DsCatalog {
    const [projects, setProjects] = React.useState<DSProject[]>([]);
    const [selectedProjectCode, setSelectedProjectCode] = React.useState<number | undefined>(undefined);
    const [workerGroups, setWorkerGroups] = React.useState<string[]>([]);
    const [workerGroup, setWorkerGroup] = React.useState('default');
    const [environments, setEnvironments] = React.useState<DSEnvironment[]>([]);
    const [environmentCode, setEnvironmentCode] = React.useState(-1);
    const [datasources, setDatasources] = React.useState<DSDataSource[]>([]);
    const [datasourceId, setDatasourceId] = React.useState<number | undefined>(undefined);
    const [loading, setLoading] = React.useState(false);
    const [loadError, setLoadError] = React.useState<string | undefined>(undefined);

    React.useEffect(() => {
        if (!api) {
            return;
        }
        let alive = true;
        setLoading(true);
        setLoadError(undefined);
        api.project.list({ pageNo: 1, pageSize: 100 })
            .then(res => {
                if (!alive) {
                    return;
                }
                if (res.code !== 0) {
                    setLoadError(`获取 DolphinScheduler 项目失败：code=${res.code}，msg=${res.msg || '(空)'}`);
                    return;
                }
                const list = res.data?.totalList ?? [];
                setProjects(list);
                if (list.length === 0) {
                    setLoadError('DolphinScheduler 中没有任何项目，请先在调度系统中创建项目');
                    return;
                }
                const matcher = (projectCode || projectName || '').toLowerCase();
                const matched = matcher
                    ? list.find(p => p.name.toLowerCase().includes(matcher) || matcher.includes(p.name.toLowerCase()))
                    : undefined;
                setSelectedProjectCode((matched ?? list[0]).code);
            })
            .catch(err => {
                if (alive) {
                    setLoadError(`获取 DolphinScheduler 项目失败：${err instanceof Error ? err.message : String(err)}`);
                }
            })
            .finally(() => { if (alive) { setLoading(false); } });
        return () => { alive = false; };
    }, [api, projectName, projectCode]);

    React.useEffect(() => {
        if (!api) {
            return;
        }
        let alive = true;
        api.datasource.list({ pageNo: 1, pageSize: 100 })
            .then(res => {
                if (alive && res.code === 0) {
                    setDatasources(res.data?.totalList ?? []);
                }
            })
            .catch(() => { /* 数据源取不到不阻断，提交时给出真实错误 */ });
        api.environment.list({ pageNo: 1, pageSize: 100 })
            .then(res => {
                if (alive && res.code === 0) {
                    setEnvironments(res.data?.totalList ?? []);
                }
            })
            .catch(() => { /* 执行环境列表失败保留「默认环境」 */ });
        return () => { alive = false; };
    }, [api]);

    React.useEffect(() => {
        if (!api || selectedProjectCode === undefined) {
            return;
        }
        let alive = true;
        api.workerGroup.list(selectedProjectCode, { pageNo: 1, pageSize: 100 })
            .then(res => {
                if (!alive || res.code !== 0) {
                    return;
                }
                const groups = (res.data?.totalList ?? []).map(g => g.workerGroup).filter(Boolean);
                setWorkerGroups(groups);
                if (groups.length > 0 && !groups.includes('default')) {
                    setWorkerGroup(groups[0]);
                }
            })
            .catch(() => { /* 保留 default，提交时由 DS 返回真实错误 */ });
        return () => { alive = false; };
    }, [api, selectedProjectCode]);

    const matchedProject = projects.find(p => p.code === selectedProjectCode);

    return {
        projects,
        selectedProjectCode,
        setSelectedProjectCode,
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
    };
}

/** 表单项外壳：标签 + 可选必填/说明 + 控件 */
export const Field: React.FC<{ label: string; required?: boolean; hint?: React.ReactNode; children: React.ReactNode }> = ({
    label,
    required,
    hint,
    children
}) => (
    <div className='df-sched__field'>
        <label className='df-form__label'>
            {label}
            {required && <span className='df-form__required'> *</span>}
        </label>
        {hint && <div className='df-form__hint'>{hint}</div>}
        {children}
    </div>
);

/** 环境单选（生产 / 灰度 / 测试），作为工作流名称后缀；disabledValues 用于角色准入置灰 */
export const EnvRadio: React.FC<{
    value: DeployEnv;
    onChange: (env: DeployEnv) => void;
    disabledValues?: DeployEnv[];
}> = ({ value, onChange, disabledValues = [] }) => (
    <div className='df-sched__env-radio'>
        {DEPLOY_ENV_OPTIONS.map(option => {
            const disabled = disabledValues.includes(option.value);
            return (
                <label
                    key={option.value}
                    className={`df-sched__env-option ${value === option.value ? 'df-sched__env-option--active' : ''} ${disabled ? 'df-sched__env-option--disabled' : ''}`}
                    title={disabled ? '当前角色无权提交该环境' : undefined}
                >
                    <input
                        type='radio'
                        name='df-sched-env'
                        checked={value === option.value}
                        disabled={disabled}
                        onChange={() => onChange(option.value)}
                    />
                    <span>{option.label}</span>
                    <span className='df-sched__env-hint'>{option.hint}</span>
                </label>
            );
        })}
    </div>
);

/** 校验结果区（两个弹窗共用外观，内容各自计算） */
export const ValidationBox: React.FC<{ errors: string[]; checked: boolean }> = ({ errors, checked }) => {
    if (!checked) {
        return null;
    }
    if (errors.length === 0) {
        return <div className='df-sched__validation df-sched__validation--pass'>校验通过，可以提交</div>;
    }
    return (
        <div className='df-sched__validation df-sched__validation--fail'>
            <div className='df-sched__validation-title'>校验未通过（{errors.length}）</div>
            {errors.map((message, index) => <div key={index} className='df-sched__validation-item'>· {message}</div>)}
        </div>
    );
};

/** 原始接口返回展示 */
export const RawResponse: React.FC<{ text: string }> = ({ text }) => (
    <pre className='df-sched__result'>{text}</pre>
);
