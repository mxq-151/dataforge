/**
 * 「需求提案」：把开发需求文档提交到 dataforge-server（POST /ontology/v2/requirements）。
 *
 * 这是 req-doc 定稿后的「用户手动推送」那一步——agent 只读本体、不推送：
 * 提交成功后需求 id 会写进「执行结果」日志与提示，用户把它给回助手即可在平台需求页查看进度
 * 只读轮询状态与产物；签核与生效由用户在平台完成。
 *
 * 几条刻意的取舍：
 * - 提交前拦未保存修改：后端收到的文档必须与用户眼前的一致，脏文档上传会制造两个版本；
 * - 只提交 `*_开发需求.md`（req-doc 的正式产物），旧扁平文档与随手写的 md 不开放；
 * - 创建即触发异步生成，这里在后台跟一小段时间状态：生成失败 / 出提案都要给结论，
 *   否则用户点完只看到「已受理」而不知道后端是否真的跑通。
 */
import { injectable, inject } from '@theia/core/shared/inversify';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { URI } from '@theia/core/lib/common/uri';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { MessageService } from '@theia/core/lib/common/message-service';
import { DataforgeService } from '../../dataforge-service';
import { MarkdownDocumentService } from '../editor/markdown-document-service';
import { requirementApi, type RequirementVO } from '../api/requirement';
import type { FileOpResult } from '../explorer/file-operations';
import { baseNameOf, isRequirementDocPath, parseRequirementTitle, requirementTitleError } from './requirement-doc';
import { buildRequirementSubmission, inspectRequirementOutcome, sha256Hex } from './requirement-proposals';

/** 生成状态轮询间隔 / 次数上限（约 3 分钟；超时后停止跟踪，不打扰用户） */
const POLL_INTERVAL_MS = 5000;
const MAX_POLLS = 36;

const asMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface RequirementWatch {
  timer: number;
  attempts: number;
}

@injectable()
export class RequirementProposalService {
  @inject(FileService)
  protected readonly fileService: FileService;

  @inject(EditorManager)
  protected readonly editorManager: EditorManager;

  @inject(MarkdownDocumentService)
  protected readonly markdownService: MarkdownDocumentService;

  @inject(MessageService)
  protected readonly messages: MessageService;

  @inject(DataforgeService)
  protected readonly dataforge: DataforgeService;

  /** 已受理但还在生成中的需求：id → 轮询定时器（同一需求只跟一份） */
  protected readonly watching = new Map<number, RequirementWatch>();

  /**
   * 右键「需求提案」的第一步：读文档取默认标题，不提交任何东西。
   * 失败原因（非需求文档 / 有未保存修改 / 读不出来）直接回给菜单，由视图就地提示。
   */
  async draftTitle(path: string): Promise<{ ok: true; title: string } | { ok: false; error: string }> {
    if (!isRequirementDocPath(path)) {
      return { ok: false, error: '只有「{域}_开发需求.md」可以提交需求提案' };
    }
    const dirty = this.dirtyReason(path);
    if (dirty) {
      return { ok: false, error: dirty };
    }
    try {
      const markdown = await this.readDocument(path);
      return { ok: true, title: parseRequirementTitle(markdown, path) };
    } catch (error) {
      return { ok: false, error: `读取需求文档失败：${asMessage(error)}` };
    }
  }

  /** 提交需求提案：标题经用户在弹窗里确认后再落库（创建后不可编辑）。 */
  async submit(path: string, title: string): Promise<FileOpResult> {
    if (!isRequirementDocPath(path)) {
      return { ok: false, error: '只有「{域}_开发需求.md」可以提交需求提案' };
    }
    const invalid = requirementTitleError(title);
    if (invalid) {
      return { ok: false, error: invalid };
    }
    const dirty = this.dirtyReason(path);
    if (dirty) {
      return { ok: false, error: dirty };
    }

    let document: string;
    try {
      document = await this.readDocument(path);
    } catch (error) {
      const message = asMessage(error);
      this.log('ERROR', `[requirement] 读取 ${baseNameOf(path)} 失败：${message}`);
      return { ok: false, error: `读取需求文档失败：${message}` };
    }
    if (!document.trim()) {
      return { ok: false, error: '需求文档内容为空，未提交' };
    }

    const fileName = baseNameOf(path);
    const docName = fileName.replace(/\.md$/i, '');
    let docHash: string | undefined;
    try {
      docHash = await sha256Hex(document);
    } catch {
      // 哈希是可选幂等/漂移检测元数据；环境不支持时省略并明确告警。
    }
    const prepared = buildRequirementSubmission({
      title: title.trim(),
      document,
      docName,
      ...(this.dataforge.selectedProject?.name ? { projectName: this.dataforge.selectedProject.name } : {}),
      ...(docHash ? { docHash } : {})
    });
    if (!prepared.ok) {
      return { ok: false, error: prepared.message };
    }
    this.log('INFO', `[requirement] 提交需求提案：${fileName}`);
    if (prepared.warnings.length) {
      this.log('WARN', `[requirement] ${prepared.warnings.join('；')}`);
    }
    try {
      const response = await requirementApi.create(prepared.payload);
      const requirement = response?.data;
      if (!requirement?.id) {
        this.log('ERROR', `[requirement] 提交 ${fileName} 未返回需求 id`);
        return { ok: false, error: '后端未返回需求 id，受理结果不完整' };
      }
      const notice = inspectRequirementOutcome(requirement, prepared.warnings);
      const level = notice.rejected.length ? 'WARN' : 'OK';
      this.log(level, `[requirement] ${notice.message}（${fileName}）`);
      if (notice.warnings.length) {
        await this.messages.warn(`需求 #${requirement.id} 已受理，但存在警告：${notice.warnings.join('；')}`);
      }
      this.watch(requirement);
      return {
        ok: true,
        path,
        message: notice.message
      };
    } catch (error) {
      const message = asMessage(error);
      this.log('ERROR', `[requirement] 提交 ${fileName} 失败：${message}`);
      return { ok: false, error: message };
    }
  }

