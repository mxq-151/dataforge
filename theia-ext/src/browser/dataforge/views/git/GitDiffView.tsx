/**
 * Git diff 渲染组件：工作区 diff、提交详情 diff、两提交对比 diff 共用。
 * 按行着色（+ 新增绿 / - 删除红 / @@ hunk 紫 / diff 头灰），保持 monospace 可横向滚动。
 */
import React, { useMemo } from 'react';
import { AlertCircle, Info, Loader2 } from 'lucide-react';

export interface GitDiffViewProps {
  loading?: boolean;
  error?: string;
  diff?: string;
  truncated?: boolean;
  binary?: boolean;
  title?: string;
  /** 附加提示（如根提交无父提交可对比） */
  notice?: string;
}

export type GitDiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'context';

const META_PREFIXES = [
  'diff --git',
  'index ',
  'new file mode',
  'deleted file mode',
  'old mode',
  'new mode',
  'similarity index',
  'dissimilarity index',
  'rename from',
  'rename to',
  'copy from',
  'copy to',
  'Binary files'
];

/** 单行 diff 的分类（用于着色；纯函数便于复用与排查） */
export function classifyDiffLine(line: string): GitDiffLineKind {
  if (line.startsWith('+++') || line.startsWith('---')) {
    return 'meta';
  }
  if (line.startsWith('@@')) {
    return 'hunk';
  }
  if (line.startsWith('\\')) {
    return 'meta';
  }
  if (META_PREFIXES.some(prefix => line.startsWith(prefix))) {
    return 'meta';
  }
  if (line.startsWith('+')) {
    return 'add';
  }
  if (line.startsWith('-')) {
    return 'del';
  }
  return 'context';
}

export const GitDiffView: React.FC<GitDiffViewProps> = ({ loading, error, diff, truncated, binary, title, notice }) => {
  const lines = useMemo(() => {
    if (!diff) {
      return [];
    }
    const normalized = diff.replace(/\r\n/g, '\n').replace(/\n$/, '');
    return normalized.length > 0 ? normalized.split('\n') : [];
  }, [diff]);

  const hasText = !loading && !error && !notice && !binary && lines.length > 0;

  return (
    <div className="df-git-diff">
      {title && <div className="df-git-diff__title">{title}</div>}
      {loading && (
        <div className="df-git-diff__state">
          <Loader2 size={14} className="df-git-spin" />
          <span>加载中…</span>
        </div>
      )}
      {!loading && error && (
        <div className="df-git-diff__state df-git-diff__state--error">
          <AlertCircle size={14} />
          <span>{error}</span>
        </div>
      )}
      {!loading && !error && notice && (
        <div className="df-git-diff__state df-git-diff__state--muted">
          <Info size={14} />
          <span>{notice}</span>
        </div>
      )}
      {!loading && !error && !notice && binary && <div className="df-git-diff__state df-git-diff__state--muted">二进制文件，不支持文本对比</div>}
      {!loading && !error && !notice && !binary && lines.length === 0 && (
        <div className="df-git-diff__state df-git-diff__state--muted">无差异内容</div>
      )}
      {hasText && (
        <pre className="df-git-diff__pre">
          {lines.map((line, index) => (
            <span key={index} className={`df-git-diff__line df-git-diff__line--${classifyDiffLine(line)}`}>
              {line || ' '}
              {'\n'}
            </span>
          ))}
        </pre>
      )}
      {truncated && !loading && !error && <div className="df-git-diff__truncated">diff 过长已截断，仅显示前部分内容</div>}
    </div>
  );
};

export default GitDiffView;
