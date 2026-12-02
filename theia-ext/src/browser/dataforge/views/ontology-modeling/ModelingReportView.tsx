/**
 * 业务本体报告视图：按参考页 olist-business-ontology.html 的结构与视觉重写，
 * 但所有内容由当前会话的 ModelSpec 驱动，而不是参考页里的硬编码常量。
 *
 * - Hero 统计 → 洞察卡 → SVG 概念图 + 角色/业务域/建模要点 → 枚举个体 → 关系表；
 * - SVG 概念图直接复用编辑画布的节点坐标（含手动拖拽结果），连线曲线绕开节点；
 * - 进入报告时占用整个右侧区域，退出后回到可编辑画布。
 */

import React from 'react';
import type { ModelSpec, ModelSpecEntity } from '../../api/ontologyModeling';
import {
  DERIVATION_OPTIONS,
  NO_DOMAIN_KEY,
  cardinalityLabel,
  derivationLabel,
  derivationMeta,
  entityNatureLabel,
  entityNatureOf,
  primaryDomainOf,
  relationDerivation,
  uniqueRelationPairs
} from './ontologyModelSpec';
import { routeEdge } from './ontologyEdgeRouting';
import './ModelingReportView.css';

export interface ModelingReportViewProps {
  model: ModelSpec;
  /** 会话标题，用于 Hero 的 eyebrow / 主标题。 */
  title?: string;
  /** 与编辑画布共享的节点坐标（含用户手动拖拽结果），保证两种视图排布一致。 */
  layout: Record<string, { x: number; y: number }>;
  /** 连接数最高的中心概念。 */
  centerCode: string | null;
}

const REPORT_NODE_WIDTH = 204;
const REPORT_NODE_HEIGHT = 104;

const REPORT_DOMAIN_COLORS = ['#0d9488', '#2563eb', '#6d28d9', '#d97706', '#db2777', '#65a30d', '#0891b2', '#9333ea'];
const REPORT_DERIVATION_COLORS: Record<string, string> = {
  declared_fk: '#2563eb',
  identity_merge: '#a21caf',
  aggregation: '#0d9488',
  time_split: '#ea580c',
  value_enum: '#db2777',
  geo_rollup: '#65a30d',
  business_inference: '#64748b'
};

interface ReportNode {
  entity: ModelSpecEntity;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  domainChips: Array<{ label: string; color: string }>;
  note: string;
}

interface ReportEdge {
  id: string;
  from: string;
  to: string;
  label: string;
  color: string;
  marker: string;
  kind: 'relation' | 'hierarchy';
  path: string;
  labelX: number;
  labelY: number;
}

const leafOf = (assetId?: string): string => (assetId ? assetId.split('/').pop() || assetId : '');

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

const reportDomainColor = (model: ModelSpec, domainCode: string): string => {
  if (domainCode === NO_DOMAIN_KEY) {
    return '#64748b';
  }
  const index = model.domains.findIndex(domain => domain.domainCode === domainCode);
  return REPORT_DOMAIN_COLORS[(index >= 0 ? index : 0) % REPORT_DOMAIN_COLORS.length];
};

const reportDerivationColor = (derivation: string): string =>
  REPORT_DERIVATION_COLORS[derivation] ?? REPORT_DERIVATION_COLORS.business_inference;

const noteOf = (entity: ModelSpecEntity): string => {
  const enumCount = entity.enumIndividuals?.length ?? 0;
  if (enumCount > 0) {
    return `${enumCount} 个个体`;
  }
  if (entity.abstract === true) {
    return '抽象概念，不直接实例化';
  }
  if (entityNatureOf(entity) === 'role') {
    return '交易角色';
  }
  if (entity.derivationKind) {
    return derivationLabel(entity.derivationKind);
  }
  return leafOf(entity.representedBy[0]) || entityNatureLabel(entityNatureOf(entity));
};

interface ReportLayout {
  nodes: ReportNode[];
  width: number;
  height: number;
}

