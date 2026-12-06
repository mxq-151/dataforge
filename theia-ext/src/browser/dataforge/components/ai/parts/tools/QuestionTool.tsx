/** 已完成问答的过程行与答案详情。 */
import React, { useMemo } from 'react';
import BasicTool from '../BasicTool';
import type { ToolProps } from '../ToolRegistry';

interface QuestionInfo {
  id: string;
  header: string;
  question: string;
  options: Array<{ label: string; description: string }> | null;
}

const QuestionTool: React.FC<ToolProps> = ({ input, metadata, status, open, onOpenChange }) => {
  const questions = (input.questions as QuestionInfo[] | undefined) ?? [];
  const answers = (metadata.answers as string[][] | undefined) ?? [];
  const completed = answers.length > 0;
  const summary = completed ? `${questions.length} 个问题已回答` : `${questions.length} 个问题`;

  const trigger = useMemo(() => ({ title: '提问', subtitle: summary }), [summary]);

  return (
    <BasicTool
      toolName="question"
      status={status}
      trigger={trigger}
      open={open}
      onOpenChange={onOpenChange}
    >
      <div className="ai-panel__question-answers">
        {questions.map((q, idx) => {
          const answer = answers[idx]?.join(', ');
          return (
            <div key={q.id || idx} className="ai-panel__question-item">
              <div className="ai-panel__question-header">{q.header}</div>
              <div className="ai-panel__question-text">{q.question}</div>
              {q.options && q.options.length > 0 && (
                <div className="ai-panel__question-options">
                  {q.options.map((opt, optIdx) => (
                    <div key={optIdx} className="ai-panel__question-option">
                      <span className="ai-panel__question-option-label">{opt.label}</span>
                      {opt.description && <span className="ai-panel__question-option-desc">{opt.description}</span>}
                    </div>
                  ))}
                </div>
              )}
              <div className="ai-panel__question-answer">{answer || '未回答'}</div>
            </div>
          );
        })}
      </div>
    </BasicTool>
  );
};

export default React.memo(QuestionTool);
