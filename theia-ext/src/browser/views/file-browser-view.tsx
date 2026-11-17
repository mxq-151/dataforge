import * as React from '@theia/core/shared/react';
import { IconChevron, IconFolder, IconFile, IconFolderOpen } from '../icons';
import {
    ConfirmDialog,
    FileOpResult,
    FolderPickerDialog,
    PromptDialog
} from './explorer-dialogs';
import {
    SourceLanguage,
    parsePackageInput,
    planPackage,
    validatePackageSegments
} from '../dataforge/explorer/package-creation';
import { MAX_COMPACT_DEPTH, compactChainOf } from '../dataforge/explorer/tree-compact';

export interface FsNode {
    name: string;
    path: string;
    type: 'file' | 'folder';
}

/** 从系统拖入的条目：Electron 下用 file 取真实路径，浏览器下用 dirEntry 递归读取 */
export interface DroppedItem {
    file: File;
    dirEntry?: FileSystemEntry;
}

export interface FileBrowserViewProps {
    /** 项目根目录：目录树固定从这里展开，不随工作目录变化重定根 */
    rootPath: string;
    /** 当前工作目录：跟随树中打开的目录，进入项目时等于项目根 */
    currentDir: string;
    /** 外部（工作页 header 刷新按钮）触发的重新加载序号 */
    reloadSeq?: number;
    readDir: (path: string) => Promise<FsNode[]>;
    onOpenFile: (path: string) => void;
    /** 打开/收起目录导致的目录切换（父目录或子目录） */
    onOpenDir: (path: string) => void;
    /** 右键节点：单任务 / 批量提交调度入口 */
    onSubmitSchedule?: (node: FsNode) => void;
    /** 右键节点：编译 Java / Scala 源程序 */
    onCompile?: (node: FsNode) => void;
    /** 新建文件 / 文件夹 / 包（parentDir 为父目录绝对路径） */
    onCreateEntry?: (parentDir: string, name: string, kind: 'file' | 'folder') => Promise<FileOpResult>;
    /** 新建 Java / Scala 包（包名支持 com.foo.bar 与 com/foo/bar） */
    onCreatePackage?: (parentDir: string, language: SourceLanguage, packageName: string) => Promise<FileOpResult>;
    onRenameEntry?: (path: string, newName: string) => Promise<FileOpResult>;
    onDeleteEntries?: (paths: string[]) => Promise<FileOpResult>;
    onMoveEntries?: (paths: string[], targetDir: string) => Promise<FileOpResult>;
    onCopyEntries?: (paths: string[], targetDir: string) => Promise<FileOpResult>;
    /** 系统拖入：由宿主解析真实路径并落盘 */
    onImportDrop?: (items: DroppedItem[], targetDir: string) => Promise<FileOpResult>;
}

const EXT_COLOR: Record<string, string> = {
    java: '#c792ea',
    scala: '#e2a03f',
    xml: '#dcb67a',
    md: '#7ec8e3',
    yaml: '#4ec9b0',
    yml: '#4ec9b0',
    json: '#e2c08d',
    properties: '#9aa0a6'
};

function colorOf(name: string): string {
    const ext = name.split('.').pop() ?? '';
    return EXT_COLOR[ext] ?? '#9aa0a6';
}

function stripTrailingSlash(path: string): string {
    return path.replace(/[/\\]+$/, '');
}

function isSameOrInside(path: string, dir: string): boolean {
    const target = stripTrailingSlash(path);
    const base = stripTrailingSlash(dir);
    return target === base || target.startsWith(`${base}/`);
}

function parentOf(path: string, root: string): string {
    const target = stripTrailingSlash(path);
    const base = stripTrailingSlash(root);
    const idx = target.lastIndexOf('/');
    const parent = idx > 0 ? target.slice(0, idx) : base;
    return isSameOrInside(parent, base) ? parent : base;
}

/**
 * 从项目根到目标目录的目录链（含目标目录本身，不含项目根）。
 * 新建文件 / 文件夹 / 包之后用它把树上的每一级都展开，让新节点立即可见。
 */
function dirChainOf(targetDir: string, root: string): string[] {
    const base = stripTrailingSlash(root);
    let cursor = stripTrailingSlash(targetDir);
    const chain: string[] = [];
    while (cursor !== base && isSameOrInside(cursor, base)) {
        chain.unshift(cursor);
        const idx = cursor.lastIndexOf('/');
        if (idx <= 0) {
            break;
        }
        cursor = cursor.slice(0, idx);
    }
    return chain;
}