  // ============================== 内部实现 ==============================

  protected async readDocument(path: string): Promise<string> {
    const file = await this.fileService.read(URI.fromFilePath(path));
    return file.value;
  }

  /**
   * 未保存修改拦截：编辑器标签与 Markdown 文档视图各有一份脏标记
   * （文档视图编辑态复用 MonacoEditorModel，但不在 EditorManager 里）。
   */
  protected dirtyReason(path: string): string | undefined {
    const target = path.replace(/[/\\]+$/, '');
    const dirtyInEditor = [...this.editorManager.all].some(widget => {
      const resource = widget.getResourceUri()?.path.toString();
      return !!resource && resource.replace(/[/\\]+$/, '') === target && widget.saveable.dirty;
    });
    const dirtyInDocument = this.markdownService.dirtyPaths().some(dirty => dirty.replace(/[/\\]+$/, '') === target);
    if (dirtyInEditor || dirtyInDocument) {
      return `${baseNameOf(path)} 有未保存的修改，请先保存再提交需求提案`;
    }
    return undefined;
  }

  /** 后台跟一段生成状态：出结论（generated / applied / failed）后停止，超时静默收尾 */
  protected watch(requirement: RequirementVO): void {
    const id = requirement.id;
    if (this.watching.has(id)) {
      return;
    }
    const timer = window.setInterval(() => void this.poll(id, requirement.title), POLL_INTERVAL_MS);
    this.watching.set(id, { timer, attempts: 0 });
    void this.poll(id, requirement.title);
  }

  protected async poll(id: number, fallbackTitle: string): Promise<void> {
    const state = this.watching.get(id);
    if (!state) {
      return;
    }
    state.attempts += 1;
    try {
      const response = await requirementApi.detail(id);
      const requirement = response?.data;
      const status = requirement?.status ?? '';
      const title = requirement?.title || fallbackTitle;
      if (!status || status === 'generating') {
        if (state.attempts >= MAX_POLLS) {
          this.stopWatch(id);
          this.log('INFO', `[requirement] 需求 #${id} 仍在生成中，停止自动跟踪（可在需求页查看）`);
        }
        return;
      }
      this.stopWatch(id);
      if (status === 'failed') {
        const reason = requirement?.errorMessage?.trim() || '未知原因';
        this.log('ERROR', `[requirement] 需求 #${id}「${title}」提案生成失败：${reason}`);
        await this.messages.error(`需求 #${id} 提案生成失败：${reason}`);
        return;
      }
      const notice = inspectRequirementOutcome(requirement);
      const count = notice.approvalIds.length;
      const note = requirement?.generateNote?.trim();
      const terminal = ['generated', 'approval-pending', 'rejected', 'published', 'applied', 'closed'].includes(status);
      const summary = notice.rejected.length
        ? `通道 ${notice.rejected.join('、')} 被拒绝${count > 0 ? `；另有 ${count} 个审批工件待签核` : ''}`
        : count > 0
          ? `已生成 ${count} 个待签核提案（尚未发布）`
          : status === 'approval-pending'
            ? '提案等待签核（尚未发布）'
            : status === 'rejected'
              ? '提案被拒绝'
              : status === 'published' || status === 'applied'
                ? '提案已发布/生效'
                : `未返回审批 id${note ? `（${note}）` : ''}`;
      this.log(
        status === 'applied' || status === 'published' ? 'OK' : notice.rejected.length ? 'WARN' : 'INFO',
        `[requirement] 需求 #${id}「${title}」${summary} · ${notice.statusLabel}`
      );
      if (notice.rejected.length) {
        this.log('WARN', `[requirement] 需求 #${id} 提案被拒通道：${notice.rejected.join('、')}`);
      }
      if (notice.warnings.length) {
        this.log('WARN', `[requirement] 需求 #${id} warnings：${notice.warnings.join('；')}`);
      }
      if (terminal) await this.messages.info(`需求 #${id}「${title}」${summary}`);
    } catch (error) {
      if (state.attempts >= MAX_POLLS) {
        this.stopWatch(id);
        this.log('WARN', `[requirement] 需求 #${id} 状态跟踪失败：${asMessage(error)}`);
      }
      // 单轮失败不打扰用户：下一轮继续，直到出结论或到达次数上限
    }
  }

  protected stopWatch(id: number): void {
    const watch = this.watching.get(id);
    if (!watch) {
      return;
    }
    window.clearInterval(watch.timer);
    this.watching.delete(id);
  }

  protected log(level: 'INFO' | 'WARN' | 'ERROR' | 'OK', text: string): void {
    this.dataforge.appendLog({
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      level,
      text
    });
  }
}
