import React, { useState } from 'react';
import { BookOpen, Building2, History, Tag, ClipboardCheck, ShieldCheck } from 'lucide-react';
import BusinessModelPanel from './BusinessModelPanel';
import PublishHistoryTab from './PublishHistoryTab';
import AssetApprovalTab from './AssetApprovalTab';
import LexiconManagementTab from './LexiconManagementTab';
import SqlValidationTab from './SqlValidationTab';
import './KnowledgeBasePanel.css';

/** 知识库页签：业务术语 / 业务域 / 术语词典 / 资产审批 / 发布历史 / SQL 校验，横向排列在标题右侧。 */
type KnowledgeTab = 'term' | 'domain' | 'lexicon' | 'approvals' | 'publish' | 'sql';

const TABS: Array<{ key: KnowledgeTab; label: string; icon: React.ReactNode }> = [
  { key: 'term', label: '业务术语', icon: <Tag size={14} /> },
  { key: 'domain', label: '业务域', icon: <Building2 size={14} /> },
  { key: 'lexicon', label: '术语词典', icon: <BookOpen size={14} /> },
  { key: 'approvals', label: '资产审批', icon: <ClipboardCheck size={14} /> },
  { key: 'publish', label: '发布历史', icon: <History size={14} /> },
  { key: 'sql', label: 'SQL 校验', icon: <ShieldCheck size={14} /> }
];

const KnowledgeBasePanel: React.FC = () => {
  const [activeTab, setActiveTab] = useState<KnowledgeTab>('term');
  const [lexiconDirty, setLexiconDirty] = useState(false);

  const switchTab = (key: KnowledgeTab): void => {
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
    <div className="knowledge-base-panel">
      <div className="knowledge-base-panel__header">
        <h2 className="knowledge-base-panel__title">知识库</h2>
        <div className="knowledge-base-panel__tabs" role="tablist">
          {TABS.map(tab => (
            <button
              key={tab.key}
              role="tab"
              aria-selected={activeTab === tab.key}
              className={`knowledge-base-panel__tab ${activeTab === tab.key ? 'knowledge-base-panel__tab--active' : ''}`}
              onClick={() => switchTab(tab.key)}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </div>
      </div>

      {activeTab === 'term' && <BusinessModelPanel kind="term" />}
      {activeTab === 'domain' && <BusinessModelPanel kind="domain" />}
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

export default KnowledgeBasePanel;
