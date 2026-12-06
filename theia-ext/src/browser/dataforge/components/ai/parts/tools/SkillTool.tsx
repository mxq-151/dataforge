/** 技能调用过程行。 */
import React from 'react';
import BasicTool, { ToolIO } from '../BasicTool';
import type { ToolProps } from '../ToolRegistry';

const SkillTool: React.FC<ToolProps> = ({ input, output, error, status, open, onOpenChange }) => {
  const skillName = String(input.name ?? input.skill ?? '技能');
  return (
    <BasicTool
      toolName="skill"
      status={status}
      trigger={{ title: '使用技能', subtitle: skillName }}
      errorSummary={error}
      open={open}
      onOpenChange={onOpenChange}
    >
      <ToolIO input={input} output={output} error={error} />
    </BasicTool>
  );
};

export default React.memo(SkillTool);
