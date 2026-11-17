import * as React from '@theia/core/shared/react';
import {
    ProgramParamsVO,
    fetchProjectConfigByFilePath,
    saveProjectConfig
} from '../api/devProject';

export interface ConfigParamsDialogProps {
    projectId: number;
    filePath: string;
    close: () => void;
}

/**
 * 配置参数弹窗（编辑器右键入口）。
 * 数据来自后端 GET /development/project/{id}/params，保存走 PUT，同一 (projectId, filePath) upsert。
 */
export const ConfigParamsDialog: React.FC<ConfigParamsDialogProps> = ({ projectId, filePath, close }) => {
    const [loading, setLoading] = React.useState(true);
    const [loadError, setLoadError] = React.useState<string | undefined>(undefined);
    const [loaded, setLoaded] = React.useState<ProgramParamsVO | undefined>(undefined);
    const [engine, setEngine] = React.useState('');
    const [datasources, setDatasources] = React.useState('');
    const [runParams, setRunParams] = React.useState('{}');
    const [remark, setRemark] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const [saveMessage, setSaveMessage] = React.useState<string | undefined>(undefined);
    const [saveError, setSaveError] = React.useState<string | undefined>(undefined);

    React.useEffect(() => {
        let alive = true;
        fetchProjectConfigByFilePath(projectId, filePath)
            .then(res => {
                if (!alive) {
                    return;
                }
                const data = res.data;
                setLoaded(data);
                setEngine(data?.engine ?? '');
                setDatasources((data?.datasources ?? []).join(','));
                setRunParams(JSON.stringify(data?.runParams ?? {}, null, 2));
                setRemark(data?.remark ?? '');
                setLoading(false);
            })
            .catch(err => {
                if (!alive) {
                    return;
                }
                setLoadError(err instanceof Error ? err.message : String(err));
                setLoading(false);
            });
        return () => { alive = false; };
    }, [projectId, filePath]);

    React.useEffect(() => {
        const onKeyDown = (e: KeyboardEvent): void => {
            if (e.key === 'Escape' && !saving) {
                close();
            }
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, [close, saving]);

    const save = async (): Promise<void> => {
        setSaveError(undefined);
        setSaveMessage(undefined);
        let parsedRunParams: Record<string, unknown>;
        try {
            parsedRunParams = runParams.trim() ? JSON.parse(runParams) as Record<string, unknown> : {};
        } catch (error) {
            setSaveError(`运行参数不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        setSaving(true);
        try {
            const res = await saveProjectConfig(projectId, {
                projectId,
                filePath,
                engine,
                datasources: datasources.split(',').map(item => item.trim()).filter(Boolean),
                jarDependencyCatalogs: loaded?.jarDependencyCatalogs ?? [],
                runParams: parsedRunParams,
                computeResources: loaded?.computeResources ?? {},
                remark
            });
            setSaveMessage(`保存成功：code=${res.code}，message=${res.message || '(空)'}`);
        } catch (error) {
            setSaveError(`保存失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className='df-modal-overlay' onMouseDown={() => { if (!saving) { close(); } }}>
            <div className='df-modal df-modal--wide' onMouseDown={e => e.stopPropagation()}>
                <div className='df-modal__header'>
                    <h3>配置参数</h3>
                    <button className='df-modal__close' onClick={close} disabled={saving}>×</button>
                </div>
                <div className='df-modal__body df-modal__body--scroll'>
                    <div className='df-sched__file'>项目 id：{projectId} · 文件：{filePath}</div>
                    {loading && <p className='df-form__hint'>正在读取后端参数…</p>}
                    {loadError && <div className='df-form__error'>读取参数失败：{loadError}</div>}

                    <label className='df-form__label'>引擎类型</label>
                    <input
                        className='df-form__input'
                        value={engine}
                        placeholder='例如 mysql / spark / flink'
                        onChange={e => setEngine(e.target.value)}
                        disabled={loading}
                    />

                    <label className='df-form__label'>数据源（多个用英文逗号分隔）</label>
                    <input
                        className='df-form__input'
                        value={datasources}
                        onChange={e => setDatasources(e.target.value)}
                        disabled={loading}
                    />

                    <label className='df-form__label'>运行参数（JSON）</label>
                    <textarea
                        className='df-form__textarea'
                        rows={6}
                        value={runParams}
                        onChange={e => setRunParams(e.target.value)}
                        disabled={loading}
                    />

                    <label className='df-form__label'>备注</label>
                    <input
                        className='df-form__input'
                        value={remark}
                        onChange={e => setRemark(e.target.value)}
                        disabled={loading}
                    />

                    <p className='df-form__hint'>
                        依赖 JAR（{loaded?.jarDependencyCatalogs?.length ?? 0} 个）与计算资源由项目级依赖配置维护，此处只读展示，不会覆盖。
                    </p>

                    {saveError && <div className='df-form__error'>{saveError}</div>}
                    {saveMessage && <div className='df-form__hint'>{saveMessage}</div>}
                </div>
                <div className='df-modal__footer'>
                    <button className='df-modal__btn' onClick={close} disabled={saving}>关闭</button>
                    <button className='df-modal__btn df-modal__btn--primary' onClick={() => void save()} disabled={loading || saving}>
                        {saving ? '保存中…' : '保存'}
                    </button>
                </div>
            </div>
        </div>
    );
};
