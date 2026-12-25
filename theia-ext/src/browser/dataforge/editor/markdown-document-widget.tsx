/**
 * Markdown 文档视图：文件浏览器里打开 .md 时使用，支持「效果预览 / 编辑」两种模式原地切换。
 *
 * 设计要点：
 * - 编辑模式复用 Theia 自己的 Monaco（MonacoEditorProvider.createInline）。它与编辑器标签共享
 *   同一份 MonacoEditorModel，因此脏标记、保存、撤销、外部改动都与原生编辑器一致；
 * - 预览模式用 react-markdown + remark-gfm 渲染**同一份内容**：编辑中未保存的改动切到预览
 *   也能立刻看到，不会读回磁盘旧内容；
 * - 两个面板都常驻挂载，只切换显隐，切换不丢编辑器状态，也不额外产生标签页。
 */

import * as React from '@theia/core/shared/react';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { codicon, Message, Widget } from '@theia/core/lib/browser/widgets/widget';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { URI } from '@theia/core/lib/common/uri';
import { Emitter } from '@theia/core/lib/common/event';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import type { Saveable } from '@theia/core/lib/browser/saveable';
import type { MessageService } from '@theia/core/lib/common/message-service';
import type { FileService } from '@theia/filesystem/lib/browser/file-service';
import type { MonacoEditor } from '@theia/monaco/lib/browser/monaco-editor';
import type { MonacoEditorProvider } from '@theia/monaco/lib/browser/monaco-editor-provider';
import ReactMarkdown, { type Components, defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isMarkdownDocument } from './markdown-path';
import { MARKDOWN_DOCUMENT_WIDGET_ID } from './markdown-document-ids';
import {
  applyPreviewHighlights,
  clearPreviewHighlights,
  findPreviewRanges,
  revealPreviewRange
} from './markdown-find';
import './markdown-document.css';

export type MarkdownDocumentMode = 'preview' | 'edit';

export interface MarkdownDocumentWidgetOptions {
  path: string;
  mode: MarkdownDocumentMode;
  fileService: FileService;
  messages: MessageService;
  editorProvider: MonacoEditorProvider;
  shell: ApplicationShell;
  /** 预览里点了另一个 Markdown 的相对链接 */
  openMarkdown: (path: string, mode?: MarkdownDocumentMode) => void;
  /** 其他资源：源码文件用编辑器打开，外部链接交给系统 */
  openResource: (uri: URI) => void;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** widget id 只用安全字符：同一文件重复打开由服务层按路径复用，这里只需保证实例唯一 */
let markdownDocumentSeq = 0;

/** 复制代码块内容：非安全上下文（file:// 之外的 http）下静默失败，不打断阅读 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const CodeBlock: React.FC<{ code: string; language?: string }> = ({ code, language }) => {
  const [copied, setCopied] = React.useState(false);
  const timer = React.useRef<number | undefined>(undefined);

  React.useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async (): Promise<void> => {
    if (await copyText(code)) {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1200);
    }
  };

  return (
    <div className="df-md-doc__code">
      <div className="df-md-doc__code-head">
        <span className="df-md-doc__code-lang">{language || 'text'}</span>
        <button type="button" className="df-md-doc__code-copy" onClick={() => void copy()}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
};

interface MarkdownDocumentViewProps {
  fileName: string;
  filePath: string;
  mode: MarkdownDocumentMode;
  text: string;
  loading: boolean;
  error?: string;
  dirty: boolean;
  /** 每次在外部触发「查找」（⌘F / 右键菜单）时递增，用来打开预览内查找条 */
  findToken: number;
  onMode: (mode: MarkdownDocumentMode) => void;
  onSave: () => void;
  onReload: () => void;
  onEditorHost: (host: HTMLElement) => void;
  onLink: (href: string) => void;
  resolveUrl: (url: string) => string;
}