/** 报告图直接复用编辑画布（含手动拖拽）的坐标，只换成报告节点尺寸，保证两视图排布一致。 */
const buildReportNodes = (model: ModelSpec, layout: Record<string, { x: number; y: number }>): ReportLayout => {
  const padding = 40;
  let maxX = 0;
  let maxY = 0;
  const nodes: ReportNode[] = model.entities.map(entity => {
    const point = layout[entity.entityCode] ?? { x: 0, y: 0 };
    maxX = Math.max(maxX, point.x + REPORT_NODE_WIDTH);
    maxY = Math.max(maxY, point.y + REPORT_NODE_HEIGHT);
    return {
      entity,
      x: point.x,
      y: point.y,
      width: REPORT_NODE_WIDTH,
      height: REPORT_NODE_HEIGHT,
      color: reportDomainColor(model, primaryDomainOf(entity)),
      domainChips: entity.domainCodes.slice(0, 3).map(code => ({
        label: model.domains.find(domain => domain.domainCode === code)?.name ?? code,
        color: reportDomainColor(model, code)
      })),
      note: noteOf(entity)
    };
  });
  return { nodes, width: Math.max(maxX + padding, 480), height: Math.max(maxY + padding, 360) };
};

const overlaps = (
  left: { x1: number; y1: number; x2: number; y2: number },
  right: { x1: number; y1: number; x2: number; y2: number }
): boolean => left.x1 < right.x2 && left.x2 > right.x1 && left.y1 < right.y2 && left.y2 > right.y1;

