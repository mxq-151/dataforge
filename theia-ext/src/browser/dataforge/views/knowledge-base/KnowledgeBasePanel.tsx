import React, { useState } from 'react';
import { Boxes, ShieldCheck, Building2, History, GitBranch, Tag, FileCheck2, ClipboardCheck, SearchCode } from 'lucide-react';
import { ShapesPanel, VocabularyPanel } from './ConstraintPanels';
import BusinessModelPanel from './BusinessModelPanel';
import BusinessOntologyPanel from './BusinessOntologyPanel';
import PublishHistoryTab from './PublishHistoryTab';
import RequirementsWorkflowTab from './RequirementsWorkflowTab';
import AssetApprovalTab from './AssetApprovalTab';
import KnowledgeExplorerTab from './KnowledgeExplorerTab';
import './KnowledgeBasePanel.css';

/** 知识库页签：业务术语 / 业务域 / 业务本体 / 规范词表 / 形状约束 / 发布历史，横向排列在标题右侧。 */
type KnowledgeTab = 'term' | 'domain' | 'business-ontology' | 'requirements' | 'approvals' | 'explorer' | 'terms' | 'shapes' | 'publish';

const TABS: Array<{ key: KnowledgeTab; label: string; icon: React.ReactNode }> = [
  { key: 'term', label: '业务术语', icon: <Tag size={14} /> },
  { key: 'domain', label: '业务域', icon: <Building2 size={14} /> },
  { key: 'business-ontology', label: '业务本体', icon: <GitBranch size={14} /> },
  { key: 'requirements', label: '需求与提案', icon: <FileCheck2 size={14} /> },
  { key: 'approvals', label: '资产审批', icon: <ClipboardCheck size={14} /> },
  { key: 'explorer', label: '知识探索', icon: <SearchCode size={14} /> },
  { key: 'terms', label: '规范词表', icon: <Boxes size={14} /> },
  { key: 'shapes', label: '形状约束', icon: <ShieldCheck size={14} /> },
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
      {activeTab === 'business-ontology' && <BusinessOntologyPanel />}
      {activeTab === 'requirements' && <RequirementsWorkflowTab />}
      {activeTab === 'approvals' && <AssetApprovalTab />}
      {activeTab === 'explorer' && <KnowledgeExplorerTab />}
      {activeTab === 'terms' && <VocabularyPanel />}
      {activeTab === 'shapes' && <ShapesPanel />}
      {activeTab === 'publish' && <PublishHistoryTab />}
    </div>
  );
};

export default KnowledgeBasePanel;