const MarkdownDocumentView: React.FC<MarkdownDocumentViewProps> = props => {
  const {
    fileName,
    filePath,
    mode,
    text,
    loading,
    error,
    dirty,
    findToken,
    onMode,
    onSave,
    onReload,
    onEditorHost,
    onLink,
    resolveUrl
  } = props;
  const editHost = React.useRef<HTMLDivElement>(null);
  const previewPane = React.useRef<HTMLDivElement>(null);
  const articleRef = React.useRef<HTMLElement>(null);
  const findInputRef = React.useRef<HTMLInputElement>(null);
  const findRangesRef = React.useRef<Range[]>([]);
  const previewScroll = React.useRef(0);

  // 预览内查找状态：findToken 外部触发打开，其余由查找条自身维护
  const [findOpen, setFindOpen] = React.useState(false);
  const [findQuery, setFindQuery] = React.useState('');
  const [findCase, setFindCase] = React.useState(false);
  const [findActive, setFindActive] = React.useState(0);
  const [findTotal, setFindTotal] = React.useState(0);

  // 预览面板常驻：切走前记住滚动位置，切回来时在绘制前恢复，长文档不会跳回顶部
  const switchMode = (next: MarkdownDocumentMode): void => {
    if (next === 'preview' && mode === 'edit' && previewPane.current) {
      previewScroll.current = previewPane.current.scrollTop;
    }
    onMode(next);
  };

  React.useLayoutEffect(() => {
    if (mode === 'preview' && !loading && previewPane.current) {
      previewPane.current.scrollTop = previewScroll.current;
    }
  }, [mode, loading]);

  // 首次渲染时编辑器容器还不存在（loading 分支），内容就位后再补一次
  React.useEffect(() => {
    if (mode === 'edit' && !loading && editHost.current) {
      onEditorHost(editHost.current);
    }
  }, [mode, loading, onEditorHost]);

  // 外部触发「查找」（⌘F / 右键菜单）：只在预览模式打开查找条。
  // lastFindToken 记住已消费的触发，避免从编辑模式切回预览时把上次的查找又弹出来
  const lastFindToken = React.useRef(findToken);
  React.useEffect(() => {
    if (findToken === lastFindToken.current || mode !== 'preview' || loading) {
      return;
    }
    lastFindToken.current = findToken;
    setFindOpen(true);
  }, [findToken, mode, loading]);

  // 切到编辑模式时收起查找条，把 ⌘F 让回给内嵌 Monaco 的查找
  React.useEffect(() => {
    if (mode !== 'preview') {
      setFindOpen(false);
    }
  }, [mode]);

  // 打开查找条或再次按 ⌘F：聚焦并全选已有查询词
  React.useEffect(() => {
    if (!findOpen) {
      return;
    }
    const input = findInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [findOpen, findToken]);

  // 查询词 / 大小写 / 正文变化：重建全部命中，高亮并定位到第一个。
  // 用 layout effect：正文刷新后先清掉旧的 Range 高亮，避免绘制出一帧错位高亮
  React.useLayoutEffect(() => {
    if (!findOpen || mode !== 'preview' || loading || !findQuery) {
      findRangesRef.current = [];
      clearPreviewHighlights();
      setFindTotal(0);
      setFindActive(0);
      return;
    }
    const article = articleRef.current;
    if (!article) {
      findRangesRef.current = [];
      clearPreviewHighlights();
      setFindTotal(0);
      return;
    }
    const ranges = findPreviewRanges(article, findQuery, findCase);
    findRangesRef.current = ranges;
    setFindTotal(ranges.length);
    setFindActive(0);
    applyPreviewHighlights(ranges, 0);
    if (ranges.length > 0) {
      revealPreviewRange(ranges[0], previewPane.current);
    }
    return () => clearPreviewHighlights();
  }, [findOpen, findQuery, findCase, mode, loading, text]);

  // 上一个 / 下一个：只切换当前命中并滚动到它
  React.useLayoutEffect(() => {
    if (!findOpen || mode !== 'preview' || loading) {
      return;
    }
    const ranges = findRangesRef.current;
    if (ranges.length === 0) {
      clearPreviewHighlights();
      return;
    }
    const index = Math.min(Math.max(findActive, 0), ranges.length - 1);
    applyPreviewHighlights(ranges, index);
    revealPreviewRange(ranges[index], previewPane.current);
  }, [findActive, findTotal, findOpen, mode, loading]);

  const components = React.useMemo<Components>(
    () => ({
      a({ href, children, title }) {
        return (
          <a
            href={href}
            title={title}
            className="df-md-doc__link"
            onClick={event => {
              // 页内锚点交给浏览器；其余链接由 widget 决定用预览还是编辑器打开
              if (!href || href.startsWith('#')) {
                return;
              }
              event.preventDefault();
              onLink(href);
            }}
          >
            {children}
          </a>
        );
      },
      img({ src, alt, title }) {
        return (
          <img
            className="df-md-doc__image"
            src={typeof src === 'string' ? resolveUrl(src) : undefined}
            alt={alt ?? ''}
            title={title}
            loading="lazy"
          />
        );
      },
      table({ children }) {
        return (
          <div className="df-md-doc__table-wrap">
            <table>{children}</table>
          </div>
        );
      },
      code({ className, children }) {
        const source = String(children ?? '');
        const language = /language-([\w-]+)/.exec(className || '')?.[1];
        // 行内代码没有 language class，也不含换行
        if (!language && !className && !source.includes('\n')) {
          return <code className="df-md-doc__inline-code">{children}</code>;
        }
        return <CodeBlock code={source.replace(/\n$/, '')} language={language} />;
      },
      input({ type, checked }) {
        if (type === 'checkbox') {
          return <input type="checkbox" className="df-md-doc__task" checked={!!checked} disabled readOnly />;
        }
        return <input type={type} />;
      }
    }),
    [onLink, resolveUrl]
  );

  const transformUrl = React.useCallback(
    (url: string): string => {
      const safe = defaultUrlTransform(url);
      if (!safe || safe.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(safe)) {
        return safe;
      }
      return resolveUrl(safe);
    },
    [resolveUrl]
  );

  // 查找状态变化（输入、切换当前命中）只重绘本组件外壳；正文元素复用，
  // 保证已算好的命中 Range 仍指向同一批文本节点
  const renderedMarkdown = React.useMemo(
    () => (
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={transformUrl}>
        {text}
      </ReactMarkdown>
    ),
    [text, components, transformUrl]
  );

  const stepFind = (delta: number): void => {
    const count = findRangesRef.current.length;
    if (count === 0) {
      return;
    }
    setFindActive(prev => (prev + delta + count) % count);
  };

  const closeFind = (): void => {
    setFindOpen(false);
    findInputRef.current?.blur();
  };

  const findBar = findOpen && mode === 'preview' && !loading ? (
    <div className="df-md-doc__find" role="search" aria-label="在预览中查找">
      <input
        ref={findInputRef}
        className="df-md-doc__find-input"
        type="text"
        value={findQuery}
        placeholder="在预览中查找"
        aria-label="查找内容"
        spellCheck={false}
        autoComplete="off"
        onChange={event => setFindQuery(event.target.value)}
        onKeyDown={event => {
          // 输入法组合中的 Enter/Escape 交给 IME，不触发跳转/关闭
          if (event.nativeEvent.isComposing) {
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            stepFind(event.shiftKey ? -1 : 1);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeFind();
          }
        }}
      />
      <span
        className={`df-md-doc__find-count${findQuery && findTotal === 0 ? ' df-md-doc__find-count--empty' : ''}`}
        aria-live="polite"
      >
        {findQuery ? (findTotal > 0 ? `${Math.min(findActive + 1, findTotal)}/${findTotal}` : '无结果') : ''}
      </span>
      <button
        type="button"
        className={`df-md-doc__find-btn df-md-doc__find-case${findCase ? ' df-md-doc__find-btn--active' : ''}`}
        aria-pressed={findCase}
        title="区分大小写"
        onClick={() => setFindCase(value => !value)}
      >
        Aa
      </button>
      <button
        type="button"
        className="df-md-doc__find-btn"
        disabled={findTotal === 0}
        title="上一个（⇧Enter）"
        aria-label="上一个匹配"
        onClick={() => stepFind(-1)}
      >
        ↑
      </button>
      <button
        type="button"
        className="df-md-doc__find-btn"
        disabled={findTotal === 0}
        title="下一个（Enter）"
        aria-label="下一个匹配"
        onClick={() => stepFind(1)}
      >
        ↓
      </button>
      <button
        type="button"
        className="df-md-doc__find-btn"
        title="关闭（Esc）"
        aria-label="关闭查找"
        onClick={closeFind}
      >
        ×
      </button>
    </div>
  ) : null;

  return (
    <div className="df-md-doc__root">
      <div className="df-md-doc__toolbar">
        <div className="df-md-doc__identity" title={filePath}>
          <span className="df-md-doc__file-name">{fileName}</span>
          {dirty && <span className="df-md-doc__dirty">未保存</span>}
        </div>

        <div className="df-md-doc__actions">
          <div className="df-md-doc__switch" role="tablist" aria-label="Markdown 视图模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'preview'}
              className={`df-md-doc__switch-btn${mode === 'preview' ? ' df-md-doc__switch-btn--active' : ''}`}
              onClick={() => switchMode('preview')}
            >
              效果预览
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'edit'}
              className={`df-md-doc__switch-btn${mode === 'edit' ? ' df-md-doc__switch-btn--active' : ''}`}
              onClick={() => switchMode('edit')}
            >
              编辑
            </button>
          </div>
          <button type="button" className="df-md-doc__btn" onClick={onReload} title="从磁盘重新读取">
            刷新
          </button>
          <button
            type="button"
            className="df-md-doc__btn df-md-doc__btn--primary"
            disabled={!dirty}
            onClick={onSave}
            title="保存（⌘S）"
          >
            保存
          </button>
        </div>
      </div>

      {error && <div className="df-md-doc__error">{error}</div>}

      <div className="df-md-doc__body">
        {loading ? (
          <div className="df-md-doc__hint">加载中…</div>
        ) : (
          <>
            <div
              ref={previewPane}
              className="df-md-doc__pane df-md-doc__pane--preview"
              style={{ display: mode === 'preview' ? 'block' : 'none' }}
            >
              {text.trim() ? (
                <article ref={articleRef} className="df-md-doc__markdown">
                  {renderedMarkdown}
                </article>
              ) : (
                <div className="df-md-doc__hint">（空文档，切到「编辑」开始写）</div>
              )}
            </div>
            <div
              ref={editHost}
              className="df-md-doc__pane df-md-doc__pane--edit"
              style={{ display: mode === 'edit' ? 'block' : 'none' }}
            />
          </>
        )}
        {findBar}
      </div>

      <div className="df-md-doc__footer">
        <span className="df-md-doc__footer-path" title={filePath}>
          {filePath}
        </span>
        <span className="df-md-doc__footer-hint">⌘S 保存 · ⌘F 查找 · ⌘⇧V 切换预览/编辑</span>
      </div>
    </div>
  );
};

