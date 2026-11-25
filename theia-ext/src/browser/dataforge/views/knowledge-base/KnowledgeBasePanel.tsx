import React, { useState } from 'react';
import { Network, Boxes, ShieldCheck, Building2 } from 'lucide-react';
import OntologyPanel, { ShapesPanel, VocabularyPanel } from './OntologyPanel';
import BusinessModelPanel from './BusinessModelPanel';
import './KnowledgeBasePanel.css';

type KnowledgeTab = 'model' | 'business' | 'terms' | 'shapes';

/** 知识库页签：本体模型 / 业务建模 / 规范词表 / 形状约束，横向排列在标题右侧。 */
const TABS: Array<{ key: KnowledgeTab; label: string; icon: React.ReactNode }> = [
  { key: 'model', label: '本体模型', icon: <Network size={14} /> },
  { key: 'business', label: '业务建模', icon: <Building2 size={14} /> },
  { key: 'terms', label: '规范词表', icon: <Boxes size={14} /> },
  { key: 'shapes', label: '形状约束', icon: <ShieldCheck size={14} /> }
];

const KnowledgeBasePanel: React.FC = () => {
  const [activeTab, setActiveTab] = useState<KnowledgeTab>('model');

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

      {activeTab === 'model' && <OntologyPanel />}
      {activeTab === 'business' && <BusinessModelPanel />}
      {activeTab === 'terms' && <VocabularyPanel />}
      {activeTab === 'shapes' && <ShapesPanel />}
    </div>
  );
};

export default KnowledgeBasePanel;
