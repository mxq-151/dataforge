/**
 * 业务本体建模画布：以连接最多的实体为中心、按连接强度向外发散的实体卡片 + 去重后的关系连线。
 *
 * 可读性目标（对齐参考图）：
 * - 连接最多的实体居中，其余按 BFS 层级成圈，同域实体在圈上连续成扇区；
 * - 连线用曲线绕开实体卡片，避免穿过节点；
 * - 节点内只保留「名称 / 编码 / 种类 / 域 / 关键属性 / 规模」；
 * - 互为反向的两条关系默认合并，只画一次；图例可直接按推导方式筛选；
 * - 选中实体时只高亮其相关关系，其余淡化，避免 40 条线挤在一起；
 * - 左上角固定图例：业务域配色 + 关系分类 + 规模统计。
 *
 * 画布只是 ModelSpec 的投影；拖拽位置写入本地 layout，点击/拖把手通过回调交给工作台。
 */

import React from 'react';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type ReactFlowInstance
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Pencil } from 'lucide-react';
import type { ModelSpec, ModelSpecEntity, ValidationIssue } from '../../api/ontologyModeling';
import {
  DERIVATION_OPTIONS,
  ENTITY_NODE_HEIGHT,
  ENTITY_NODE_WIDTH,
  NO_DOMAIN_KEY,
  cardinalityLabel,
  derivationMeta,
  domainColor,
  entityKindLabel,
  entityNatureLabel,
  entityNatureOf,
  isDerivedEntity,
  primaryDomainOf,
  relationDerivation,
  uniqueRelationPairs
} from './ontologyModelSpec';
import { routeEdge } from './ontologyEdgeRouting';

export interface EntityNodeData extends Record<string, unknown> {
  entity: ModelSpecEntity;
  /** 打开节点编辑弹窗。 */
  onEdit: () => void;
  domainNames: string[];
  domainColors: string[];
  domainColor: string;
  issueCount: number;
  provisional: boolean;
  relationCount: number;
  tableNames: string[];
  natureLabel: string;
  nature: string;
  derivationLabel: string;
  derivationColor: string;
  enumCount: number;
  subClassCount: number;
  /** 连接数最高的中心概念。 */
  isHub: boolean;
}

const KIND_STYLE: Record<string, string> = {
  master: 'om-node__kind--master',
  event: 'om-node__kind--event',
  reference: 'om-node__kind--reference',
  relationship: 'om-node__kind--relationship'
};

const attributeRoleLabel = (entity: ModelSpecEntity, attributeCode: string, role?: string | null): string => {
  if (entity.naturalKey.indexOf(attributeCode) !== -1) {
    return '自然键';
  }
  if (role === 'measure') {
    return '度量';
  }
  if (role === 'descriptor') {
    return '描述';
  }
  return '';
};

