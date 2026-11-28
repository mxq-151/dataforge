/**
 * 资产管理面板（一级入口「资产管理」）
 *
 * ── 页签 ────────────────────────────────────────────────────
 * 三个模块级页签（后一个由「数据质量」模块并入）：
 * - 资产概况：盘子与成本（环境×项目规模 + 质量规则覆盖四个指标、访问/空间 TOP100、
 *   资源/耗时 TOP50、任务延迟率、数据大小突增），见 AssetOverviewTab，默认落在本页签；
 * - 数据资产：已发布库表资源（按需读清单 + 点选详情）与发布快照（原知识库「本体模型」页签整体迁入），见 OntologyPanel；
 * - 规则模板：内置/自定义校验 SQL 模板维护，见 TemplateTab（原数据质量模块）。
 *
 * ── 环境切换（模块级）───────────────────────────────────────
 * 页签条右侧是模块级环境切换器（生产 / 灰度 / 测试，默认生产），当前只作用于「资产概况」：
 * 切换后五块看板（含①的项目排行与占比环形图）重新取数。切换器状态由本面板持有，
 * `AssetOverviewTab` 是受控组件（只接 env、不持状态）。
 * 「数据资产」读的是全局已发布库表资源、「规则模板」是模板定义，二者与库表环境无关，展示该切换器时隐藏。
 * 环境作为查询参数下推服务端（由服务端按库名后缀解析，前端不自行猜测环境），
 * 因此越权表不会因为换环境而出现 —— 环境只缩小「看哪一套」，不改变权限边界。
 */

import React, { useState } from 'react';
import { LayoutDashboard, Network, ScrollText } from 'lucide-react';
import { DEFAULT_ASSET_ENV } from '../../api/assetCatalog';
import type { AssetEnvCode } from '../../api/assetCatalog';
import AssetEnvSwitch from './AssetEnvSwitch';
import AssetOverviewTab from './AssetOverviewTab';
import OntologyPanel from './OntologyPanel';
import TemplateTab from '../data-quality/TemplateTab';
import './AssetCatalogPanel.css';

type AssetTabId = 'overview' | 'model' | 'template';

const MODULE_TABS: Array<{ id: AssetTabId; label: string; icon: React.ReactNode }> = [
  { id: 'overview', label: '资产概况', icon: <LayoutDashboard size={14} /> },
  { id: 'model', label: '数据资产', icon: <Network size={14} /> },
  { id: 'template', label: '规则模板', icon: <ScrollText size={14} /> }
];

/** 环境维度只作用于「资产概况」，数据资产与规则模板与环境无关 */
const ENV_SCOPED_TABS: AssetTabId[] = ['overview'];

const AssetCatalogPanel: React.FC = () => {
  const [activeTab, setActiveTab] = useState<AssetTabId>('overview');
  /** 当前环境：模块级状态，只有资产概况消费；默认生产 */
  const [env, setEnv] = useState<AssetEnvCode>(DEFAULT_ASSET_ENV);

  return (
    <div className="ac-module">
      <div className="ac-module__bar">
        <nav className="ac-module__tabs" role="tablist">
          {MODULE_TABS.map(t => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={activeTab === t.id}
              className={`ac-module__tab ${activeTab === t.id ? 'ac-module__tab--active' : ''}`}
              onClick={() => setActiveTab(t.id)}
            >
              {t.icon}
              <span>{t.label}</span>
            </button>
          ))}
        </nav>
        {ENV_SCOPED_TABS.includes(activeTab) && <AssetEnvSwitch value={env} onChange={setEnv} />}
      </div>

      {activeTab === 'overview' ? (
        <AssetOverviewTab env={env} />
      ) : activeTab === 'model' ? (
        <OntologyPanel />
      ) : (
        <div className="dq-panel__body">
          <TemplateTab />
        </div>
      )}
    </div>
  );
};

export default AssetCatalogPanel;
