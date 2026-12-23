import React, { useState } from 'react';
import { Building2, History, Tag, ClipboardCheck } from 'lucide-react';
import BusinessModelPanel from './BusinessModelPanel';
import PublishHistoryTab from './PublishHistoryTab';
import AssetApprovalTab from './AssetApprovalTab';
import './KnowledgeBasePanel.css';

/** 知识库页签：业务术语 / 业务域 / 资产审批 / 发布历史，横向排列在标题右侧。 */
type KnowledgeTab = 'term' | 'domain' | 'approvals' | 'publish';

const TABS: Array<{ key: KnowledgeTab; label: string; icon: React.ReactNode }> = [
  { key: 'term', label: '业务术语', icon: <Tag size={14} /> },
  { key: 'domain', label: '业务域', icon: <Building2 size={14} /> },
  { key: 'approvals', label: '资产审批', icon: <ClipboardCheck size={14} /> },
  { key: 'publish', label: '发布历史', icon: <History size={14} /> }
];

const KnowledgeBasePanel: React.FC = () => {
  const [activeTab, setActiveTab] = useState<KnowledgeTab>('term');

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
              onClick={() => setActiveTab(tab.key)}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </div>
      </div>

      {activeTab === 'term' && <BusinessModelPanel kind="term" />}
      {activeTab === 'domain' && <BusinessModelPanel kind="domain" />}
      {activeTab === 'approvals' && <AssetApprovalTab />}
      {activeTab === 'publish' && <PublishHistoryTab />}
    </div>
  );
};

export default KnowledgeBasePanel;
