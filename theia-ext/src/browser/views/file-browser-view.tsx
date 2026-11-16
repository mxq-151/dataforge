import * as React from '@theia/core/shared/react';
import { IconArrowLeft, IconChevron, IconFile, IconFolder, IconFolderOpen, IconRefresh } from '../icons';

export interface FsNode {
    name: string;
    path: string;
    type: 'file' | 'folder';
}

export interface FileBrowserViewProps {
    rootLabel: string;
    rootPath: string;
    readDir: (path: string) => Promise<FsNode[]>;
    onOpenFile: (path: string) => void;
    onBack: () => void;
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

export const FileBrowserView: React.FC<FileBrowserViewProps> = ({ rootLabel, rootPath, readDir, onOpenFile, onBack }) => {
    const [roots, setRoots] = React.useState<FsNode[]>([]);
    const [expanded, setExpanded] = React.useState<Set<string>>(() => new Set());
    const [loading, setLoading] = React.useState<Set<string>>(() => new Set());
    const [childrenOf, setChildrenOf] = React.useState<Map<string, FsNode[]>>(() => new Map());
    const [selected, setSelected] = React.useState<string | undefined>(undefined);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [reloadKey, setReloadKey] = React.useState(0);

    React.useEffect(() => {
        let alive = true;
        setError(undefined);
        readDir(rootPath)
            .then(nodes => { if (alive) { setRoots(nodes); } })
            .catch(err => { if (alive) { setError(String(err && err.message || err)); } });
        return () => { alive = false; };
    }, [rootPath, reloadKey, readDir]);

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
            <div className='df-explorer__body'>
                <div className='df-explorer__tree'>
                    <div className='df-explorer__tree-head' title={rootPath}>
                        <button className='df-icon-btn df-icon-btn--back' title='返回项目列表' onClick={onBack}>
                            <IconArrowLeft size={13} />
                        </button>
                        <span className='df-explorer__tree-name'>{rootLabel}</span>
                        <div className='df-explorer__tree-actions'>
                            <button className='df-icon-btn' title='重新加载' onClick={() => setReloadKey(k => k + 1)}><IconRefresh size={13} /></button>
                            <span className='df-chip df-chip--muted'>{roots.length} items</span>
                        </div>
                    </div>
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
