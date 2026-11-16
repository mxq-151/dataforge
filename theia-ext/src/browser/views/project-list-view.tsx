import * as React from '@theia/core/shared/react';
import { ProjectInfo, PROJECTS } from '../mock-data';
import { IconArrowRight, IconBranch, IconChart, IconClock, IconFolderOpen, IconLayers, IconPlus, IconRefresh, IconSearch, IconTrash } from '../icons';

export interface ProjectListViewProps {
    onSelect: (project: ProjectInfo) => void;
}

export const ProjectListView: React.FC<ProjectListViewProps> = ({ onSelect }) => {
    const [nameKeyword, setNameKeyword] = React.useState('');
    const [codeKeyword, setCodeKeyword] = React.useState('');
    const [query, setQuery] = React.useState({ name: '', code: '' });

    const projects = React.useMemo(
        () => PROJECTS.filter(p =>
            p.name.includes(query.name.trim()) && p.code.includes(query.code.trim())),
        [query]
    );

    const search = (): void => setQuery({ name: nameKeyword, code: codeKeyword });
    const reset = (): void => {
        setNameKeyword('');
        setCodeKeyword('');
        setQuery({ name: '', code: '' });
    };

    return (
        <div className='df-projects'>
            <div className='df-projects__hero'>
                <div className='df-projects__hero-icon'><IconLayers size={26} /></div>
                <div>
                    <h1 className='df-projects__title'>开发项目</h1>
                    <div className='df-projects__subtitle'>选择项目进入开发助手 · 共 {projects.length} 个可访问项目</div>
                </div>
                <div className='df-projects__hero-right'>
                    <span className='df-chip df-chip--accent'>mock 数据</span>
                    <span className='df-chip'>未连接后端</span>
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
                <button className='df-btn df-btn--primary' onClick={() => window.alert('演示环境：新增项目仅为占位交互')}>
                    <IconPlus size={14} />新增项目
                </button>
            </div>

            <div className='df-projects__content'>
                <div className='df-projects__grid'>
                    {projects.map(project => (
                        <div key={project.id} className='df-project-card' onClick={() => onSelect(project)}>
                            <div className='df-project-card__head'>
                                <div className='df-project-card__icon' style={{ background: `linear-gradient(135deg, ${project.accent}, ${project.accent}99)` }}>
                                    <IconFolderOpen size={20} />
                                </div>
                                <div className='df-project-card__title-box'>
                                    <div className='df-project-card__name'>{project.name}</div>
                                    <span className='df-project-card__code'>{project.code}</span>
                                </div>
                                <span className={`df-status df-status--${project.status}`}>
                                    {project.status === 'active' ? '开发中' : '已暂停'}
                                </span>
                            </div>

                            <div className='df-project-card__desc'>{project.description}</div>

                            <div className='df-project-card__meta'>
                                <span><IconBranch size={12} />{project.branch}</span>
                                <span><IconChart size={12} />{project.fileCount} 个文件</span>
                                <span><IconClock size={12} />{project.updatedAt}</span>
                            </div>

                            <div className='df-project-card__footer'>
                                <span className='df-project-card__owner'>负责人 · {project.owner}</span>
                                <span className='df-project-card__enter'>进入开发助手<IconArrowRight size={15} /></span>
                            </div>
                        </div>
                    ))}
                </div>

                {projects.length === 0 && (
                    <div className='df-projects__empty'>
                        <IconFolderOpen size={48} />
                        <span>没有匹配的项目</span>
                        <button className='df-btn' onClick={reset}>清空筛选</button>
                    </div>
                )}
            </div>

            <div className='df-projects__footer'>
                <span>数据来源：本地模拟（src/browser/mock-data.ts）</span>
                <span className='df-projects__footer-right'>
                    <IconTrash size={12} />演示不提供真实删除
                </span>
            </div>
        </div>
    );
};