/**
 * Markdown 文档 widget：一个文件一个实例，标题即文件名。
 * 内容读取、Monaco 生命周期、脏标记与保存都在这里，React 只负责画。
 */
export class MarkdownDocumentWidget extends ReactWidget {
  static readonly ID = MARKDOWN_DOCUMENT_WIDGET_ID;

  readonly path: string;
  protected readonly uri: URI;
  protected mode: MarkdownDocumentMode;
  protected text = '';
  protected loading = true;
  protected error: string | undefined;
  /** 预览内查找的外部触发计数：每次 ⌘F / 右键「查找」递增并重渲染 */
  protected findToken = 0;

  protected editor: MonacoEditor | undefined;
  protected editorHost: HTMLElement | undefined;
  protected creatingEditor = false;

  protected readonly onDirtyChangedEmitter = new Emitter<void>();
  protected readonly onContentChangedEmitter = new Emitter<void>();
  protected readonly toDispose = new DisposableCollection();
  protected resizeObserver: ResizeObserver | undefined;
  protected readonly initialLoad: Promise<void>;

  /** ⌘S（Theia 全局保存命令）通过它找到本 widget 的保存逻辑与脏状态 */
  readonly saveable: Saveable;

  constructor(protected readonly options: MarkdownDocumentWidgetOptions) {
    super();
    this.path = options.path;
    this.uri = URI.fromFilePath(options.path);
    this.mode = options.mode;
    this.id = `${MarkdownDocumentWidget.ID}:${++markdownDocumentSeq}`;
    this.title.label = this.fileName;
    this.title.caption = options.path;
    this.title.iconClass = codicon('markdown');
    this.title.closable = true;
    this.addClass('df-widget');
    this.addClass('df-md-doc');

    const widget = this;
    this.saveable = {
      get dirty(): boolean {
        return widget.isDirty();
      },
      onDirtyChanged: this.onDirtyChangedEmitter.event,
      onContentChanged: this.onContentChangedEmitter.event,
      save: () => widget.save(),
      revert: () => widget.editor?.document.revert() ?? Promise.resolve()
    };

    // 文件在磁盘上被外部改动时刷新预览；正在编辑（有未保存改动）时不覆盖用户内容
    this.toDispose.push(
      this.options.fileService.onDidFilesChange(event => {
        if (!event.contains(this.uri) || this.isDirty()) {
          return;
        }
        void this.load();
      })
    );

    document.addEventListener('keydown', this.onKeyDown, true);
    this.toDispose.push({ dispose: () => document.removeEventListener('keydown', this.onKeyDown, true) });

    this.initialLoad = this.load();
  }

