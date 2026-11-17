import * as React from '@theia/core/shared/react';
import { injectable, inject } from '@theia/core/shared/inversify';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { MessageService } from '@theia/core/lib/common/message-service';
import { DataforgeService } from '../../dataforge-service';
import {
    ProgramParamsVO,
    fetchProjectConfigByFilePath,
    fetchProjectList
} from '../api/devProject';
import {
    CodeExecutionResult,
    executeCode,
    pollUntilComplete,
    shouldUseAsyncExecution,
    submitCode
} from '../api/codeExecution';
import { showOverlay } from '../components/overlay';
import { ScheduleSubmitService } from '../schedule/schedule-submit-service';
import { ConfigParamsDialog } from './config-params-dialog';

export function languageOfPath(path: string): string {
    const ext = path.includes('.') ? path.split('.').pop()!.toLowerCase() : '';
    switch (ext) {
        case 'sql': return 'sql';
        case 'py': return 'python';
        case 'java': return 'java';
        case 'scala': return 'scala';
        default: return '';
    }
}

interface ActiveEditorInfo {
    path: string;
    language: string;
    text: string;
    /** SQL 选区（有选区时优先执行选区） */
    selected: string;
}

const RunResultDialog: React.FC<{ result: CodeExecutionResult; logs: string; close: () => void }> = ({ result, logs, close }) => (
    <div className='df-modal-overlay' onMouseDown={close}>
        <div className='df-modal df-modal--wide' onMouseDown={e => e.stopPropagation()}>
            <div className='df-modal__header'>
                <h3>运行结果</h3>
                <button className='df-modal__close' onClick={close}>×</button>
            </div>
            <div className='df-modal__body df-modal__body--scroll'>
                <div className='df-sched__file'>
                    状态：{result.status} · 执行 ID：{result.executionId || '(无)'}
                    {result.durationMs !== null && result.durationMs !== undefined ? ` · 耗时：${result.durationMs} ms` : ''}
                </div>
                {result.errorMessage && <div className='df-form__error'>{result.errorMessage}</div>}
                <div className='df-sched__section-title'>输出日志</div>
                <pre className='df-sched__result'>{result.outputLog || logs || '(无输出)'}</pre>
                {result.resultData && (
                    <>
                        <div className='df-sched__section-title'>结果数据</div>
                        <pre className='df-sched__result'>{result.resultData}</pre>
                    </>
                )}
            </div>
            <div className='df-modal__footer'>
                <button className='df-modal__btn' onClick={close}>关闭</button>
            </div>
        </div>
    </div>
);

/**
 * 编辑器自定义动作：运行程序 / 配置参数 / 提交调度。
 * 全部走应用后端与 DolphinScheduler 的真实接口，失败时把真实错误展示给用户。
 */
@injectable()
export class EditorActionsService {

    @inject(EditorManager)
    protected readonly editorManager: EditorManager;

    @inject(MessageService)
    protected readonly messages: MessageService;

    @inject(DataforgeService)
    protected readonly dataforge: DataforgeService;

    @inject(ScheduleSubmitService)
    protected readonly scheduleService: ScheduleSubmitService;

    protected activeEditor(): ActiveEditorInfo | undefined {
        const editor = this.editorManager.currentEditor?.editor;
        if (!editor) {
            return undefined;
        }
        const path = editor.uri.path.toString();
        let selected = '';
        const selection = editor.selection;
        const hasSelection = !!selection
            && (selection.start.line !== selection.end.line || selection.start.character !== selection.end.character);
        if (hasSelection) {
            try {
                selected = editor.document.getText(selection);
            } catch {
                selected = '';
            }
        }
        return {
            path,
            language: languageOfPath(path),
            text: editor.document.getText(),
            selected
        };
    }