/** 只有 Java / Scala 源码显示「编译程序」 */
function isCompilableSource(name: string): boolean {
    const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
    return ext === 'java' || ext === 'scala';
}

/** 一次最多为多少个可见子目录补探测拼接链（超大目录如 venv 的 site-packages 不做探测） */
const MAX_COMPACT_PROBES = 120;
/** 拼接链探测的并发上限，避免大批目录同时发起 RPC */
const COMPACT_PROBE_CONCURRENCY = 6;

/** 收集拖入条目：Electron 的 getPathForFile 只需要 File 本身 */
function collectDroppedItems(dataTransfer: DataTransfer): DroppedItem[] {
    const items: DroppedItem[] = [];
    const transferItems = dataTransfer.items ? Array.from(dataTransfer.items) : [];
    for (const item of transferItems) {
        if (item.kind !== 'file') {
            continue;
        }
        const file = item.getAsFile();
        if (!file) {
            continue;
        }
        let dirEntry: FileSystemEntry | undefined;
        try {
            dirEntry = item.webkitGetAsEntry?.() ?? undefined;
        } catch {
            dirEntry = undefined;
        }
        items.push({ file, dirEntry });
    }
    if (items.length === 0 && dataTransfer.files?.length) {
        for (const file of Array.from(dataTransfer.files)) {
            items.push({ file });
        }
    }
    return items;
}

interface RowProps {
    node: FsNode;
    depth: number;
    currentDir: string;
    expanded: Set<string>;
    loading: Set<string>;
    childrenOf: Map<string, FsNode[]>;
    selected: string | undefined;
    dropTargetPath: string | undefined;
    busy: boolean;
    onToggle: (node: FsNode) => void;
    onOpen: (node: FsNode) => void;
    onContextMenu: (node: FsNode, event: React.MouseEvent) => void;
    onDragOverNode: (node: FsNode, event: React.DragEvent) => void;
    onDropOnNode: (node: FsNode, event: React.DragEvent) => void;
}

function TreeNode({
    node, depth, currentDir, expanded, loading, childrenOf, selected, dropTargetPath, busy,
    onToggle, onOpen, onContextMenu, onDragOverNode, onDropOnNode
}: RowProps): React.ReactElement {
    const isFolder = node.type === 'folder';
    // 单子目录链合并成一行：src / main / java；整行就代表链尾目录
    const chain = isFolder ? compactChainOf(node, childrenOf) : [node];
    const tail = chain[chain.length - 1];
    const chainPaths = chain.map(item => item.path);
    const isOpen = expanded.has(node.path);
    const isCwd = isFolder && chainPaths.some(path => stripTrailingSlash(path) === stripTrailingSlash(currentDir));
    const isDropTarget = isFolder && dropTargetPath !== undefined
        && chainPaths.some(path => stripTrailingSlash(path) === stripTrailingSlash(dropTargetPath));
    const isSelected = chainPaths.some(path => path === selected);
    const children = isFolder ? childrenOf.get(tail.path) : undefined;
    return (
        <>
            <div
                className={`df-tree__row ${isSelected ? 'df-tree__row--selected' : ''} ${isCwd ? 'df-tree__row--cwd' : ''} ${isDropTarget ? 'df-tree__row--drop' : ''}`}
                style={{ paddingLeft: 8 + depth * 14, opacity: busy ? 0.7 : 1 }}
                onClick={() => isFolder ? onToggle(node) : onOpen(node)}
                // 右键 / 拖放都落到链尾目录：这才是这一行真正展示内容的目录
                onContextMenu={event => onContextMenu(tail, event)}
                onDragOver={event => onDragOverNode(isFolder ? tail : node, event)}
                onDrop={event => onDropOnNode(isFolder ? tail : node, event)}
                title={tail.path}
            >
                <span className={`df-tree__chevron ${isFolder ? '' : 'df-tree__chevron--hidden'} ${isOpen ? 'df-tree__chevron--open' : ''}`}>
                    <IconChevron size={12} />
                </span>
                <span className='df-tree__icon' style={{ color: isFolder ? '#dcb67a' : colorOf(node.name) }}>
                    {isFolder ? (isOpen ? <IconFolderOpen size={14} /> : <IconFolder size={14} />) : <IconFile size={14} />}
                </span>
                <span className='df-tree__label'>
                    {chain.length > 1
                        ? chain.map((item, index) => (
                            <React.Fragment key={item.path}>
                                {index > 0 && <span className='df-tree__label-sep'> / </span>}
                                <span className='df-tree__label-part'>{item.name}</span>
                            </React.Fragment>
                        ))
                        : node.name}
                </span>
                {isCwd && <span className='df-tree__cwd-tag'>工作目录</span>}
                {loading.has(node.path) && <span className='df-tree__size'>…</span>}
            </div>
            {isFolder && isOpen && children && children.map(child => (
                <TreeNode
                    key={child.path}
                    node={child}
                    depth={depth + 1}
                    currentDir={currentDir}
                    expanded={expanded}
                    loading={loading}
                    childrenOf={childrenOf}
                    selected={selected}
                    dropTargetPath={dropTargetPath}
                    busy={busy}
                    onToggle={onToggle}
                    onOpen={onOpen}
                    onContextMenu={onContextMenu}
                    onDragOverNode={onDragOverNode}
                    onDropOnNode={onDropOnNode}
                />
            ))}
        </>
    );
}