const EntityNode: React.FC<NodeProps> = ({ data, selected }) => {
  const node = data as EntityNodeData;
  const entity = node.entity;
  // 关键属性优先自然键，其次定义顺序，最多展示 3 条
  const attributes = [...entity.attributes].sort((left, right) => {
    const leftKey = entity.naturalKey.indexOf(left.attributeCode) !== -1 ? 0 : 1;
    const rightKey = entity.naturalKey.indexOf(right.attributeCode) !== -1 ? 0 : 1;
    return leftKey - rightKey;
  });
  const keyAttributes = attributes.slice(0, 3);
  const rest = attributes.length - keyAttributes.length;
  const showNature = node.nature !== 'physical';

  return (
    <div
      className={`om-node ${selected ? 'om-node--selected' : ''} ${node.provisional ? 'om-node--provisional' : ''} ${
        node.isHub ? 'om-node--hub' : ''
      }`}
    >
      <Handle type="target" position={Position.Left} id="in-left" className="om-node__handle om-node__handle--in-left" />
      <Handle type="source" position={Position.Left} id="out-left" className="om-node__handle om-node__handle--out-left" />
      <div className="om-node__band" style={{ background: node.domainColor }} />
      <div className="om-node__body">
        <div className="om-node__title-row">
          <span className="om-node__title" title={entity.name}>
            {entity.name}
          </span>
          <span className={`om-node__kind ${KIND_STYLE[entity.entityKind ?? 'event'] ?? ''}`}>{entityKindLabel(entity.entityKind)}</span>
          {node.isHub && <span className="om-node__hub">中心</span>}
          <button
            type="button"
            className="om-node__edit nodrag"
            title="编辑节点"
            onMouseDown={event => event.stopPropagation()}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => {
              event.stopPropagation();
              node.onEdit();
            }}
          >
            <Pencil size={11} />
          </button>
        </div>
        <div className="om-node__code">obl:{entity.entityCode}</div>
        {(showNature || entity.derivationKind) && (
          <div className="om-node__nature">
            {showNature && (
              <span className={`om-node__nature-badge om-node__nature-badge--${node.nature}`}>{node.natureLabel}</span>
            )}
            {entity.derivationKind && (
              <span className="om-node__derivation" style={{ color: node.derivationColor }}>
                {node.derivationLabel}
              </span>
            )}
            {node.enumCount > 0 && <span className="om-node__nature-meta">{node.enumCount} 个体</span>}
            {node.subClassCount > 0 && <span className="om-node__nature-meta">⊑ {node.subClassCount} 父类</span>}
          </div>
        )}
        <div className="om-node__chips">
          {node.domainNames.length === 0 && <span className="om-node__chip om-node__chip--muted">未归属业务域</span>}
          {node.domainNames.map((name, index) => (
            <span className="om-node__chip" key={`${name}-${index}`}>
              <i style={{ background: node.domainColors[index] ?? node.domainColor }} />
              {name}
            </span>
          ))}
        </div>
        <div className="om-node__divider" />
        <div className="om-node__attrs">
          {node.enumCount > 0 ? (
            <div className="om-node__enum">
              {(entity.enumIndividuals ?? []).slice(0, 4).map(individual => (
                <span className={`om-node__enum-chip ${individual.terminal ? 'om-node__enum-chip--terminal' : ''}`} key={individual.code}>
                  {individual.label}
                </span>
              ))}
              {node.enumCount > 4 && <span className="om-node__attr-more">+ {node.enumCount - 4}</span>}
            </div>
          ) : (
            <>
              {keyAttributes.length === 0 && <div className="om-node__attr-empty">抽象概念 · 无直接属性</div>}
              {keyAttributes.map(attribute => {
                const role = attributeRoleLabel(entity, attribute.attributeCode, attribute.role);
                return (
                  <div className="om-node__attr" key={attribute.attributeCode}>
                    <span className="om-node__attr-name">{attribute.name}</span>
                    {role && <span className="om-node__attr-role">{role}</span>}
                  </div>
                );
              })}
              {rest > 0 && <div className="om-node__attr-more">+ {rest} 个属性</div>}
            </>
          )}
        </div>
        <div className="om-node__foot">
          <span>
            {entity.attributes.length} 属性 · {node.relationCount} 关系
          </span>
          {node.tableNames.length > 0 && (
            <span className="om-node__table" title={node.tableNames.join(', ')}>
              {node.tableNames[0]}
            </span>
          )}
        </div>
        {(node.provisional || node.issueCount > 0) && (
          <div className="om-node__badges">
            {node.provisional && <span className="om-node__badge om-node__badge--warn">占位</span>}
            {node.issueCount > 0 && <span className="om-node__badge om-node__badge--issue">{node.issueCount} 问题</span>}
          </div>
        )}
      </div>
      <Handle type="source" position={Position.Right} id="out-right" className="om-node__handle om-node__handle--out-right" />
      <Handle type="target" position={Position.Right} id="in-right" className="om-node__handle om-node__handle--in-right" />
    </div>
  );
};

interface RoutedEdgeData extends Record<string, unknown> {
  path: string;
  labelX: number;
  labelY: number;
  labelColor: string;
  labelOpacity: number;
}

/** 绕过节点的曲线连线；标签直接画在 SVG 里，随画布缩放。 */
const RoutedEdge: React.FC<EdgeProps> = ({ id, style, markerEnd, label, data }) => {
  const routed = data as RoutedEdgeData | undefined;
  if (!routed?.path) {
    return null;
  }
  return (
    <>
      <BaseEdge id={id} path={routed.path} style={style} markerEnd={markerEnd} />
      {label && (
        <text
          className="om-edge-label"
          x={routed.labelX}
          y={routed.labelY}
          textAnchor="middle"
          dominantBaseline="middle"
          fill={routed.labelColor}
          opacity={routed.labelOpacity}
        >
          {label}
        </text>
      )}
    </>
  );
};