    /** 运行程序（SQL / Python；SQL 有选区时只运行选区） */
    async runProgram(): Promise<void> {
        const active = this.activeEditor();
        if (!active) {
            await this.messages.warn('没有打开的编辑器，无法运行程序');
            return;
        }
        if (active.language !== 'sql' && active.language !== 'python') {
            await this.messages.warn(`当前文件类型（${active.language || '未知'}）不支持直接运行：Java/Scala 运行需要编译产物 jar，本应用暂无编译链`);
            return;
        }
        const content = active.language === 'sql' && active.selected.trim() ? active.selected : active.text;
        if (!content.trim()) {
            await this.messages.warn('文件内容为空，无法运行');
            return;
        }
        try {
            const projectId = await this.resolveProjectId();
            const params = projectId !== undefined ? await this.tryFetchParams(projectId, active.path) : undefined;
            const body = {
                codeContent: content,
                codeType: active.language,
                engineType: params?.engine || (active.language === 'sql' ? 'mysql' : 'spark'),
                datasources: params?.datasources ?? [],
                jarDependencyCatalogs: params?.jarDependencyCatalogs ?? [],
                fileName: active.path.split('/').pop(),
                runParams: params?.runParams ?? {},
                computeResources: params?.computeResources ?? {},
                remark: params?.remark ?? ''
            };
            this.log('INFO', `[run] 提交 ${body.codeType} 到执行服务（engine=${body.engineType}）：${body.fileName}`);

            let result: CodeExecutionResult;
            let logs = '';
            if (shouldUseAsyncExecution(body.codeType, body.codeContent, body.engineType)) {
                const submitRes = await submitCode(body);
                if (submitRes.code !== 200 || !submitRes.data) {
                    throw new Error(`提交执行失败：code=${submitRes.code}，message=${submitRes.message || '(空)'}`);
                }
                const executionId = submitRes.data.executionId;
                this.log('INFO', `[run] 已提交，executionId=${executionId}，开始轮询结果`);
                const polled = await pollUntilComplete(executionId, () => undefined, undefined, 1500, 200);
                result = polled.result;
                logs = polled.logs;
            } else {
                const res = await executeCode(body);
                if (res.code !== 200 || !res.data) {
                    throw new Error(`执行失败：code=${res.code}，message=${res.message || '(空)'}`);
                }
                result = res.data;
            }

            const ok = result.status === 'SUCCESS';
            this.log(ok ? 'OK' : 'ERROR', `[run] 执行 ${result.status}（executionId=${result.executionId}）${result.errorMessage ? `：${result.errorMessage}` : ''}`);
            showOverlay(close => <RunResultDialog result={result} logs={logs} close={close} />);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log('ERROR', `[run] 运行失败：${message}`);
            await this.messages.error(`运行失败：${message}`);
        }
    }

    /** 配置参数（按 (projectId, filePath) 从后端读取/保存） */
    async openConfigParams(): Promise<void> {
        const active = this.activeEditor();
        if (!active || !active.language) {
            await this.messages.warn('当前编辑器不是 SQL/Python/Java/Scala 文件，无法配置参数');
            return;
        }
        try {
            const projectId = await this.resolveProjectId();
            showOverlay(close => (
                <ConfigParamsDialog projectId={projectId} filePath={active.path} close={close} />
            ));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log('ERROR', `[config] 打开配置参数失败：${message}`);
            await this.messages.error(`打开配置参数失败：${message}`);
        }
    }

    /** 提交调度：当前文件走单任务提交弹窗 */
    async submitSchedule(): Promise<void> {
        const active = this.activeEditor();
        if (!active || !active.language) {
            await this.messages.warn('当前编辑器不是 SQL/Python/Java/Scala 文件，无法提交调度');
            return;
        }
        await this.scheduleService.open('file', active.path);
    }

    protected async resolveProjectId(): Promise<number> {
        const project = this.dataforge.selectedProject;
        if (!project) {
            throw new Error('尚未选择项目，无法解析后端项目 id');
        }
        const res = await fetchProjectList({ projectCode: project.code });
        const record = res.data?.records?.find(item => item.projectCode === project.code) ?? res.data?.records?.[0];
        if (!record) {
            throw new Error(`后端项目列表中未找到 projectCode=${project.code} 的项目`);
        }
        return record.id;
    }

    protected async tryFetchParams(projectId: number, filePath: string): Promise<ProgramParamsVO | undefined> {
        try {
            const res = await fetchProjectConfigByFilePath(projectId, filePath);
            return res.data;
        } catch (error) {
            this.log('WARN', `[run] 读取程序参数失败（按默认值运行）：${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
    }

    protected log(level: 'INFO' | 'WARN' | 'ERROR' | 'OK', text: string): void {
        this.dataforge.appendLog({
            time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            level,
            text
        });
    }
}
