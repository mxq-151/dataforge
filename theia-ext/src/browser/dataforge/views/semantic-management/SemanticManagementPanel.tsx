import React, { useState } from 'react';
import { BookOpen, History, ClipboardCheck, ShieldCheck } from 'lucide-react';
import PublishHistoryTab from './PublishHistoryTab';
import AssetApprovalTab from './AssetApprovalTab';
import LexiconManagementTab from './LexiconManagementTab';
import SqlValidationTab from './SqlValidationTab';
import './SemanticManagementPanel.css';

/** 语义管理页签：术语词典 / 资产审批 / 发布历史 / SQL 校验，横向排列在标题右侧。 */
type SemanticManagementTab = 'lexicon' | 'approvals' | 'publish' | 'sql';

const TABS: Array<{ key: SemanticManagementTab; label: string; icon: React.ReactNode }> = [
  { key: 'lexicon', label: '术语词典', icon: <BookOpen size={14} /> },
  { key: 'approvals', label: '资产审批', icon: <ClipboardCheck size={14} /> },
  { key: 'publish', label: '发布历史', icon: <History size={14} /> },
  { key: 'sql', label: 'SQL 校验', icon: <ShieldCheck size={14} /> }
];

const SemanticManagementPanel: React.FC = () => {
  const [activeTab, setActiveTab] = useState<SemanticManagementTab>('lexicon');
  const [lexiconDirty, setLexiconDirty] = useState(false);

  const switchTab = (key: SemanticManagementTab): void => {
    if (key === activeTab) {
      return;
    }
    if (activeTab === 'lexicon' && lexiconDirty
      && !window.confirm('术语词典有未保存修改，切换页签将丢失这些修改，是否继续？')) {
      return;
    }
    if (key !== 'lexicon') {
      setLexiconDirty(false);
    }
    setActiveTab(key);
  };

  return (
    <div className="semantic-management-panel">
      <div className="semantic-management-panel__header">
        <h2 className="semantic-management-panel__title">语义管理</h2>
        <div className="semantic-management-panel__tabs" role="tablist">
          {TABS.map(tab => (
            <button
              key={tab.key}
              role="tab"
              aria-selected={activeTab === tab.key}
              className={`semantic-management-panel__tab ${activeTab === tab.key ? 'semantic-management-panel__tab--active' : ''}`}
              onClick={() => switchTab(tab.key)}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </div>
      </div>

      {activeTab === 'lexicon' && (
        <LexiconManagementTab
          onOpenPublish={() => switchTab('publish')}
          onDirtyChange={setLexiconDirty}
        />
      )}
      {activeTab === 'approvals' && <AssetApprovalTab />}
      {activeTab === 'publish' && <PublishHistoryTab />}
      {activeTab === 'sql' && <SqlValidationTab />}
    </div>
  );
};

export default SemanticManagementPanel;
