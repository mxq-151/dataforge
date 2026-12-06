/** edit/write/apply_patch 过程行：文件路径 + 增删统计，展开显示 patch。 */
import React, { useMemo } from 'react';
import BasicTool, { ToolIO, type TriggerTitle } from '../BasicTool';
import type { ToolProps } from '../ToolRegistry';
import { getBaseName } from '../../../../utils/pathUtils';

const FileEditTool: React.FC<ToolProps> = ({ tool, input, metadata, output, error, status, open, onOpenChange }) => {
  const firstFile = Array.isArray(input.files)
    ? input.files.find(item => item && typeof item === 'object' && typeof (item as any).path === 'string')
    : undefined;
  const filePath = String(
    input.filePath ?? (firstFile as any)?.path ?? (metadata.filediff as any)?.file ?? input.path ?? ''
  );
  const filename = getBaseName(filePath);
  const filediff = metadata.filediff as any;
  const patch = typeof filediff?.patch === 'string'
    ? filediff.patch
    : typeof input.patch === 'string'
      ? input.patch
      : '';

  const diffStats = useMemo(() => {
    if (!patch) return null;
    let additions = 0;
    let deletions = 0;
    for (const line of patch.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions++;
      if (line.startsWith('-') && !line.startsWith('---')) deletions++;
    }
    return { additions, deletions };
  }, [patch]);

  const title = tool === 'edit' || tool === 'apply_patch' ? '编辑文件' : '写入文件';
  const trigger: TriggerTitle = useMemo(
    () => ({
      title,
      subtitle: filename || undefined,
      action: diffStats ? (
        <span className="ai-panel__tool-card-diff-stats">
          <span className="ai-panel__tool-card-diff-add">+{diffStats.additions}</span>
          <span className="ai-panel__tool-card-diff-del">-{diffStats.deletions}</span>
        </span>
      ) : undefined
    }),
    [title, filename, diffStats]
  );

  return (
    <BasicTool
      toolName={tool}
      status={status}
      trigger={trigger}
      errorSummary={error}
      open={open}
      onOpenChange={onOpenChange}
      defer
    >
      {patch ? (
        <div className="ai-panel__tool-io">
          <div className="ai-panel__tool-io-section">
            <span className="ai-panel__tool-io-label">变更</span>
            <pre className="ai-panel__tool-card-diff">{patch}</pre>
          </div>
        </div>
      ) : (
        <ToolIO input={input} output={output} error={error} />
      )}
    </BasicTool>
  );
};

export default React.memo(FileEditTool);