const ModelingReportView: React.FC<ModelingReportViewProps> = ({ model, title, layout, centerCode }) => {
  const [filter, setFilter] = React.useState<string>('all');
  const [hovered, setHovered] = React.useState<string | null>(null);

  const pairs = React.useMemo(() => uniqueRelationPairs(model), [model]);
  const entityByCode = new Map(model.entities.map(entity => [entity.entityCode, entity] as const));
  const individualCount = model.entities.reduce((sum, entity) => sum + (entity.enumIndividuals?.length ?? 0), 0);
  const hierarchyCount = model.entities.reduce((sum, entity) => sum + (entity.subClassOf?.length ?? 0), 0);
  const enumEntities = model.entities.filter(entity => (entity.enumIndividuals?.length ?? 0) > 0);
  const tableCount = new Set(model.entities.flatMap(entity => entity.representedBy)).size;
  const declaredCount = pairs.filter(({ relation }) => relationDerivation(relation) === 'declared_fk').length;
  const derivedCount = pairs.length - declaredCount;
  const usedDerivations = DERIVATION_OPTIONS.filter(option =>
    pairs.some(({ relation }) => relationDerivation(relation) === option.value)
  );

  const { nodes, width, height } = React.useMemo(() => buildReportNodes(model, layout), [model, layout]);
  const nodeByCode = React.useMemo(
    () => new Map(nodes.map(node => [node.entity.entityCode, node] as const)),
    [nodes]
  );

  const edges = React.useMemo<ReportEdge[]>(() => {
    const route = (
      fromCode: string,
      toCode: string
    ): { path: string; labelX: number; labelY: number } => {
      const from = nodeByCode.get(fromCode);
      const to = nodeByCode.get(toCode);
      if (!from || !to) {
        return { path: '', labelX: 0, labelY: 0 };
      }
      const obstacles = nodes
        .filter(node => node.entity.entityCode !== fromCode && node.entity.entityCode !== toCode)
        .map(node => ({ x: node.x, y: node.y, width: node.width, height: node.height }));
      return routeEdge(from, to, obstacles, { padding: 8, cornerRadius: 20 });
    };

    const relationEdges: ReportEdge[] = pairs
      .filter(({ relation }) => nodeByCode.has(relation.fromEntity) && nodeByCode.has(relation.toEntity))
      .map(({ relation }) => {
        const derivation = relationDerivation(relation);
        const routed = route(relation.fromEntity, relation.toEntity);
        return {
          id: relation.relationCode,
          from: relation.fromEntity,
          to: relation.toEntity,
          label: relation.name || relation.relationCode,
          color: reportDerivationColor(derivation),
          marker: derivation,
          kind: 'relation',
          ...routed
        };
      });
    const hierarchyEdges: ReportEdge[] = model.entities.flatMap(entity =>
      (entity.subClassOf ?? [])
        .filter(parent => nodeByCode.has(parent) && nodeByCode.has(entity.entityCode))
        .map(parent => {
          const routed = route(entity.entityCode, parent);
          return {
            id: `subclass:${entity.entityCode}->${parent}`,
            from: entity.entityCode,
            to: parent,
            label: '⊑',
            color: '#64748b',
            marker: 'subclass',
            kind: 'hierarchy' as const,
            ...routed
          };
        })
    );
    return [...hierarchyEdges, ...relationEdges];
  }, [pairs, model.entities, nodeByCode, nodes]);

  const titleBase = (title || '').replace(/^本体建模\s*/, '').trim();
  const displayBase = titleBase
    ? titleBase
        .split(/[_\s-]+/)
        .filter(Boolean)
        .map(part => (part.length <= 3 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
        .join(' ')
    : '';
  const kicker = `BUSINESS ONTOLOGY${displayBase ? ` · ${displayBase.toUpperCase()}` : ''}`;
  const heading = displayBase ? `${displayBase} 业务本体 · 概念与关系图谱` : '业务本体 · 概念与关系图谱';

  const identityEntity = model.entities.find(entity => entity.derivationKind === 'identity_merge');
  const timeEntity = model.entities.find(entity => entity.derivationKind === 'time_split');
  const roleEntities = model.entities.filter(entity => entityNatureOf(entity) === 'role');
  const abstractEntities = model.entities.filter(entity => entity.abstract === true || entityNatureOf(entity) === 'abstract');

  const insightCards: Array<{ tone: string; tag: string; title: string; desc: string }> = [];
  if (identityEntity) {
    insightCards.push({
      tone: 'merge',
      tag: '概念归并',
      title: `${identityEntity.name}：按业务标识归并`,
      desc: clip(identityEntity.derivationNote || `${identityEntity.name}由多个订单级记录归并而来。`, 74)
    });
  }
  if (roleEntities.length > 0) {
    insightCards.push({
      tone: 'role',
      tag: '角色拆分',
      title: '主体与交易角色分离',
      desc: clip(
        `${abstractEntities.map(entity => entity.name).join(' / ') || '主体'} 与 ${roleEntities
          .map(entity => entity.name)
          .join(' / ')} 分层，角色关系不混入主体定义。`,
        74
      )
    });
  }
  insightCards.push({
    tone: 'rel',
    tag: '关系重构',
    title: '外键不等于业务关系',
    desc: `${pairs.length} 组对象属性里只有 ${declaredCount} 组直接来自声明外键，其余 ${derivedCount} 组由归并、聚合、拆分、枚举或地理推演得到。`
  });
  if (timeEntity) {
    insightCards.push({
      tone: 'time',
      tag: '时间拆分',
      title: '交易与过程分开建模',
      desc: clip(timeEntity.derivationNote || `${timeEntity.name}由订单时间列拆出，可独立分析时效。`, 74)
    });
  }
  const visibleInsights = insightCards.slice(0, 4);

  const childrenOf = new Map<string, string[]>();
  const hierarchyCodes = new Set<string>();
  model.entities.forEach(entity => {
    const parents = (entity.subClassOf ?? []).filter(code => entityByCode.has(code));
    if (parents.length === 0) {
      return;
    }
    hierarchyCodes.add(entity.entityCode);
    parents.forEach(parent => {
      hierarchyCodes.add(parent);
      childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), entity.entityCode]);
    });
  });
  const hierarchyRoots = [...hierarchyCodes].filter(
    code => !(entityByCode.get(code)?.subClassOf ?? []).some(parent => hierarchyCodes.has(parent))
  );

  const roleOf = (entityCode: string): ModelSpecEntity | undefined => {
    const pair = pairs.find(({ relation }) => {
      if (relationDerivation(relation) !== 'business_inference') {
        return false;
      }
      return relation.fromEntity === entityCode || relation.toEntity === entityCode;
    });
    if (!pair) {
      return undefined;
    }
    const otherCode =
      pair.relation.fromEntity === entityCode ? pair.relation.toEntity : pair.relation.fromEntity;
    const other = entityByCode.get(otherCode);
    return other && entityNatureOf(other) === 'role' ? other : undefined;
  };

  const domainStats = model.domains.map((domain, index) => {
    const members = model.entities.filter(entity => entity.domainCodes.indexOf(domain.domainCode) !== -1);
    return {
      ...domain,
      color: REPORT_DOMAIN_COLORS[index % REPORT_DOMAIN_COLORS.length],
      count: members.length,
      members: members.map(entity => entity.name || entity.entityCode).join(' / ')
    };
  });
  const unassigned = model.entities.filter(entity => entity.domainCodes.length === 0).length;

  const visibleRows = filter === 'all' ? pairs : pairs.filter(({ relation }) => relationDerivation(relation) === filter);
  const filterCounts = new Map<string, number>();
  pairs.forEach(({ relation }) => {
    const derivation = relationDerivation(relation);
    filterCounts.set(derivation, (filterCounts.get(derivation) ?? 0) + 1);
  });

  const markerColors: Record<string, string> = {
    ...REPORT_DERIVATION_COLORS,
    subclass: '#64748b'
  };

  // 自动布局下连线较密：长连线保留标签，短连线与压到节点/其他标签上的标签只在悬停时显示。
  const nodeRects = nodes.map(node => ({
    x1: node.x,
    y1: node.y,
    x2: node.x + node.width,
    y2: node.y + node.height
  }));
  const placedLabelRects: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];

  return (
    <div className="om-report">
      <div className="om-report__page">
        <header className="omr-hero">
          <div>
            <div className="omr-eyebrow">{kicker}</div>
            <h1>{heading}</h1>
            <p className="omr-sub">
              依据当前建模会话的 ModelSpec 生成：合并互为反向的关系，以连接最多的概念为中心按连接强度向外发散，同域概念相邻成扇区，并用颜色标注每条对象属性的推导方式。
            </p>
          </div>
          <div className="omr-stats">
            <div className="omr-stat"><b>{model.entities.length}</b>业务概念</div>
            <div className="omr-stat"><b>{hierarchyCount}</b>子类关系</div>
            <div className="omr-stat"><b>{pairs.length}</b>对象属性</div>
            <div className="omr-stat"><b>{usedDerivations.length}</b>推导方式</div>
            <div className="omr-stat"><b>{individualCount}</b>枚举个体</div>
            <div className="omr-stat"><b>{model.domains.length}</b>业务域</div>
          </div>
        </header>

        {visibleInsights.length > 0 && (
          <section className="omr-insights">
            {visibleInsights.map(insight => (
              <div className="omr-insight" key={insight.tag}>
                <span className={`omr-tag omr-tag--${insight.tone}`}>{insight.tag}</span>
                <h3>{insight.title}</h3>
                <p>{insight.desc}</p>
              </div>
            ))}
          </section>
        )}

        <section className="omr-main-grid">
          <div className="omr-panel omr-graph-panel">
            <div className="omr-panel-head">
              <div>
                <div className="omr-kicker">CONCEPT MAP · {nodes.length} CONCEPTS</div>
                <h2>概念与关系</h2>
              </div>
              <div className="omr-hint">中心 = 连接最多的概念 · 连线绕开节点 · 悬停高亮</div>
            </div>
            <div className="omr-graph-legend">
              {DERIVATION_OPTIONS.map(option => (
                <span key={option.value}>
                  <i className="omr-sw" style={{ background: reportDerivationColor(option.value) }} />
                  {option.label}
                </span>
              ))}
              <span><i className="omr-sw" style={{ background: '#64748b' }} />子类</span>
            </div>
            <div className="omr-svg-wrap">
              <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="业务本体概念与关系图">
                <defs>
                  {Object.entries(markerColors).map(([key, color]) => (
                    <marker
                      key={key}
                      id={`omr-arw-${key}`}
                      markerWidth={8}
                      markerHeight={8}
                      refX={7}
                      refY={4}
                      orient="auto"
                      markerUnits="userSpaceOnUse"
                    >
                      <path d="M0,0 L8,4 L0,8 Z" fill={color} />
                    </marker>
                  ))}
                </defs>
                <rect width={width} height={height} fill="#fbfdff" />
                {edges.map(edge => {
                  const from = nodeByCode.get(edge.from);
                  const to = nodeByCode.get(edge.to);
                  if (!from || !to) {
                    return null;
                  }
                  const incident = !hovered || edge.from === hovered || edge.to === hovered;
                  const dim = hovered !== null && !incident;
                  const hot = hovered !== null && incident;
                  const labelX = edge.labelX;
                  const labelY = edge.labelY;
                  const labelWidth = edge.label.length * 10.6 + 8;
                  const labelRect = {
                    x1: labelX - labelWidth / 2,
                    y1: labelY - 9,
                    x2: labelX + labelWidth / 2,
                    y2: labelY + 5
                  };
                  let labelVisible = !dim;
                  if (labelVisible) {
                    const clash =
                      nodeRects.some(rect => overlaps(rect, labelRect)) ||
                      placedLabelRects.some(rect => overlaps(rect, labelRect));
                    if (clash && !hot) {
                      labelVisible = false;
                    } else {
                      placedLabelRects.push(labelRect);
                    }
                  }
                  return (
                    <g key={edge.id} className={dim ? 'omr-edge-group omr-edge-group--dim' : 'omr-edge-group'}>
                      <path
                        className={`omr-edge${hot ? ' omr-edge--hot' : ''}${dim ? ' omr-edge--dim' : ''}`}
                        d={edge.path}
                        stroke={edge.color}
                        markerEnd={`url(#omr-arw-${edge.marker})`}
                      />
                      {labelVisible && (
                        <text
                          className={`omr-edge-label${dim ? ' omr-edge-label--dim' : ''}`}
                          x={labelX}
                          y={labelY}
                          textAnchor="middle"
                          fill={edge.color}
                        >
                          {edge.label}
                        </text>
                      )}
                    </g>
                  );
                })}
                {nodes.map(node => {
                  const dim = hovered !== null && hovered !== node.entity.entityCode;
                  const isCenter = node.entity.entityCode === centerCode;
                  return (
                    <g
                      key={node.entity.entityCode}
                      className={`omr-node${dim ? ' omr-node--dim' : ''}${isCenter ? ' omr-node--center' : ''}`}
                      transform={`translate(${node.x},${node.y})`}
                      onMouseEnter={() => setHovered(node.entity.entityCode)}
                      onMouseLeave={() => setHovered(null)}
                    >
                      <title>
                        {`${node.entity.name}（${node.entity.entityCode}）\n业务域：${node.domainChips
                          .map(chip => chip.label)
                          .join('、') || '未归属'}${node.note ? `\n${node.note}` : ''}`}
                      </title>
                      <rect className="omr-card" width={node.width} height={node.height} rx={13} />
                      <rect className="omr-accent" x={0} y={12} width={4} height={node.height - 24} rx={2} fill={node.color} />
                      <text className="omr-node-title" x={16} y={30}>{node.entity.name}</text>
                      <text className="omr-node-iri" x={16} y={47}>obl:{node.entity.entityCode}</text>
                      {isCenter && (
                        <text className="omr-center-tag" x={node.width - 14} y={17} textAnchor="end">中心</text>
                      )}
                      {node.domainChips.map((chip, index) => {
                        const x = 16 + index * 50;
                        return (
                          <g key={`${chip.label}-${index}`}>
                            <rect
                              className="omr-domain-chip"
                              x={x}
                              y={54}
                              width={44}
                              height={18}
                              rx={9}
                              fill={`${chip.color}1a`}
                              stroke={`${chip.color}55`}
                            />
                            <text className="omr-domain-chip-text" x={x + 22} y={67} textAnchor="middle" fill={chip.color}>
                              {chip.label}
                            </text>
                          </g>
                        );
                      })}
                      <text className="omr-node-note" x={16} y={node.height - 8}>{node.note}</text>
                    </g>
                  );
                })}
              </svg>
            </div>
          </div>

          <aside className="omr-side">
            <div className="omr-panel omr-side-card">
              <div className="omr-kicker">ROLE SPLIT</div>
              <h2>角色与子类</h2>
              <div className="omr-role-tree">
                {hierarchyRoots.length === 0 && <div className="omr-side-note">当前模型没有子类层级。</div>}
                {hierarchyRoots.map(root => {
                  const rootEntity = entityByCode.get(root);
                  if (!rootEntity) {
                    return null;
                  }
                  const rootNature = entityNatureOf(rootEntity);
                  return (
                    <React.Fragment key={root}>
                      <div className="omr-tree-row">
                        <span className={`omr-role-chip omr-role-chip--${rootNature}`}>
                          {rootEntity.name} {rootEntity.entityCode}
                        </span>
                      </div>
                      {(childrenOf.get(root) ?? []).map((childCode, index, list) => {
                        const child = entityByCode.get(childCode);
                        if (!child) {
                          return null;
                        }
                        const role = roleOf(childCode);
                        return (
                          <div className="omr-tree-row omr-tree-row--child" key={childCode}>
                            <span className="omr-tree-line">{index === list.length - 1 ? '└─' : '├─'}</span>
                            <span className="omr-role-chip omr-role-chip--entity">{child.name} {child.entityCode}</span>
                            {role && (
                              <>
                                <span className="omr-tree-arrow">—承担→</span>
                                <span className="omr-role-chip omr-role-chip--role">{role.name} {role.entityCode}</span>
                              </>
                            )}
                          </div>
                        );
                      })}
                    </React.Fragment>
                  );
                })}
              </div>
              <p className="omr-side-note">
                子类来自 ModelSpec 的 subClassOf；角色通过业务推演关系关联到主体，不混入主体定义。
              </p>
            </div>

            <div className="omr-panel omr-side-card">
              <div className="omr-kicker">DOMAINS</div>
              <h2>业务域</h2>
              <div className="omr-domain-list">
                {domainStats.map(domain => (
                  <div className="omr-domain-row" key={domain.domainCode} title={domain.members || '暂无成员'}>
                    <i style={{ background: domain.color }} />
                    <b>{domain.name || domain.domainCode}</b>
                    <span className="omr-domain-count">{domain.count} 个概念</span>
                  </div>
                ))}
                {unassigned > 0 && (
                  <div className="omr-domain-row" title="尚未归属业务域的概念">
                    <i style={{ background: '#64748b' }} />
                    <b>未归属</b>
                    <span className="omr-domain-count">{unassigned} 个概念</span>
                  </div>
                )}
              </div>
              <p className="omr-side-note">同一概念可归属多个域；节点上的彩色标签对应这里的业务域。</p>
            </div>

            <div className="omr-panel omr-side-card">
              <div className="omr-kicker">MODELLING NOTES</div>
              <h2>建模要点</h2>
              <ul className="omr-notes">
                <li>
                  <b>{model.entities.length} 个概念</b>，{tableCount} 张来源表只作证据，不是 {tableCount} 个类。
                </li>
                {identityEntity && (
                  <li>
                    按业务标识归并：<b>{identityEntity.name}</b>
                    {identityEntity.derivationNote ? `，${clip(identityEntity.derivationNote, 44)}` : '。'}
                  </li>
                )}
                {roleEntities.length > 0 && (
                  <li>
                    主体与角色分离：<b>{roleEntities.map(entity => entity.name).join(' / ')}</b> 通过角色关系关联。
                  </li>
                )}
                <li>
                  {pairs.length} 组对象属性（{model.relations.length} 条含反向）中，<b>{declaredCount} 组</b>直接来自声明外键，其余 {derivedCount} 组为推导。
                </li>
              </ul>
            </div>
          </aside>
        </section>

        {enumEntities.length > 0 && (
          <section className="omr-enum-grid">
            {enumEntities.map(entity => {
              const individuals = entity.enumIndividuals ?? [];
              const active = individuals.filter(individual => !individual.terminal);
              const terminal = individuals.filter(individual => individual.terminal);
              const flow = terminal.length > 0;
              return (
                <div className="omr-panel omr-enum-panel" key={entity.entityCode}>
                  <div className="omr-panel-head">
                    <div>
                      <div className="omr-kicker">
                        {entity.entityCode.replace(/_/g, ' ').toUpperCase()} · {individuals.length} INDIVIDUALS
                      </div>
                      <h2>{entity.name}个体</h2>
                    </div>
                    <div className="omr-hint">由枚举列提升</div>
                  </div>
                  {flow ? (
                    <div className="omr-status-flow">
                      {active.map((individual, index) => (
                        <React.Fragment key={individual.code}>
                          <span className="omr-status-chip">
                            {individual.label}
                            <small>{individual.code}</small>
                          </span>
                          {index < active.length - 1 && <span className="omr-flow-arrow">→</span>}
                        </React.Fragment>
                      ))}
                    </div>
                  ) : (
                    <div className="omr-method-grid">
                      {active.map(individual => (
                        <span className="omr-method-chip" key={individual.code}>
                          {individual.label}
                          <small>{individual.code}</small>
                        </span>
                      ))}
                    </div>
                  )}
                  {terminal.length > 0 && (
                    <div className="omr-terminal-row">
                      <span className="omr-terminal-label">终态</span>
                      {terminal.map(individual => (
                        <span className="omr-terminal-chip" key={individual.code}>
                          {individual.label}
                          <small>{individual.code}</small>
                        </span>
                      ))}
                    </div>
                  )}
                  <p className="omr-enum-note">
                    {entity.derivationNote || `由 ${entity.name} 的枚举取值提升为概念个体。`}
                  </p>
                </div>
              );
            })}
          </section>
        )}

        <section className="omr-panel omr-relations">
          <div className="omr-panel-head">
            <div>
              <div className="omr-kicker">OBJECT PROPERTIES · {pairs.length}</div>
              <h2>对象属性与推导来源</h2>
            </div>
            <div className="omr-filters">
              <button
                type="button"
                className={`omr-filter-btn${filter === 'all' ? ' omr-filter-btn--active' : ''}`}
                onClick={() => setFilter('all')}
              >
                全部<span className="omr-filter-n">{pairs.length}</span>
              </button>
              {DERIVATION_OPTIONS.filter(option => (filterCounts.get(option.value) ?? 0) > 0).map(option => (
                <button
                  type="button"
                  key={option.value}
                  className={`omr-filter-btn${filter === option.value ? ' omr-filter-btn--active' : ''}`}
                  onClick={() => setFilter(option.value)}
                >
                  {option.label}
                  <span className="omr-filter-n">{filterCounts.get(option.value) ?? 0}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="omr-table-wrap">
            <table className="omr-table">
              <thead>
                <tr>
                  <th style={{ width: '22%' }}>业务关系</th>
                  <th style={{ width: '24%' }}>起点 → 终点</th>
                  <th style={{ width: '38%' }}>推导方式</th>
                  <th>基数</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map(({ relation, inverse }) => {
                  const derivation = relationDerivation(relation);
                  const meta = derivationMeta(derivation);
                  const color = reportDerivationColor(derivation);
                  return (
                    <tr key={relation.relationCode}>
                      <td>
                        <span className="omr-rel-name">{relation.name || relation.relationCode}</span>
                        <span className="omr-rel-id">{relation.relationCode}</span>
                        {inverse && <span className="omr-rel-id">↔ {inverse.name || inverse.relationCode}</span>}
                      </td>
                      <td>
                        <span className="omr-endpoint">
                          {entityByCode.get(relation.fromEntity)?.name ?? relation.fromEntity}
                        </span>
                        <span className="omr-arrow"> → </span>
                        <span className="omr-endpoint">
                          {entityByCode.get(relation.toEntity)?.name ?? relation.toEntity}
                        </span>
                      </td>
                      <td>
                        <span className="omr-badge" style={{ background: `${color}1a`, color }}>
                          {meta.label}
                        </span>
                        <span className="omr-badge-desc">{meta.hint}</span>
                      </td>
                      <td className="omr-card-cell">{cardinalityLabel(relation.cardinality)}</td>
                    </tr>
                  );
                })}
                {visibleRows.length === 0 && (
                  <tr>
                    <td colSpan={4} className="omr-empty-cell">该推导方式下暂无关系。</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="omr-table-note">
            当前展示 {pairs.length} 组合并后的对象属性（原始 {model.relations.length} 条，含互为反向的两条）；其中声明外键 {declaredCount} 组，推导 {derivedCount} 组。
          </p>
        </section>

        <footer className="omr-footer">
          <b>读图说明：</b>图中展示全部 {model.entities.length} 个业务概念与 {pairs.length} 组主要关系；角色层级、枚举个体与全部对象属性分别在侧栏、枚举面板和关系表中展开。
          箭头指向关系的目标端，颜色表示推导方式；节点位置以连接最多的概念为中心按连接强度向外发散，同域概念尽量相邻；连线曲线绕开概念卡片，悬停节点可高亮相关关系。
        </footer>
      </div>
    </div>
  );
};

export default ModelingReportView;