  get fileName(): string {
    return this.path.split(/[/\\]/).pop() || this.path;
  }

  get currentMode(): MarkdownDocumentMode {
    return this.mode;
  }

  isDirty(): boolean {
    return this.editor?.document.dirty ?? false;
  }

  /** 自定义右键菜单用：把 Monaco 动作转发给内嵌编辑器（编辑模式才有效） */
  triggerEditorAction(actionId: string): void {
    const control = (
      this.editor as unknown as { getControl?: () => { trigger: (source: string, id: string, args: unknown) => void } } | undefined
    )?.getControl?.();
    control?.trigger('dataforge.contextMenu', actionId, null);
  }

  /** 服务层打开/切换时调用：等首屏内容就位，再切到目标模式 */
  async open(mode: MarkdownDocumentMode): Promise<void> {
    await this.initialLoad;
    if (this.mode !== mode) {
      this.mode = mode;
      this.update();
    }
  }

  protected async load(): Promise<void> {
    try {
      const contents = await this.options.fileService.read(this.uri);
      this.text = contents.value;
      this.error = undefined;
    } catch (err) {
      this.error = `读取失败：${errorText(err)}`;
    } finally {
      this.loading = false;
      this.update();
    }
  }

  /** 编辑器按需创建：只看预览的文档不必付 Monaco 的初始化成本 */
  protected attachEditor = async (host: HTMLElement): Promise<void> => {
    if (this.editorHost !== host) {
      this.editorHost = host;
      this.observeHost(host);
    }
    if (this.editor) {
      this.resizeEditor();
      if (this.mode === 'edit') {
        this.editor.focus();
      }
      return;
    }
    if (this.creatingEditor) {
      return;
    }
    this.creatingEditor = true;
    try {
      const editor = await this.options.editorProvider.createInline(this.uri, host, {
        readOnly: false,
        wordWrap: 'on',
        lineNumbers: 'on',
        lineNumbersMinChars: 3,
        lineDecorationsWidth: 12,
        folding: true,
        glyphMargin: false,
        renderLineHighlight: 'line',
        selectionHighlight: true,
        overviewRulerLanes: 0,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        scrollbar: { horizontal: 'auto', verticalScrollbarSize: 10, useShadows: false },
        padding: { top: 8, bottom: 24 },
        fontSize: 13,
        automaticLayout: false
      });
      // 模型加载期间标签可能已被关闭：此时不要留下无人回收的编辑器实例
      if (this.isDisposed) {
        editor.dispose();
        return;
      }
      this.editor = editor;
      this.toDispose.push(
        editor.document.onDirtyChanged(() => {
          this.onDirtyChangedEmitter.fire();
          this.update();
        })
      );
      this.toDispose.push(
        editor.document.onContentChanged(() => {
          this.onContentChangedEmitter.fire();
          // 预览可见时（例如同一份文档在别处被编辑）同步刷新渲染结果
          if (this.mode === 'preview') {
            this.update();
          }
        })
      );
      this.resizeEditor();
      if (this.mode === 'edit') {
        editor.focus();
      }
    } catch (err) {
      this.error = `编辑器初始化失败：${errorText(err)}`;
    } finally {
      this.creatingEditor = false;
      this.update();
    }
  };