type DialogState =
    | { kind: 'new-file' | 'new-folder'; parentDir: string }
    | { kind: 'new-package'; parentDir: string; language: SourceLanguage }
    | { kind: 'rename'; node: FsNode }
    | { kind: 'delete'; node: FsNode }
    | { kind: 'move' | 'copy-to'; node: FsNode; targetDir: string };

interface Notice {
    kind: 'ok' | 'error';
    text: string;
}

export const FileBrowserView: React.FC<FileBrowserViewProps> = ({
    rootPath,
    currentDir,
    reloadSeq,
    readDir,
    onOpenFile,
    onOpenDir,
    onSubmitSchedule,
    onCompile,
    onCreateEntry,
    onCreatePackage,
    onRenameEntry,
    onDeleteEntries,
    onMoveEntries,
    onCopyEntries,
    onImportDrop
}) => {
    const [roots, setRoots] = React.useState<FsNode[]>([]);
    const [expanded, setExpanded] = React.useState<Set<string>>(() => new Set());
    const [loading, setLoading] = React.useState<Set<string>>(() => new Set());
    const [childrenOf, setChildrenOf] = React.useState<Map<string, FsNode[]>>(() => new Map());
    const [selected, setSelected] = React.useState<string | undefined>(undefined);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [menu, setMenu] = React.useState<{ x: number; y: number; node: FsNode | null } | undefined>(undefined);
    const [dialog, setDialog] = React.useState<DialogState | undefined>(undefined);
    const [clipboard, setClipboard] = React.useState<string[]>([]);
    const [notice, setNotice] = React.useState<Notice | undefined>(undefined);
    const [busy, setBusy] = React.useState(false);
    const [dropDir, setDropDir] = React.useState<string | undefined>(undefined);

    // 展开集合的镜像：异步读取完成后要同步判断「这一行是否还被展开」，不能等 React effect
    const expandedRef = React.useRef(expanded);

    /** 统一的展开集合写入：镜像与状态一起更新 */
    const commitExpanded = React.useCallback((next: Set<string>) => {
        expandedRef.current = next;
        setExpanded(next);
    }, []);

    // 目录内容的镜像：探测拼接链时要在异步循环里读到最新缓存，不能依赖闭包里的 childrenOf
    const childrenRef = React.useRef(childrenOf);

    /** 统一的目录内容写入：镜像与状态一起更新 */
    const commitChildren = React.useCallback((next: Map<string, FsNode[]>) => {
        childrenRef.current = next;
        setChildrenOf(next);
    }, []);

    // 拼接链探测会把大量目录读进缓存：合并到一次渲染里，避免逐条触发整棵树重绘
    const flushTimer = React.useRef<number | undefined>(undefined);
    const scheduleChildrenFlush = React.useCallback(() => {
        if (flushTimer.current !== undefined) {
            return;
        }
        flushTimer.current = window.setTimeout(() => {
            flushTimer.current = undefined;
            setChildrenOf(childrenRef.current);
        }, 0);
    }, []);

    React.useEffect(() => () => {
        if (flushTimer.current !== undefined) {
            window.clearTimeout(flushTimer.current);
        }
    }, []);

    /**
     * 读取目录（有缓存直接复用），结果写进缓存。
     * defer=true 用于拼接链探测：批量合并渲染，不逐条 setState。
     */
    const readNodes = React.useCallback(async (path: string, defer = false): Promise<FsNode[]> => {
        const cached = childrenRef.current.get(path);
        if (cached) {
            return cached;
        }
        const nodes = await readDir(path);
        childrenRef.current = new Map(childrenRef.current).set(path, nodes);
        if (defer) {
            scheduleChildrenFlush();
        } else {
            setChildrenOf(childrenRef.current);
        }
        return nodes;
    }, [readDir, scheduleChildrenFlush]);

    // 拼接链探测的批次号：刷新时递增，丢弃在途探测结果，避免把旧内容写回缓存
    const probeToken = React.useRef(0);

    /** 沿「唯一子目录」向下读，把拼接链需要的中间目录内容提前读进缓存 */
    const probeChain = React.useCallback(async (start: string, token: number): Promise<void> => {
        let cursor = start;
        for (let depth = 0; depth < MAX_COMPACT_DEPTH; depth++) {
            if (token !== probeToken.current) {
                return;
            }
            const nodes = await readNodes(cursor, true);
            if (nodes.length !== 1 || nodes[0].type !== 'folder') {
                return;
            }
            cursor = nodes[0].path;
        }
    }, [readNodes]);

    /**
     * 为可见行的子目录补探测：折叠状态下也能直接显示 `java / com / bigdata`。
     * 单个目录失败不影响其它行；超大目录只探测前 MAX_COMPACT_PROBES 项。
     */
    const probeVisible = React.useCallback((nodes: FsNode[]): void => {
        const token = probeToken.current;
        const queue = nodes
            .filter(node => node.type === 'folder')
            .slice(0, MAX_COMPACT_PROBES)
            .map(node => node.path);
        if (queue.length === 0) {
            return;
        }
        const worker = async (): Promise<void> => {
            while (queue.length > 0) {
                const next = queue.shift();
                if (!next || token !== probeToken.current) {
                    return;
                }
                try {
                    await probeChain(next, token);
                } catch {
                    // 探测失败（无权限 / 目录已删除）：该行按普通目录展示即可
                }
            }
        };
        void Promise.all(
            Array.from({ length: Math.min(COMPACT_PROBE_CONCURRENCY, queue.length) }, () => worker())
        );
    }, [probeChain]);

    const showNotice = React.useCallback((kind: Notice['kind'], text: string) => {
        setNotice({ kind, text });
    }, []);

    React.useEffect(() => {
        if (!notice) {
            return;
        }
        const timer = window.setTimeout(() => setNotice(undefined), 6000);
        return () => window.clearTimeout(timer);
    }, [notice]);

    /** 重新读取根目录与所有已展开目录（操作后文件树与磁盘保持一致） */
    const reloadAll = React.useCallback(async (extraDirs: string[] = []): Promise<void> => {
        const dirs = new Set<string>(expandedRef.current);
        for (const dir of extraDirs) {
            dirs.add(stripTrailingSlash(dir));
        }
        // 让在途的拼接链探测作废，避免旧目录内容覆盖刚读到的结果
        probeToken.current += 1;
        try {
            const nextRoots = await readDir(rootPath);
            setRoots(nextRoots);
            const nextChildren = new Map<string, FsNode[]>();
            for (const dir of dirs) {
                try {
                    nextChildren.set(dir, await readDir(dir));
                } catch {
                    // 目录已被删除 / 移动：从展开集合里剔除，不阻断其他目录刷新
                    dirs.delete(dir);
                }
            }
            commitChildren(nextChildren);
            commitExpanded(new Set(dirs));
            setError(undefined);
            // 刷新后重新补探测：折叠目录的拼接名依然可见
            probeVisible(nextRoots);
            nextChildren.forEach(nodes => probeVisible(nodes));
        } catch (err) {
            setError(String(err && (err as Error).message || err));
        }
    }, [readDir, rootPath, commitChildren, commitExpanded, probeVisible]);

    React.useEffect(() => {
        let alive = true;
        setError(undefined);
        void reloadAll().then(() => { if (!alive) { return; } });
        return () => { alive = false; };
    }, [rootPath, reloadSeq, reloadAll]);

    // 右键菜单：点击外部或按 Esc 关闭
    React.useEffect(() => {
        if (!menu) {
            return;
        }
        const close = (): void => setMenu(undefined);
        const onKeyDown = (e: KeyboardEvent): void => {
            if (e.key === 'Escape') {
                close();
            }
        };
        document.addEventListener('mousedown', close);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('mousedown', close);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [menu]);

    /**
     * 展开一行：把整条单子目录链一起展开（一次点击直达有内容的层级），
     * 未探测过的链表在读取时才确定，因此边读边把新层级加入展开集合。
     */
    const expandChain = async (start: FsNode): Promise<void> => {
        const chain = [start.path];
        let cursor = start;
        try {
            for (let depth = 0; depth < MAX_COMPACT_DEPTH; depth++) {
                const nodes = await readNodes(cursor.path);
                if (nodes.length !== 1 || nodes[0].type !== 'folder') {
                    probeVisible(nodes);
                    break;
                }
                cursor = nodes[0];
                chain.push(cursor.path);
            }
        } catch (err) {
            setError(String(err && (err as Error).message || err));
            return;
        }
        // 读取期间用户可能已经收起这一行：此时不再回写展开状态
        if (!expandedRef.current.has(start.path)) {
            return;
        }
        const next = new Set(expandedRef.current);
        for (const path of chain) {
            next.add(path);
        }
        commitExpanded(next);
        // 工作目录跟随链尾（这一行真正展示内容的目录）
        onOpenDir(cursor.path);
    };

    const toggle = (node: FsNode): void => {
        const next = new Set(expandedRef.current);
        if (next.has(node.path)) {
            for (const path of compactChainOf(node, childrenRef.current).map(item => item.path)) {
                next.delete(path);
            }
            commitExpanded(next);
            // 收起目录：若当前工作目录在该目录内，回退到它的父目录（不越过项目根）
            if (isSameOrInside(currentDir, node.path)) {
                onOpenDir(parentOf(node.path, rootPath));
            }
            return;
        }
        next.add(node.path);
        commitExpanded(next);
        setLoading(prev => new Set(prev).add(node.path));
        void expandChain(node).finally(() => {
            setLoading(prev => {
                const copy = new Set(prev);
                copy.delete(node.path);
                return copy;
            });
        });
    };

    const open = (node: FsNode): void => {
        setSelected(node.path);
        onOpenFile(node.path);
    };

    const openMenu = (node: FsNode | null, event: React.MouseEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        if (node) {
            setSelected(node.path);
        }
        setMenu({
            x: Math.max(4, Math.min(event.clientX, window.innerWidth - 200)),
            y: Math.max(4, Math.min(event.clientY, window.innerHeight - 8)),
            node
        });
    };

    /** 菜单项数量随节点类型变化，挂载后按真实高度回收，避免溢出视口 */
    const clampMenu = (element: HTMLDivElement | null): void => {
        if (!element) {
            return;
        }
        const rect = element.getBoundingClientRect();
        const overflowX = rect.right - (window.innerWidth - 4);
        const overflowY = rect.bottom - (window.innerHeight - 4);
        if (overflowX > 0) {
            element.style.left = `${Math.max(4, rect.left - overflowX)}px`;
        }
        if (overflowY > 0) {
            element.style.top = `${Math.max(4, rect.top - overflowY)}px`;
        }
    };

    /** 右键节点对应的目标目录：文件夹取自身，文件取父目录，空白处取当前工作目录 */
    const targetDirOf = (node: FsNode | null): string => {
        if (!node) {
            return currentDir || rootPath;
        }
        return node.type === 'folder' ? node.path : parentOf(node.path, rootPath);
    };

    const runOperation = async (operation: () => Promise<FileOpResult>, successFallback: string): Promise<FileOpResult> => {
        setBusy(true);
        try {
            const result = await operation();
            if (!result.ok) {
                showNotice('error', result.error ?? '操作失败');
            } else {
                showNotice('ok', result.message || successFallback);
            }
            return result;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            showNotice('error', message);
            return { ok: false, error: message };
        } finally {
            setBusy(false);
        }
    };

    // ---------- 系统拖入 ----------
    const importTo = async (targetDir: string, items: DroppedItem[]): Promise<void> => {
        if (!onImportDrop || items.length === 0) {
            return;
        }
        const result = await runOperation(() => onImportDrop(items, targetDir), `已导入 ${items.length} 项到 ${targetDir}`);
        setDropDir(undefined);
        if (result.ok) {
            await reloadAll([targetDir]);
        }
    };

    const handleNodeDragOver = (node: FsNode, event: React.DragEvent): void => {
        if (!onImportDrop || busy) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'copy';
        // 文件行按「其父目录」作为落点，目录行按自身
        setDropDir(node.type === 'folder' ? node.path : parentOf(node.path, rootPath));
    };

    const handleNodeDrop = (node: FsNode, event: React.DragEvent): void => {
        if (!onImportDrop || busy) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const items = collectDroppedItems(event.dataTransfer);
        void importTo(node.type === 'folder' ? node.path : parentOf(node.path, rootPath), items);
    };

    const handleContainerDragOver = (event: React.DragEvent): void => {
        if (!onImportDrop || busy) {
            return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDropDir(currentDir || rootPath);
    };

    const handleContainerDrop = (event: React.DragEvent): void => {
        if (!onImportDrop || busy) {
            return;
        }
        event.preventDefault();
        const items = collectDroppedItems(event.dataTransfer);
        void importTo(currentDir || rootPath, items);
    };

    const closePicker = (): void => setDialog(undefined);

    const menuNode = menu?.node ?? null;
    const menuTarget = menuNode;
    const pasteDir = targetDirOf(menuNode);

    return (
        <div
            className={`df-explorer ${dropDir ? 'df-explorer--dragover' : ''}`}
            onDragOver={handleContainerDragOver}
            onDragLeave={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                    setDropDir(undefined);
                }
            }}
            onDrop={handleContainerDrop}
        >
            <div className='df-explorer__body'>
                <div className='df-explorer__tree'>
                    {notice && (
                        <div className={`df-explorer__notice df-explorer__notice--${notice.kind}`}>{notice.text}</div>
                    )}
                    <div
                        className='df-explorer__tree-scroll'
                        onContextMenu={event => {
                            if (event.target === event.currentTarget) {
                                openMenu(null, event);
                            }
                        }}
                    >
                        {error && <div className='df-explorer__error'>{error}</div>}
                        {roots.map(node => (
                            <TreeNode
                                key={node.path}
                                node={node}
                                depth={0}
                                currentDir={currentDir}
                                expanded={expanded}
                                loading={loading}
                                childrenOf={childrenOf}
                                selected={selected}
                                dropTargetPath={dropDir}
                                busy={busy}
                                onToggle={toggle}
                                onOpen={open}
                                onContextMenu={(target, event) => openMenu(target, event)}
                                onDragOverNode={handleNodeDragOver}
                                onDropOnNode={handleNodeDrop}
                            />
                        ))}
                    </div>
                </div>
            </div>

            <div className='df-explorer__footer'>
                <span>{roots.length} 项</span>
                {clipboard.length > 0 && <span>剪贴板 {clipboard.length} 项</span>}
            </div>

            {menu && (
                <div
                    className='df-tree-menu'
                    ref={clampMenu}
                    style={{ left: menu.x, top: menu.y }}
                    onMouseDown={e => e.stopPropagation()}
                >
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || !onCreateEntry}
                        onClick={() => {
                            const parentDir = menuNode ? targetDirOf(menuNode) : (currentDir || rootPath);
                            setMenu(undefined);
                            setDialog({ kind: 'new-file', parentDir });
                        }}
                    >
                        新建文件
                    </button>
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || !onCreateEntry}
                        onClick={() => {
                            const parentDir = menuNode ? targetDirOf(menuNode) : (currentDir || rootPath);
                            setMenu(undefined);
                            setDialog({ kind: 'new-folder', parentDir });
                        }}
                    >
                        新建文件夹
                    </button>
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || !onCreatePackage}
                        onClick={() => {
                            const parentDir = menuNode ? targetDirOf(menuNode) : (currentDir || rootPath);
                            setMenu(undefined);
                            setDialog({ kind: 'new-package', parentDir, language: 'java' });
                        }}
                    >
                        新建 Java 包
                    </button>
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || !onCreatePackage}
                        onClick={() => {
                            const parentDir = menuNode ? targetDirOf(menuNode) : (currentDir || rootPath);
                            setMenu(undefined);
                            setDialog({ kind: 'new-package', parentDir, language: 'scala' });
                        }}
                    >
                        新建 Scala 包
                    </button>
                    <div className='df-tree-menu__separator' />
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || !menuTarget || !onRenameEntry}
                        onClick={() => {
                            if (!menuTarget) {
                                return;
                            }
                            setMenu(undefined);
                            setDialog({ kind: 'rename', node: menuTarget });
                        }}
                    >
                        重命名
                    </button>
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || !menuTarget}
                        onClick={() => {
                            if (!menuTarget) {
                                return;
                            }
                            setMenu(undefined);
                            setClipboard([menuTarget.path]);
                            showNotice('ok', `已复制「${menuTarget.name}」，在目标目录右键选择「粘贴」`);
                        }}
                    >
                        复制
                    </button>
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || clipboard.length === 0 || !onCopyEntries}
                        onClick={() => {
                            const targetDir = pasteDir;
                            setMenu(undefined);
                            void runOperation(
                                () => onCopyEntries?.(clipboard, targetDir) ?? Promise.resolve({ ok: false, error: '当前环境不支持粘贴' }),
                                `已粘贴 ${clipboard.length} 项到 ${targetDir}`
                            ).then(result => {
                                // 复制可能部分成功，无论成功与否都重新读取目录
                                void reloadAll([targetDir]);
                                return result;
                            });
                        }}
                    >
                        {clipboard.length > 0 ? `粘贴（${clipboard.length} 项）` : '粘贴'}
                    </button>
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || !menuTarget || !onCopyEntries}
                        onClick={() => {
                            if (!menuTarget) {
                                return;
                            }
                            setMenu(undefined);
                            setDialog({ kind: 'copy-to', node: menuTarget, targetDir: targetDirOf(menuTarget) });
                        }}
                    >
                        复制到…
                    </button>
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || !menuTarget || !onMoveEntries}
                        onClick={() => {
                            if (!menuTarget) {
                                return;
                            }
                            setMenu(undefined);
                            setDialog({ kind: 'move', node: menuTarget, targetDir: targetDirOf(menuTarget) });
                        }}
                    >
                        移动到…
                    </button>
                    <div className='df-tree-menu__separator' />
                    <button
                        className='df-tree-menu__item'
                        disabled={busy || !menuTarget || !onDeleteEntries}
                        onClick={() => {
                            if (!menuTarget) {
                                return;
                            }
                            setMenu(undefined);
                            setDialog({ kind: 'delete', node: menuTarget });
                        }}
                    >
                        删除
                    </button>
                    <div className='df-tree-menu__separator' />
                    {menuNode && menuNode.type === 'file' && (
                        <button
                            className='df-tree-menu__item'
                            disabled={busy || !onCompile || !isCompilableSource(menuNode.name)}
                            title={isCompilableSource(menuNode.name) ? '编译该源文件并生成 JAR' : '只有 Java / Scala 源文件可以编译'}
                            onClick={() => {
                                const node = menuNode;
                                setMenu(undefined);
                                onCompile?.(node);
                            }}
                        >
                            编译程序
                        </button>
                    )}
                    <button
                        className='df-tree-menu__item'
                        disabled={busy}
                        onClick={() => {
                            setMenu(undefined);
                            void reloadAll();
                        }}
                    >
                        刷新
                    </button>
                    {menuNode && (
                        <button
                            className='df-tree-menu__item'
                            disabled={busy}
                            onClick={() => {
                                const node = menuNode;
                                setMenu(undefined);
                                onSubmitSchedule?.(node);
                            }}
                        >
                            {menuNode.type === 'folder' ? '批量提交调度' : '单任务提交调度'}
                        </button>
                    )}
                </div>
            )}

            {(dialog?.kind === 'new-file' || dialog?.kind === 'new-folder') && (
                <PromptDialog
                    title={dialog.kind === 'new-file' ? '新建文件' : '新建文件夹'}
                    label={dialog.kind === 'new-file' ? '文件名' : '文件夹名'}
                    placeholder={dialog.kind === 'new-file' ? '例如：etl_job.sql' : '例如：ods_orders'}
                    confirmText='创建'
                    onCancel={closePicker}
                    onConfirm={async value => {
                        const result = await runOperation(
                            () => onCreateEntry?.(dialog.parentDir, value, dialog.kind === 'new-file' ? 'file' : 'folder')
                                ?? Promise.resolve({ ok: false, error: '当前环境不支持新建' }),
                            dialog.kind === 'new-file' ? `已创建文件 ${value}` : `已创建文件夹 ${value}`
                        );
                        if (result.ok) {
                            setDialog(undefined);
                            if (result.path) {
                                setSelected(result.path);
                            }
                            // 新建后只在文件树里定位（展开父级链路并选中），不在编辑器里打开
                            const revealDir = dialog.kind === 'new-folder' ? (result.path ?? dialog.parentDir) : dialog.parentDir;
                            await reloadAll(dirChainOf(revealDir, rootPath));
                        }
                        return result;
                    }}
                />
            )}

            {dialog?.kind === 'new-package' && (
                <PromptDialog
                    title={dialog.language === 'java' ? '新建 Java 包' : '新建 Scala 包'}
                    label='包名'
                    placeholder='例如：com.dataforge.ods.job'
                    confirmText='创建'
                    validate={value => validatePackageSegments(parsePackageInput(value))}
                    renderHint={value => {
                        const planned = planPackage({
                            rootPath,
                            anchorDir: dialog.parentDir,
                            language: dialog.language,
                            input: value
                        });
                        if (!planned.ok) {
                            return <span className='df-fs-dialog__hint-error'>{planned.error}</span>;
                        }
                        return (
                            <>
                                包：<code>{planned.plan.packageName}</code><br />
                                目录：<code>{planned.plan.dirPath}</code>
                            </>
                        );
                    }}
                    onCancel={closePicker}
                    onConfirm={async value => {
                        const result = await runOperation(
                            () => onCreatePackage?.(dialog.parentDir, dialog.language, value)
                                ?? Promise.resolve({ ok: false, error: '当前环境不支持新建包' }),
                            `已创建包 ${value}`
                        );
                        if (result.ok) {
                            setDialog(undefined);
                            if (result.path) {
                                setSelected(result.path);
                            }
                            await reloadAll(result.path ? dirChainOf(result.path, rootPath) : []);
                        }
                        return result;
                    }}
                />
            )}

            {dialog?.kind === 'rename' && (
                <PromptDialog
                    title='重命名'
                    label={dialog.node.type === 'folder' ? '文件夹名称' : '文件名'}
                    initialValue={dialog.node.name}
                    confirmText='重命名'
                    onCancel={closePicker}
                    onConfirm={async value => {
                        const result = await runOperation(
                            () => onRenameEntry?.(dialog.node.path, value) ?? Promise.resolve({ ok: false, error: '当前环境不支持重命名' }),
                            `已重命名为 ${value}`
                        );
                        if (result.ok) {
                            setDialog(undefined);
                            if (result.path) {
                                setSelected(result.path);
                            }
                            await reloadAll([parentOf(dialog.node.path, rootPath), result.path ? parentOf(result.path, rootPath) : '']);
                        }
                        return result;
                    }}
                />
            )}

            {dialog?.kind === 'delete' && (
                <ConfirmDialog
                    title='确认删除'
                    confirmText='删除'
                    message={(
                        <>
                            <div>确定要删除「{dialog.node.name}」吗？</div>
                            <div className='df-fs-dialog__warning'>
                                {dialog.node.type === 'folder'
                                    ? '该文件夹及其全部内容会从磁盘删除，此操作不可恢复。'
                                    : '文件会从磁盘删除，此操作不可恢复。'}
                            </div>
                        </>
                    )}
                    onCancel={closePicker}
                    onConfirm={async () => {
                        const result = await runOperation(
                            () => onDeleteEntries?.([dialog.node.path]) ?? Promise.resolve({ ok: false, error: '当前环境不支持删除' }),
                            `已删除 ${dialog.node.name}`
                        );
                        if (result.ok) {
                            setDialog(undefined);
                            setSelected(undefined);
                        }
                        // 部分删除失败时磁盘已发生变化，树下必须同步刷新
                        await reloadAll([parentOf(dialog.node.path, rootPath)]);
                        return result;
                    }}
                />
            )}

            {(dialog?.kind === 'move' || dialog?.kind === 'copy-to') && (
                <FolderPickerDialog
                    title={dialog.kind === 'move' ? '移动' : '复制'}
                    rootPath={rootPath}
                    initialPath={dialog.targetDir}
                    excludePaths={[dialog.node.path]}
                    readDir={readDir}
                    confirmText={dialog.kind === 'move' ? '移动到此处' : '复制到此处'}
                    onCancel={closePicker}
                    onConfirm={async targetDir => {
                        const result = await runOperation(
                            () => dialog.kind === 'move'
                                ? (onMoveEntries?.( [dialog.node.path], targetDir) ?? Promise.resolve({ ok: false, error: '当前环境不支持移动' }))
                                : (onCopyEntries?.([dialog.node.path], targetDir) ?? Promise.resolve({ ok: false, error: '当前环境不支持复制' })),
                            dialog.kind === 'move' ? `已移动到 ${targetDir}` : `已复制到 ${targetDir}`
                        );
                        if (result.ok) {
                            setDialog(undefined);
                            if (dialog.kind === 'move') {
                                setSelected(result.path);
                            }
                        }
                        // 部分移动失败时磁盘已发生变化，树下必须同步刷新
                        await reloadAll([
                            targetDir,
                            parentOf(dialog.node.path, rootPath),
                            result.path ? parentOf(result.path, rootPath) : ''
                        ]);
                        return result;
                    }}
                />
            )}
        </div>
    );
};
