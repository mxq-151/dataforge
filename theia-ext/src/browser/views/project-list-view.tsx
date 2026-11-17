import * as React from '@theia/core/shared/react';
import { fetchProjectList, createProject, deleteProject, ProjectInfo as ApiProjectInfo, CreateProjectDTO } from '../dataforge/api/devProject';
import { useAuth } from '../dataforge/contexts/AuthContext';
import { hasPlatformAdminRole } from '../dataforge/utils/roleAccess';
import { validateName, validateCode } from '../dataforge/utils/validation';
import { IconArrowRight, IconBranch, IconChart, IconClock, IconFolderOpen, IconLayers, IconPlus, IconRefresh, IconSearch, IconTrash, IconClose } from '../icons';
import type { ProjectInfo } from '../mock-data';

export interface ProjectListViewProps {
    onSelect: (project: ProjectInfo) => void;
}

const ACCENTS = ['#0078d4', '#7b61ff', '#e2a03f', '#4ec9b0', '#d670d6', '#5b9bd5'];

function formatDate(value?: string): string {
    if (!value) return '';
    try {
        return new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
    } catch {
        return value;
    }
}

/** 后端项目记录 → 工作台使用的 ProjectInfo（补齐原 mock 字段，后续工作台迁移会收敛到真实字段） */
function toWorkbenchProject(project: ApiProjectInfo, index: number): ProjectInfo {
    return {
        id: String(project.id),
        name: project.projectName,
        code: project.projectCode,
        description: project.description ?? '',
        owner: (project as Record<string, unknown>).ownerName as string ?? '',
        updatedAt: (project as Record<string, unknown>).updateTime as string ?? '',
        branch: 'master',
        fileCount: Number((project as Record<string, unknown>).scriptCount ?? 0),
        status: Number((project as Record<string, unknown>).status ?? 1) === 1 ? 'active' : 'paused',
        accent: ACCENTS[index % ACCENTS.length]
    };
}