  protected observeHost(host: HTMLElement): void {
    this.resizeObserver?.disconnect();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    this.resizeObserver = new ResizeObserver(() => this.resizeEditor());
    this.resizeObserver.observe(host);
  }

  protected resizeEditor(): void {
    const editor = this.editor;
    const host = this.editorHost;
    if (!editor || !host) {
      return;
    }
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (width <= 0 || height <= 0) {
      return;
    }
    editor.setSize({ width, height });
  }

  /** 预览内容：优先取编辑器里的当前文本（含未保存改动），否则取磁盘内容 */
  protected previewText(): string {
    return this.editor ? this.editor.document.getText() : this.text;
  }

  protected resolveUrl = (url: string): string => {
    if (!url || url.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(url)) {
      return url;
    }
    try {
      return this.uri.parent.resolve(url).toString();
    } catch {
      return url;
    }
  };

  protected openLink = (href: string): void => {
    if (!href || href.startsWith('#')) {
      return;
    }
    const resolved = this.resolveUrl(href);
    let uri: URI;
    try {
      uri = new URI(resolved);
    } catch {
      return;
    }
    if (uri.scheme === 'file' && isMarkdownDocument(uri.path.toString())) {
      this.options.openMarkdown(uri.path.toString(), 'preview');
      return;
    }
    this.options.openResource(uri);
  };