const nodeTypes = { entity: EntityNode };
const edgeTypes = { routed: RoutedEdge };

export interface ModelingCanvasProps {
  model: ModelSpec;
  layout: Record<string, { x: number; y: number }>;
  selection: { kind: 'entity' | 'relation'; code: string } | null;
  issues: ValidationIssue[];
  onSelect: (selection: { kind: 'entity' | 'relation'; code: string } | null) => void;
  onMoveEntity: (entityCode: string, position: { x: number; y: number }) => void;
  onCreateRelation: (fromEntity: string, toEntity: string) => void;
  onEditEntity: (entityCode: string) => void;
  onEditRelation: (relationCode: string) => void;
  /** 连接数最高的中心概念，由工作区统一计算，画布与报告保持一致。 */
  centerCode?: string | null;
}

const entityIssueCount = (issues: ValidationIssue[], model: ModelSpec, entityCode: string): number => {
  const index = model.entities.findIndex(entity => entity.entityCode === entityCode);
  return issues.filter(issue => issue.entityCode === entityCode || issue.path.startsWith(`/entities/${index}/`)).length;
};

const leafOf = (assetId: string): string => assetId.split('/').pop() || assetId;

const ModelingCanvas: React.FC<ModelingCanvasProps> = ({
  model,
  layout,
  selection,
  issues,
  onSelect,
  onMoveEntity,
  onCreateRelation,
  onEditEntity,
  onEditRelation,
  centerCode
}) => {
  const [derivationFilter, setDerivationFilter] = React.useState<string>('all');
  const [zoom, setZoom] = React.useState(1);
  const domainName = (code: string): string =>
    code === NO_DOMAIN_KEY ? '未归属业务域' : model.domains.find(domain => domain.domainCode === code)?.name ?? code;
  const colorOfDomain = (code: string): string => {
    if (code === NO_DOMAIN_KEY) {
      return '#64748b';
    }
    const index = model.domains.findIndex(domain => domain.domainCode === code);
    return domainColor(index >= 0 ? index : 0);
  };
  const colorOfDomains = (codes: string[]): string => colorOfDomain(codes[0] ?? '');

  const pairs = React.useMemo(() => uniqueRelationPairs(model), [model]);

  const relationCounts = React.useMemo(() => {
    const counts = new Map<string, number>();
    pairs.forEach(({ relation }) => {
      counts.set(relation.fromEntity, (counts.get(relation.fromEntity) ?? 0) + 1);
      counts.set(relation.toEntity, (counts.get(relation.toEntity) ?? 0) + 1);
    });
    return counts;
  }, [pairs]);

  const derivationCounts = React.useMemo(() => {
    const counts = new Map<string, number>();
    pairs.forEach(({ relation }) => {
      const derivation = relationDerivation(relation);
      counts.set(derivation, (counts.get(derivation) ?? 0) + 1);
    });
    return counts;
  }, [pairs]);

  const visiblePairs = React.useMemo(
    () =>
      derivationFilter === 'all'
        ? pairs
        : pairs.filter(({ relation }) => relationDerivation(relation) === derivationFilter),
    [pairs, derivationFilter]
  );

  const individualCount = model.entities.reduce((sum, entity) => sum + (entity.enumIndividuals?.length ?? 0), 0);
  const hierarchyCount = model.entities.reduce((sum, entity) => sum + (entity.subClassOf?.length ?? 0), 0);
  const selectedEntityCode = selection?.kind === 'entity' ? selection.code : null;

  const positionOf = React.useCallback(
    (code: string, fallbackIndex: number): { x: number; y: number } =>
      layout[code] ?? { x: 60 + (fallbackIndex % 3) * 340, y: 56 + Math.floor(fallbackIndex / 3) * 280 },
    [layout]
  );

  const hubCode = centerCode ?? null;

  const initialNodes = React.useMemo<Node[]>(() => {
    const entityNodes: Node[] = model.entities.map((entity, index) => {
      const nature = entityNatureOf(entity);
      return {
        id: entity.entityCode,
        type: 'entity',
        position: positionOf(entity.entityCode, index),
        selected: selection?.kind === 'entity' && selection.code === entity.entityCode,
        zIndex: 1,
        data: {
          entity,
          onEdit: () => onEditEntity(entity.entityCode),
          domainNames: entity.domainCodes.map(domainName),
          domainColors: entity.domainCodes.map(colorOfDomain),
          domainColor: colorOfDomains(entity.domainCodes),
          issueCount: entityIssueCount(issues, model, entity.entityCode),
          provisional:
            !isDerivedEntity(entity) &&
            entity.attributes.length === 0 &&
            entity.representedBy.length === 1 &&
            entity.naturalKey.length === 0,
          relationCount: relationCounts.get(entity.entityCode) ?? 0,
          tableNames: entity.representedBy.map(leafOf),
          natureLabel: entityNatureLabel(nature),
          nature,
          derivationLabel: derivationMeta(entity.derivationKind).short,
          derivationColor: derivationMeta(entity.derivationKind).color,
          enumCount: entity.enumIndividuals?.length ?? 0,
          subClassCount: entity.subClassOf?.length ?? 0,
          isHub: entity.entityCode === hubCode
        } satisfies EntityNodeData
      };
    });

    return entityNodes;
    // domainName/colorOfDomains 是 model 的纯派生，位置由 layout 决定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, layout, selection, issues, relationCounts, positionOf, hubCode]);

  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);

  // ReactFlow 测量出的真实节点尺寸：高度会随内容变化，避让必须按真实高度计算，
  // 否则内容撑高后连线会从节点底部穿过。
  const nodeSizes = React.useMemo(() => {
    const sizes = new Map<string, { width: number; height: number }>();
    nodes.forEach(node => {
      sizes.set(node.id, {
        width: node.measured?.width ?? ENTITY_NODE_WIDTH,
        height: node.measured?.height ?? ENTITY_NODE_HEIGHT
      });
    });
    return sizes;
  }, [nodes]);

  // 先为每条可见关系算好绕行曲线，缩放/选中变化时只改透明度与标签，不重算路径。
  const routes = React.useMemo(() => {
    const result = new Map<string, ReturnType<typeof routeEdge>>();
    const rects = new Map(
      model.entities.map((entity, index) => {
        const position = positionOf(entity.entityCode, index);
        const size = nodeSizes.get(entity.entityCode);
        return [
          entity.entityCode,
          {
            x: position.x,
            y: position.y,
            width: size?.width ?? ENTITY_NODE_WIDTH,
            height: size?.height ?? ENTITY_NODE_HEIGHT
          }
        ] as const;
      })
    );
    const routeFor = (id: string, fromCode: string, toCode: string): void => {
      const from = rects.get(fromCode);
      const to = rects.get(toCode);
      if (!from || !to) {
        return;
      }
      const obstacles = [...rects.entries()]
        .filter(([code]) => code !== fromCode && code !== toCode)
        .map(([, rect]) => rect);
      result.set(id, routeEdge(from, to, obstacles, { padding: 12, cornerRadius: 26 }));
    };

    visiblePairs.forEach(({ relation }) => routeFor(relation.relationCode, relation.fromEntity, relation.toEntity));
    const known = new Set(model.entities.map(entity => entity.entityCode));
    model.entities.forEach(entity => {
      (entity.subClassOf ?? [])
        .filter(parent => known.has(parent))
        .forEach(parent => routeFor(`subclass:${entity.entityCode}->${parent}`, entity.entityCode, parent));
    });
    return result;
  }, [model, visiblePairs, positionOf, nodeSizes]);

  const initialEdges = React.useMemo<Edge[]>(() => {
    const relationEdges: Edge[] = visiblePairs.flatMap(({ relation, inverse }) => {
      const routed = routes.get(relation.relationCode);
      if (!routed) {
        return [];
      }
      const index = model.relations.findIndex(item => item.relationCode === relation.relationCode);
      const conflict = issues.some(issue => issue.severity === 'error' && issue.path.startsWith(`/relations/${index}/`));
      const derivation = relationDerivation(relation);
      const meta = derivationMeta(derivation);
      const selected =
        selection?.kind === 'relation' &&
        (selection.code === relation.relationCode || selection.code === inverse?.relationCode);
      const incident =
        !selectedEntityCode || relation.fromEntity === selectedEntityCode || relation.toEntity === selectedEntityCode;
      const color = conflict ? '#ff6b6b' : meta.color;
      const opacity = selected ? 1 : incident ? (selectedEntityCode ? 0.95 : 0.86) : 0.12;
      // 缩得很小时标签会互相压住：默认隐藏，放大或选中实体后再显示。
      const showLabel = zoom >= 0.62 || selected || (selectedEntityCode !== null && incident);
      return [
        {
          id: relation.relationCode,
          source: relation.fromEntity,
          target: relation.toEntity,
          type: 'routed',
          label: showLabel ? relation.name || cardinalityLabel(relation.cardinality) : undefined,
          selected,
          zIndex: selected ? 10 : 1,
          data: {
            path: routed.path,
            labelX: routed.labelX,
            labelY: routed.labelY,
            labelColor: conflict ? '#ff9b9b' : color,
            labelOpacity: opacity < 1 ? 0.35 : 1
          } satisfies RoutedEdgeData,
          style: {
            stroke: color,
            strokeWidth: conflict || selected ? 2.9 : 1.8,
            opacity
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color,
            width: 10,
            height: 10
          }
        } satisfies Edge
      ];
    });

    // 子类 / 角色层级：由 subClassOf 合成 ⊑ 边，不占用业务关系编码。
    const known = new Set(model.entities.map(entity => entity.entityCode));
    const hierarchyEdges: Edge[] = model.entities.flatMap(entity =>
      (entity.subClassOf ?? [])
        .filter(parent => known.has(parent))
        .flatMap(parent => {
          const id = `subclass:${entity.entityCode}->${parent}`;
          const routed = routes.get(id);
          if (!routed) {
            return [];
          }
          return [
            {
              id,
              source: entity.entityCode,
              target: parent,
              type: 'routed',
              label: '⊑',
              selectable: false,
              zIndex: 1,
              data: {
                path: routed.path,
                labelX: routed.labelX,
                labelY: routed.labelY,
                labelColor: '#9aa5b1',
                labelOpacity: 0.7
              } satisfies RoutedEdgeData,
              style: { stroke: '#9aa5b1', strokeWidth: 1.4, opacity: 0.7 },
              markerEnd: {
                type: MarkerType.ArrowClosed,
                color: '#9aa5b1',
                width: 9,
                height: 9
              }
            } satisfies Edge
          ];
        })
    );

    return [...hierarchyEdges, ...relationEdges];
  }, [model, issues, selection, routes, visiblePairs, selectedEntityCode, zoom]);

  const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);
  const flowRef = React.useRef<ReactFlowInstance | null>(null);
  const fittedCountRef = React.useRef(0);

  React.useEffect(() => {
    // 重置节点数据时保留已测得的尺寸，避免每次选中/编辑后避让退回到默认高度。
    setNodes(previous => {
      const measured = new Map(previous.map(node => [node.id, node.measured] as const));
      return initialNodes.map(node => {
        const size = measured.get(node.id);
        return size ? { ...node, measured: size } : node;
      });
    });
  }, [initialNodes, setNodes]);

  React.useEffect(() => {
    setEdges(initialEdges);
  }, [initialEdges, setEdges]);

  // 首次出图或新增批次后自动框选全部实体：避免画布只显示局部、节点显得很小
  React.useEffect(() => {
    const count = model.entities.length;
    if (count === 0 || count === fittedCountRef.current) {
      return;
    }
    fittedCountRef.current = count;
    const timer = window.setTimeout(() => {
      flowRef.current?.fitView({ padding: 0.12, minZoom: 0.25, maxZoom: 1, duration: 280 });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [model.entities.length]);

  const legendDomains = model.domains.map((domain, index) => ({
    ...domain,
    color: domainColor(index),
    // 按概念的主业务域计数，避免同一概念在多个域里重复计数
    count: model.entities.filter(entity => primaryDomainOf(entity) === domain.domainCode).length
  }));
  const ungroupedCount = model.entities.filter(entity => primaryDomainOf(entity) === NO_DOMAIN_KEY).length;
  const visibleDerivations = DERIVATION_OPTIONS.filter(option => (derivationCounts.get(option.value) ?? 0) > 0);

  return (
    <div className="om-canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onMoveEnd={(_, viewport) => setZoom(viewport.zoom)}
        onInit={instance => {
          flowRef.current = instance;
        }}
        fitView
        fitViewOptions={{ padding: 0.12, minZoom: 0.25, maxZoom: 1 }}
        minZoom={0.2}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, node) => {
          if (node.type === 'entity') {
            onSelect({ kind: 'entity', code: node.id });
          }
        }}
        onEdgeClick={(_, edge) => onSelect({ kind: 'relation', code: edge.id })}
        onEdgeDoubleClick={(_, edge) => {
          if (!edge.id.startsWith('subclass:')) {
            onEditRelation(edge.id);
          }
        }}
        onPaneClick={() => onSelect(null)}
        onNodeDragStop={(_, node) => onMoveEntity(node.id, node.position)}
        onConnect={(connection: Connection) => {
          if (connection.source && connection.target && connection.source !== connection.target) {
            onCreateRelation(connection.source, connection.target);
          }
        }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#3a3a3a" />
        <Controls showInteractive={false} />
      </ReactFlow>

      <div className="om-canvas__legend">
        <div className="om-canvas__legend-section">
          <span className="om-canvas__legend-title">业务域</span>
          <div className="om-canvas__legend-items">
            {legendDomains.length === 0 && <span className="om-canvas__legend-empty">尚未归属业务域</span>}
            {legendDomains.map(domain => (
              <span className="om-canvas__legend-item" key={domain.domainCode}>
                <i style={{ background: domain.color }} />
                {domain.name || domain.domainCode}
                <em>{domain.count}</em>
              </span>
            ))}
            {ungroupedCount > 0 && (
              <span className="om-canvas__legend-item">
                <i style={{ background: '#64748b' }} />
                未归属
                <em>{ungroupedCount}</em>
              </span>
            )}
          </div>
        </div>
        <div className="om-canvas__legend-section">
          <span className="om-canvas__legend-title">关系筛选（反向已合并）</span>
          <div className="om-canvas__legend-items">
            <button
              type="button"
              className={`om-canvas__filter ${derivationFilter === 'all' ? 'om-canvas__filter--active' : ''}`}
              onClick={() => setDerivationFilter('all')}
            >
              全部 <em>{pairs.length}</em>
            </button>
            {visibleDerivations.map(option => (
              <button
                type="button"
                key={option.value}
                className={`om-canvas__filter ${derivationFilter === option.value ? 'om-canvas__filter--active' : ''}`}
                style={
                  derivationFilter === option.value ? { borderColor: `${option.color}99`, color: option.color } : undefined
                }
                title={option.hint}
                onClick={() => setDerivationFilter(current => (current === option.value ? 'all' : option.value))}
              >
                <i className="om-canvas__legend-line" style={{ borderTopColor: option.color }} />
                {option.short} <em>{derivationCounts.get(option.value) ?? 0}</em>
              </button>
            ))}
          </div>
        </div>
        <div className="om-canvas__legend-section om-canvas__legend-section--summary">
          <span className="om-canvas__legend-item">{model.entities.length} 概念</span>
          {hubCode && (
            <span className="om-canvas__legend-item">
              中心 {model.entities.find(entity => entity.entityCode === hubCode)?.name ?? hubCode}
            </span>
          )}
          <span className="om-canvas__legend-item">{pairs.length} 组关系 / {model.relations.length} 条</span>
          <span className="om-canvas__legend-item">{hierarchyCount} 层级</span>
          {individualCount > 0 && <span className="om-canvas__legend-item">{individualCount} 枚举个体</span>}
        </div>
      </div>

      {model.entities.length === 0 && (
        <div className="om-canvas__empty">
          <div className="om-canvas__empty-title">还没有实体</div>
          <div className="om-canvas__empty-desc">可以从表生成初稿，或让左侧智能体生成模型后再编辑。</div>
        </div>
      )}
    </div>
  );
};

export default ModelingCanvas;
