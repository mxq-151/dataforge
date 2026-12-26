/**
 * 资产管理面板（一级入口「资产管理」）
 *
 * ── 页签 ────────────────────────────────────────────────────
 * 六个模块级页签（第四个由「数据质量」模块并入，后三个为语义规约资产页签）：
 * - 资产概况：盘子与成本（环境×项目规模 + 质量规则覆盖四个指标、访问/空间 TOP100、
 *   资源/耗时 TOP50、任务延迟率、数据大小突增），见 AssetOverviewTab，默认落在本页签；
 * - 数据资产：已发布库表资源（按需读清单 + 点选详情）与发布快照（原语义管理「语义规约模型」页签整体迁入），见 SemspecPanel；
 * - 规则模板：内置/自定义校验 SQL 模板维护，见 TemplateTab（原数据质量模块）；
 * - 数据指标 / 清洗规则 / 质检规则：语义规约发布版的 Metric / CleaningRule+CleaningVersion /
 *   QualityRule 三类资产（需求流程生成的指标/清洗/质检提案签核发布后的读面），
 *   统一按业务域分组，见 SemspecAssetTab。
 *
 * ── 环境切换（模块级）───────────────────────────────────────
 * 页签条右侧是模块级环境切换器（生产 / 灰度 / 测试，默认生产），当前只作用于「资产概况」：
 * 切换后五块看板（含①的项目排行与占比环形图）重新取数。切换器状态由本面板持有，
 * `AssetOverviewTab` 是受控组件（只接 env、不持状态）。
 * 「数据资产」「规则模板」与三个语义规约资产页签读的都是发布版/定义数据，与库表环境无关，展示该切换器时隐藏。
 * 环境作为查询参数下推服务端（由服务端按库名后缀解析，前端不自行猜测环境），
 * 因此越权表不会因为换环境而出现 —— 环境只缩小「看哪一套」，不改变权限边界。
 */

import React, { useState } from 'react';
import { LayoutDashboard, Network, ScrollText, Gauge, SprayCan, ShieldCheck } from 'lucide-react';
import { DEFAULT_ASSET_ENV } from '../../api/assetCatalog';
import type { AssetEnvCode } from '../../api/assetCatalog';
import AssetEnvSwitch from './AssetEnvSwitch';
import AssetOverviewTab from './AssetOverviewTab';
import SemspecPanel from './SemspecPanel';
import SemspecAssetTab from './SemspecAssetTab';
import TemplateTab from '../data-quality/TemplateTab';
import './AssetCatalogPanel.css';

type AssetTabId = 'overview' | 'model' | 'template' | 'metric' | 'cleaning' | 'quality';

const MODULE_TABS: Array<{ id: AssetTabId; label: string; icon: React.ReactNode }> = [
  { id: 'overview', label: '资产概况', icon: <LayoutDashboard size={14} /> },
  { id: 'model', label: '数据资产', icon: <Network size={14} /> },
  { id: 'template', label: '规则模板', icon: <ScrollText size={14} /> },
  { id: 'metric', label: '数据指标', icon: <Gauge size={14} /> },
  { id: 'cleaning', label: '清洗规则', icon: <SprayCan size={14} /> },
  { id: 'quality', label: '质检规则', icon: <ShieldCheck size={14} /> }
];

/** 环境维度只作用于「资产概况」，其余页签与环境无关 */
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
        <SemspecPanel />
      ) : activeTab === 'template' ? (
        <div className="dq-panel__body">
          <TemplateTab />
        </div>
      ) : (
        <SemspecAssetTab kind={activeTab} />
      )}
    </div>
  );
};

export default AssetCatalogPanel;