  protected onModeChange = (mode: MarkdownDocumentMode): void => {
    if (this.mode === mode) {
      return;
    }
    this.mode = mode;
    this.update();
  };

  protected onSaveClick = (): void => {
    void this.save();
  };

  protected onReloadClick = (): void => {
    void this.reload();
  };

  /** 引用稳定的挂载回调：React 每次重渲染都传新闭包会让挂载 effect 反复触发 */
  protected onEditorHost = (host: HTMLElement): void => {
    void this.attachEditor(host);
  };

  /** 保存到磁盘；文件已被移动/删除时只提示，不在原路径重建同名文件 */
  async save(): Promise<void> {
    const editor = this.editor;
    if (!editor || !editor.document.dirty) {
      return;
    }
    if (!(await this.options.fileService.exists(this.uri))) {
      await this.options.messages.warn(`文件已不在原路径，无法保存：${this.path}`);
      return;
    }
    try {
      await editor.document.save();
      this.text = editor.document.getText();
    } catch (err) {
      await this.options.messages.error(`保存失败：${errorText(err)}`);
    }
    this.update();
  }

  async reload(): Promise<void> {
    if (this.isDirty()) {
      await this.options.messages.warn('有未保存的修改：请先保存，或关闭标签后重新打开再刷新');
      return;
    }
    await this.load();
  }

  /** 预览模式打开查找条（⌘F / 右键菜单「查找」共用入口） */
  openSearch(): void {
    if (this.mode !== 'preview') {
      return;
    }
    this.findToken += 1;
    this.update();
  }

  /** 当前标签处于激活状态时：⌘F 预览内查找，⌘⇧V 在同一视图内切换预览/编辑 */
  protected onKeyDown = (event: KeyboardEvent): void => {
    if (this.isDisposed || this.options.shell.currentWidget !== this) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
      // 编辑模式的 ⌘F 让 Monaco 自己处理；预览模式接管，避免触发无意义的页内查找
      if (this.mode === 'preview') {
        event.preventDefault();
        event.stopPropagation();
        this.openSearch();
      }
      return;
    }
    if (event.key.toLowerCase() !== 'v' || !mod || !event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.onModeChange(this.mode === 'preview' ? 'edit' : 'preview');
  };

  protected override onAfterShow(msg: Message): void {
    super.onAfterShow(msg);
    this.resizeEditor();
  }

  protected override onResize(msg: Widget.ResizeMessage): void {
    super.onResize(msg);
    this.resizeEditor();
  }

  protected override onActivateRequest(msg: Message): void {
    super.onActivateRequest(msg);
    if (this.mode === 'edit') {
      this.editor?.focus();
    }
  }

  protected render(): React.ReactNode {
    return (
      <MarkdownDocumentView
        fileName={this.fileName}
        filePath={this.path}
        mode={this.mode}
        text={this.previewText()}
        loading={this.loading}
        error={this.error}
        dirty={this.isDirty()}
        findToken={this.findToken}
        onMode={this.onModeChange}
        onSave={this.onSaveClick}
        onReload={this.onReloadClick}
        onEditorHost={this.onEditorHost}
        onLink={this.openLink}
        resolveUrl={this.resolveUrl}
      />
    );
  }

  override dispose(): void {
    document.removeEventListener('keydown', this.onKeyDown, true);
    clearPreviewHighlights();
    this.toDispose.dispose();
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    this.editor?.dispose();
    this.editor = undefined;
    this.editorHost = undefined;
    super.dispose();
  }
}
