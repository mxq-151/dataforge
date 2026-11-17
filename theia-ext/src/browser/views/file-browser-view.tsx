import * as React from '@theia/core/shared/react';
import { IconChevron, IconFile, IconFolder, IconFolderOpen } from '../icons';

export interface FsNode {
    name: string;
    path: string;
    type: 'file' | 'folder';
}

export interface FileBrowserViewProps {
    rootPath: string;
    /** 项目默认根目录（「恢复默认」目标） */
    defaultRoot?: string;
    /** 外部（工作页 header 刷新按钮）触发的重新加载序号 */
    reloadSeq?: number;
    readDir: (path: string) => Promise<FsNode[]>;
    onOpenFile: (path: string) => void;
    /** 切换当前工作目录；返回错误文案（成功为 undefined） */
    onChangeRoot?: (path: string) => Promise<string | undefined>;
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

interface RowProps {
    node: FsNode;
    depth: number;
    expanded: Set<string>;
    loading: Set<string>;
    childrenOf: Map<string, FsNode[]>;
    selected: string | undefined;
    onToggle: (path: string) => void;
    onOpen: (node: FsNode) => void;
}

function TreeNode({ node, depth, expanded, loading, childrenOf, selected, onToggle, onOpen }: RowProps): React.ReactElement {
    const isFolder = node.type === 'folder';
    const isOpen = expanded.has(node.path);
    const children = childrenOf.get(node.path);
    return (
        <>
            <div
                className={`df-tree__row ${selected === node.path ? 'df-tree__row--selected' : ''}`}
                style={{ paddingLeft: 8 + depth * 14 }}
                onClick={() => isFolder ? onToggle(node.path) : onOpen(node)}
                title={node.path}
            >
                <span className={`df-tree__chevron ${isFolder ? '' : 'df-tree__chevron--hidden'} ${isOpen ? 'df-tree__chevron--open' : ''}`}>
                    <IconChevron size={12} />
                </span>
                <span className='df-tree__icon' style={{ color: isFolder ? '#dcb67a' : colorOf(node.name) }}>
                    {isFolder ? (isOpen ? <IconFolderOpen size={14} /> : <IconFolder size={14} />) : <IconFile size={14} />}
                </span>
                <span className='df-tree__label'>{node.name}</span>
                {!isFolder && <span className='df-tree__size'>{loading.has(node.path) ? '…' : ''}</span>}
            </div>
            {isFolder && isOpen && children && children.map(child => (
                <TreeNode
                    key={child.path}
                    node={child}
                    depth={depth + 1}
                    expanded={expanded}
                    loading={loading}
                    childrenOf={childrenOf}
                    selected={selected}
                    onToggle={onToggle}
                    onOpen={onOpen}
                />
            ))}
        </>
    );
}

export const FileBrowserView: React.FC<FileBrowserViewProps> = ({ rootPath, defaultRoot, reloadSeq, readDir, onOpenFile, onChangeRoot }) => {
    const [roots, setRoots] = React.useState<FsNode[]>([]);
    const [expanded, setExpanded] = React.useState<Set<string>>(() => new Set());
    const [loading, setLoading] = React.useState<Set<string>>(() => new Set());
    const [childrenOf, setChildrenOf] = React.useState<Map<string, FsNode[]>>(() => new Map());
    const [selected, setSelected] = React.useState<string | undefined>(undefined);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [cwdDraft, setCwdDraft] = React.useState(rootPath);
    const [cwdError, setCwdError] = React.useState<string | undefined>(undefined);

    React.useEffect(() => {
        setCwdDraft(rootPath);
        setCwdError(undefined);
    }, [rootPath]);

    const submitCwd = async (target: string): Promise<void> => {
        if (!onChangeRoot) {
            return;
        }
        const message = await onChangeRoot(target);
        setCwdError(message);
    };

    React.useEffect(() => {
        let alive = true;
        setError(undefined);
        readDir(rootPath)
            .then(nodes => { if (alive) { setRoots(nodes); } })
            .catch(err => { if (alive) { setError(String(err && err.message || err)); } });
        return () => { alive = false; };
    }, [rootPath, reloadSeq, readDir]);

    const toggle = (path: string): void => {
        const next = new Set(expanded);
        if (next.has(path)) {
            next.delete(path);
            setExpanded(next);
            return;
        }
        next.add(path);
        setExpanded(next);
        if (childrenOf.has(path)) {
            return;
        }
        const pending = new Set(loading);
        pending.add(path);
        setLoading(pending);
        readDir(path)
            .then(nodes => {
                setChildrenOf(prev => new Map(prev).set(path, nodes));
            })
            .catch(err => setError(String(err && err.message || err)))
            .finally(() => {
                setLoading(prev => {
                    const copy = new Set(prev);
                    copy.delete(path);
                    return copy;
                });
            });
    };

    const open = (node: FsNode): void => {
        setSelected(node.path);
        onOpenFile(node.path);
    };

    return (
        <div className='df-explorer'>
            <div className='df-explorer__cwd'>
                <span className='df-explorer__cwd-label'>工作目录</span>
                <input
                    className='df-explorer__cwd-input'
                    value={cwdDraft}
                    title={rootPath}
                    onChange={e => setCwdDraft(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter') {
                            void submitCwd(cwdDraft);
                        }
                    }}
                />
                <button className='df-explorer__cwd-btn' onClick={() => void submitCwd(cwdDraft)}>切换</button>
                {defaultRoot && defaultRoot !== rootPath && (
                    <button className='df-explorer__cwd-btn' onClick={() => void submitCwd(defaultRoot)}>恢复默认</button>
                )}
                {cwdError && <span className='df-explorer__cwd-error'>{cwdError}</span>}
            </div>
            <div className='df-explorer__body'>
                <div className='df-explorer__tree'>
                    <div className='df-explorer__tree-scroll'>
                        {error && <div className='df-explorer__error'>{error}</div>}
                        {roots.map(node => (
                            <TreeNode
                                key={node.path}
                                node={node}
                                depth={0}
                                expanded={expanded}
                                loading={loading}
                                childrenOf={childrenOf}
                                selected={selected}
                                onToggle={toggle}
                                onOpen={open}
                            />
                        ))}
                    </div>
                </div>
            </div>

            <div className='df-explorer__footer'>
                <span>{rootPath}</span>
                <span>{roots.length} 项</span>
            </div>
        </div>
    );
};