export const ProjectListView: React.FC<ProjectListViewProps> = ({ onSelect }) => {
    const { user } = useAuth();
    const canManage = hasPlatformAdminRole(user?.roles);

    const [projects, setProjects] = React.useState<ApiProjectInfo[]>([]);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState<string | null>(null);

    const [nameKeyword, setNameKeyword] = React.useState('');
    const [codeKeyword, setCodeKeyword] = React.useState('');

    const [createOpen, setCreateOpen] = React.useState(false);
    const [createForm, setCreateForm] = React.useState<CreateProjectDTO>({ projectName: '', projectCode: '', description: '', status: 1 });
    const [creating, setCreating] = React.useState(false);
    const [createError, setCreateError] = React.useState<string | null>(null);
    const [deleteId, setDeleteId] = React.useState<number | null>(null);
    const [deleting, setDeleting] = React.useState(false);
    const [actionError, setActionError] = React.useState<string | null>(null);

    const loadProjects = React.useCallback(async (name?: string, code?: string) => {
        setLoading(true);
        setError(null);
        try {
            const res = await fetchProjectList({
                current: 1,
                size: 100,
                projectName: name || '',
                projectCode: code || '',
            });
            if (res.code !== 200) throw new Error(res.message || '获取项目列表失败');
            setProjects(res.data?.records || []);
        } catch (e) {
            setError(e instanceof Error ? e.message : '获取项目列表失败');
        } finally {
            setLoading(false);
        }
    }, []);

    React.useEffect(() => {
        void loadProjects();
    }, [loadProjects]);

    const visibleProjects = React.useMemo(() => {
        if (user?.isSuperAdmin) return projects;
        if (!user?.projectCodes || user.projectCodes.length === 0) return [];
        return projects.filter(project =>
            user.projectCodes.some(pc => pc.projectCode === project.projectCode)
        );
    }, [projects, user?.isSuperAdmin, user?.projectCodes]);

    const search = (): void => { void loadProjects(nameKeyword, codeKeyword); };
    const reset = (): void => {
        setNameKeyword('');
        setCodeKeyword('');
        void loadProjects('', '');
    };

    const handleCreate = async (): Promise<void> => {
        const nameErr = validateName(createForm.projectName, '项目名称');
        if (nameErr) { setCreateError(nameErr); return; }
        const codeErr = validateCode(createForm.projectCode, '项目编码');
        if (codeErr) { setCreateError(codeErr); return; }
        setCreating(true);
        setCreateError(null);
        try {
            const res = await createProject(createForm);
            if (res.code !== 200) throw new Error(res.message || '创建项目失败');
            setCreateOpen(false);
            setCreateForm({ projectName: '', projectCode: '', description: '', status: 1 });
            await loadProjects(nameKeyword, codeKeyword);
        } catch (e) {
            setCreateError(e instanceof Error ? e.message : '创建项目失败');
        } finally {
            setCreating(false);
        }
    };

    const handleDelete = async (id: number): Promise<void> => {
        setDeleting(true);
        setActionError(null);
        try {
            const res = await deleteProject(id);
            if (res.code !== 200) throw new Error(res.message || '删除项目失败');
            setDeleteId(null);
            await loadProjects(nameKeyword, codeKeyword);
        } catch (e) {
            setActionError(e instanceof Error ? e.message : '删除项目失败');
        } finally {
            setDeleting(false);
        }
    };

    return (
        <div className='df-projects'>
            <div className='df-projects__hero'>
                <div className='df-projects__hero-icon'><IconLayers size={26} /></div>
                <div>
                    <h1 className='df-projects__title'>开发项目</h1>
                    <div className='df-projects__subtitle'>
                        选择项目进入开发助手 · 共 {visibleProjects.length} 个可访问项目
                    </div>
                </div>
                <div className='df-projects__hero-right'>
                    <span className='df-chip df-chip--accent'>{user ? '已登录' : '未登录'}</span>
                    <span className='df-chip'>{user?.realName || user?.username || '未知用户'}</span>
                </div>
            </div>

            <div className='df-projects__toolbar'>
                <div className='df-projects__search'>
                    <IconSearch size={15} />
                    <input
                        className='df-projects__search-input'
                        placeholder='项目名称'
                        value={nameKeyword}
                        onChange={e => setNameKeyword(e.target.value)}
                        onKeyDown={e => e.key === 'Enter' && search()}
                    />
                    <span className='df-projects__search-sep' />
                    <input
                        className='df-projects__search-input'
                        placeholder='项目编码'
                        value={codeKeyword}
                        onChange={e => setCodeKeyword(e.target.value)}
                        onKeyDown={e => e.key === 'Enter' && search()}
                    />
                </div>
                <button className='df-btn' onClick={search}><IconSearch size={14} />搜索</button>
                <button className='df-btn' onClick={reset}><IconRefresh size={14} />刷新</button>
                {canManage && (
                    <button
                        className='df-btn df-btn--primary'
                        onClick={() => {
                            setCreateError(null);
                            setCreateForm({ projectName: '', projectCode: '', description: '', status: 1 });
                            setCreateOpen(true);
                        }}
                    >
                        <IconPlus size={14} />新增项目
                    </button>
                )}
            </div>

            {actionError && (
                <div className='df-projects__banner'>
                    <span>{actionError}</span>
                    <button className='df-btn df-btn--ghost' onClick={() => setActionError(null)}>关闭</button>
                </div>
            )}

            <div className='df-projects__content'>
                {loading && <div className='df-projects__hint'>正在加载项目...</div>}

                {!loading && error && (
                    <div className='df-projects__error'>
                        <span>{error}</span>
                        <button className='df-btn' onClick={() => void loadProjects(nameKeyword, codeKeyword)}>重试</button>
                    </div>
                )}

                {!loading && !error && visibleProjects.length > 0 && (
                    <div className='df-projects__grid'>
                        {visibleProjects.map((project, index) => {
                            const view = toWorkbenchProject(project, index);
                            return (
                                <div key={project.id} className='df-project-card' onClick={() => onSelect(view)}>
                                    <div className='df-project-card__head'>
                                        <div className='df-project-card__icon' style={{ background: `linear-gradient(135deg, ${view.accent}, ${view.accent}99)` }}>
                                            <IconFolderOpen size={20} />
                                        </div>
                                        <div className='df-project-card__title-box'>
                                            <div className='df-project-card__name'>{project.projectName}</div>
                                            <span className='df-project-card__code'>{project.projectCode}</span>
                                        </div>
                                        <span className={`df-status df-status--${view.status}`}>
                                            {view.status === 'active' ? '开发中' : '已暂停'}
                                        </span>
                                        {canManage && (
                                            <button
                                                className='df-project-card__delete'
                                                title='删除项目'
                                                onClick={e => {
                                                    e.stopPropagation();
                                                    setActionError(null);
                                                    setDeleteId(project.id);
                                                }}
                                            >
                                                <IconTrash size={14} />
                                            </button>
                                        )}
                                    </div>

                                    <div className='df-project-card__desc'>{project.description || '暂无项目描述'}</div>

                                    <div className='df-project-card__meta'>
                                        <span><IconChart size={12} />{view.fileCount} 个脚本</span>
                                        <span><IconClock size={12} />更新于 {formatDate(project.updateTime || project.createTime) || '—'}</span>
                                    </div>

                                    <div className='df-project-card__footer'>
                                        <span className='df-project-card__owner'>负责人 · {(project as Record<string, unknown>).ownerName as string || '未指定'}</span>
                                        <span className='df-project-card__enter'>进入开发助手<IconArrowRight size={15} /></span>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}

                {!loading && !error && visibleProjects.length === 0 && (
                    <div className='df-projects__empty'>
                        <IconFolderOpen size={48} />
                        <span>{projects.length === 0 ? '暂无项目' : '没有匹配的项目'}</span>
                        {projects.length > 0 && <button className='df-btn' onClick={reset}>清空筛选</button>}
                    </div>
                )}
            </div>

            <div className='df-projects__footer'>
                <span>数据来源：/api/development/project/list</span>
                <span className='df-projects__footer-right'>
                    <IconBranch size={12} />{canManage ? '可管理项目' : '只读权限'}
                </span>
            </div>

            {createOpen && (
                <div className='df-modal-overlay' onClick={() => !creating && setCreateOpen(false)}>
                    <div className='df-modal' onClick={e => e.stopPropagation()}>
                        <div className='df-modal__header'>
                            <h3>新增项目</h3>
                            <button className='df-modal__close' onClick={() => setCreateOpen(false)}><IconClose size={16} /></button>
                        </div>
                        <div className='df-modal__body'>
                            <label className='df-form__label'>项目名称 <span className='df-form__required'>*</span></label>
                            <input
                                className='df-form__input'
                                placeholder='请输入项目名称'
                                value={createForm.projectName}
                                onChange={e => setCreateForm(prev => ({ ...prev, projectName: e.target.value }))}
                                autoFocus
                            />
                            <label className='df-form__label'>项目编码 <span className='df-form__required'>*</span></label>
                            <input
                                className='df-form__input'
                                placeholder='英文开头，支持字母、数字、下划线、中划线'
                                value={createForm.projectCode}
                                onChange={e => setCreateForm(prev => ({ ...prev, projectCode: e.target.value }))}
                            />
                            <label className='df-form__label'>项目描述</label>
                            <textarea
                                className='df-form__textarea'
                                placeholder='请输入项目描述（选填）'
                                rows={3}
                                value={createForm.description || ''}
                                onChange={e => setCreateForm(prev => ({ ...prev, description: e.target.value }))}
                            />
                            {createError && <div className='df-form__error'>{createError}</div>}
                        </div>
                        <div className='df-modal__footer'>
                            <button className='df-btn' onClick={() => setCreateOpen(false)} disabled={creating}>取消</button>
                            <button className='df-btn df-btn--primary' onClick={() => void handleCreate()} disabled={creating}>
                                {creating ? '创建中...' : '确认创建'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {deleteId !== null && (
                <div className='df-modal-overlay' onClick={() => !deleting && setDeleteId(null)}>
                    <div className='df-modal' onClick={e => e.stopPropagation()}>
                        <div className='df-modal__header'>
                            <h3>确认删除</h3>
                            <button className='df-modal__close' onClick={() => setDeleteId(null)}><IconClose size={16} /></button>
                        </div>
                        <div className='df-modal__body'>
                            <p className='df-form__hint'>确定要删除该项目吗？此操作不可撤销，项目下的所有脚本和配置将被永久删除。</p>
                        </div>
                        <div className='df-modal__footer'>
                            <button className='df-btn' onClick={() => setDeleteId(null)} disabled={deleting}>取消</button>
                            <button className='df-btn df-btn--danger' onClick={() => void handleDelete(deleteId)} disabled={deleting}>
                                {deleting ? '删除中...' : '确认删除'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};
