/**
 * 业务本体建模画布：实体卡片 + 关系连线。
 *
 * 可读性目标（对齐参考图）：
 * - 实体卡展示「名称 / 编码 / 种类 / 业务域 / 关键属性 / 规模」，不再只有三行小字；
 * - 布局按业务域聚簇成网格，避免节点重叠与过度缩小；
 * - 连线按证据区分「声明外键 / 业务推导」，并根据两端相对位置选择左右锚点，避免绕大圈；
 * - 画布左上角固定图例（业务域配色 + 连线语义）。
 *
 * 画布只是 ModelSpec 的投影；拖拽位置写入本地 layout，点击/拖把手通过回调交给工作台。
 */

import React from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
  type ReactFlowInstance
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { ModelSpec, ModelSpecEntity, ValidationIssue } from '../../api/ontologyModeling';
import {
  DERIVATION_OPTIONS,
  cardinalityLabel,
  derivationMeta,
  domainColor,
  entityKindLabel,
  entityNatureLabel,
  entityNatureOf,
  isDerivedEntity,
  relationDerivation
} from './ontologyModelSpec';

export interface EntityNodeData extends Record<string, unknown> {
  entity: ModelSpecEntity;
  domainNames: string[];
  domainColors: string[];
  domainColor: string;
  issueCount: number;
  provisional: boolean;
  relationCount: number;
  tableNames: string[];
  natureLabel: string;
  derivationLabel: string;
  derivationColor: string;
  enumCount: number;
  subClassCount: number;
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
  // 关键属性优先自然键，其次度量/描述，最多展示 4 条
  const attributes = [...entity.attributes].sort((left, right) => {
    const leftKey = entity.naturalKey.indexOf(left.attributeCode) !== -1 ? 0 : 1;
    const rightKey = entity.naturalKey.indexOf(right.attributeCode) !== -1 ? 0 : 1;
    return leftKey - rightKey;
  });
  const keyAttributes = attributes.slice(0, 4);
  const rest = attributes.length - keyAttributes.length;

  return (
    <div className={`om-node ${selected ? 'om-node--selected' : ''} ${node.provisional ? 'om-node--provisional' : ''}`}>
      <Handle type="target" position={Position.Left} id="in-left" className="om-node__handle om-node__handle--in-left" />
      <Handle type="source" position={Position.Left} id="out-left" className="om-node__handle om-node__handle--out-left" />
      <div className="om-node__band" style={{ background: node.domainColor }} />
      <div className="om-node__body">
        <div className="om-node__title-row">
          <span className="om-node__title">{entity.name}</span>
          <span className={`om-node__kind ${KIND_STYLE[entity.entityKind ?? 'event'] ?? ''}`}>{entityKindLabel(entity.entityKind)}</span>
        </div>
        <div className="om-node__code">obl:{entity.entityCode}</div>
        <div className="om-node__nature">
          <span className={`om-node__nature-badge om-node__nature-badge--${entityNatureOf(entity)}`}>{node.natureLabel}</span>
          {entity.derivationKind && (
            <span className="om-node__derivation" style={{ color: node.derivationColor }}>
              {node.derivationLabel}
            </span>
          )}
          {node.enumCount > 0 && <span className="om-node__nature-meta">{node.enumCount} 个体</span>}
          {node.subClassCount > 0 && <span className="om-node__nature-meta">⊑ {node.subClassCount} 父类</span>}
        </div>
        {entity.derivationNote && (
          <div className="om-node__note" title={entity.derivationNote}>
            {entity.derivationNote}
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
              {(entity.enumIndividuals ?? []).slice(0, 3).map(individual => (
                <span className={`om-node__enum-chip ${individual.terminal ? 'om-node__enum-chip--terminal' : ''}`} key={individual.code}>
                  {individual.label}
                </span>
              ))}
              {node.enumCount > 3 && <span className="om-node__attr-more">+ {node.enumCount - 3}</span>}
            </div>
          ) : (
            <>
              {keyAttributes.length === 0 && <div className="om-node__attr-empty">暂无属性</div>}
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

const nodeTypes = { entity: EntityNode };

export interface ModelingCanvasProps {
  model: ModelSpec;
  layout: Record<string, { x: number; y: number }>;
  selection: { kind: 'entity' | 'relation'; code: string } | null;
  issues: ValidationIssue[];
  onSelect: (selection: { kind: 'entity' | 'relation'; code: string } | null) => void;
  onMoveEntity: (entityCode: string, position: { x: number; y: number }) => void;
  onCreateRelation: (fromEntity: string, toEntity: string) => void;
}

const entityIssueCount = (issues: ValidationIssue[], model: ModelSpec, entityCode: string): number => {
  const index = model.entities.findIndex(entity => entity.entityCode === entityCode);
  return issues.filter(issue => issue.entityCode === entityCode || issue.path.startsWith(`/entities/${index}/`)).length;
};

const leafOf = (assetId: string): string => assetId.split('/').pop() || assetId;

const ModelingCanvas: React.FC<ModelingCanvasProps> = ({ model, layout, selection, issues, onSelect, onMoveEntity, onCreateRelation }) => {
  const domainName = (code: string): string => model.domains.find(domain => domain.domainCode === code)?.name ?? code;
  const colorOfDomain = (code: string): string => {
    const index = model.domains.findIndex(domain => domain.domainCode === code);
    return domainColor(index >= 0 ? index : 0);
  };
  const colorOfDomains = (codes: string[]): string => colorOfDomain(codes[0] ?? '');
  const relationDegree = React.useMemo(() => {
    const counts = new Map<string, number>();
    model.relations.forEach(relation => {
      counts.set(relation.fromEntity, (counts.get(relation.fromEntity) ?? 0) + 1);
      counts.set(relation.toEntity, (counts.get(relation.toEntity) ?? 0) + 1);
    });
    return counts;
  }, [model.relations]);
  const derivedRelationCount = model.relations.filter(relation => relationDerivation(relation) !== 'declared_fk').length;
  const individualCount = model.entities.reduce((sum, entity) => sum + (entity.enumIndividuals?.length ?? 0), 0);

  const positionOf = React.useCallback(
    (code: string, fallbackIndex: number): { x: number; y: number } =>
      layout[code] ?? { x: 60 + (fallbackIndex % 3) * 340, y: 50 + Math.floor(fallbackIndex / 3) * 280 },
    [layout]
  );

  const initialNodes = React.useMemo<Node[]>(
    () =>
      model.entities.map((entity, index) => ({
        id: entity.entityCode,
        type: 'entity',
        position: positionOf(entity.entityCode, index),
        selected: selection?.kind === 'entity' && selection.code === entity.entityCode,
        data: {
          entity,
          domainNames: entity.domainCodes.map(domainName),
          domainColors: entity.domainCodes.map(colorOfDomain),
          domainColor: colorOfDomains(entity.domainCodes),
          issueCount: entityIssueCount(issues, model, entity.entityCode),
          provisional:
            !isDerivedEntity(entity) &&
            entity.attributes.length === 0 &&
            entity.representedBy.length === 1 &&
            entity.naturalKey.length === 0,
          relationCount: relationDegree.get(entity.entityCode) ?? 0,
          tableNames: entity.representedBy.map(leafOf),
          natureLabel: entityNatureLabel(entityNatureOf(entity)),
          derivationLabel: derivationMeta(entity.derivationKind).short,
          derivationColor: derivationMeta(entity.derivationKind).color,
          enumCount: entity.enumIndividuals?.length ?? 0,
          subClassCount: entity.subClassOf?.length ?? 0
        } satisfies EntityNodeData
      })),
    // domainName/colorOfDomains 是 model 的纯派生，位置由 layout 决定
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [model, layout, selection, issues, relationDegree, positionOf]
  );

  const initialEdges = React.useMemo<Edge[]>(() => {
    const relationEdges: Edge[] = model.relations.map((relation, index) => {
      const conflict = issues.some(issue => issue.severity === 'error' && issue.path.startsWith(`/relations/${index}/`));
      const derivation = relationDerivation(relation);
      const declared = derivation === 'declared_fk';
      const selected = selection?.kind === 'relation' && selection.code === relation.relationCode;
      const color = conflict ? '#ff6b6b' : derivationMeta(derivation).color;
      const sourceX = positionOf(relation.fromEntity, 0).x;
      const targetX = positionOf(relation.toEntity, 0).x;
      const forward = targetX >= sourceX;
      return {
        id: relation.relationCode,
        source: relation.fromEntity,
        target: relation.toEntity,
        sourceHandle: forward ? 'out-right' : 'out-left',
        targetHandle: forward ? 'in-left' : 'in-right',
        type: 'smoothstep',
        pathOptions: { borderRadius: 18, offset: 26 },
        label: relation.name || cardinalityLabel(relation.cardinality),
        selected,
        zIndex: selected ? 10 : 1,
        style: {
          stroke: color,
          strokeWidth: conflict || selected ? 2.2 : 1.6,
          strokeDasharray: declared ? undefined : '5 4'
        },
        labelStyle: { fill: conflict ? '#ff9b9b' : color, fontSize: 10, fontWeight: 600 },
        labelBgStyle: { fill: '#1f2022', opacity: 0.92 },
        labelBgPadding: [4, 2],
        labelBgBorderRadius: 4,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color,
          width: 16,
          height: 16
        }
      };
    });

    // 子类 / 角色层级：由 subClassOf 合成 ⊑ 边，不占用业务关系编码。
    const known = new Set(model.entities.map(entity => entity.entityCode));
    const hierarchyEdges: Edge[] = model.entities.flatMap(entity =>
      (entity.subClassOf ?? [])
        .filter(parent => known.has(parent))
        .map(parent => {
          const sourceX = positionOf(entity.entityCode, 0).x;
          const targetX = positionOf(parent, 0).x;
          const forward = targetX >= sourceX;
          return {
            id: `subclass:${entity.entityCode}->${parent}`,
            source: entity.entityCode,
            target: parent,
            sourceHandle: forward ? 'out-right' : 'out-left',
            targetHandle: forward ? 'in-left' : 'in-right',
            type: 'smoothstep',
            pathOptions: { borderRadius: 18, offset: 26 },
            label: '⊑',
            selectable: false,
            zIndex: 1,
            style: { stroke: '#9aa5b1', strokeWidth: 1.2, strokeDasharray: '2 4' },
            labelStyle: { fill: '#9aa5b1', fontSize: 11, fontWeight: 600 },
            labelBgStyle: { fill: '#1f2022', opacity: 0.9 },
            labelBgPadding: [3, 1] as [number, number],
            labelBgBorderRadius: 3
          } as Edge;
        })
    );

    return [...hierarchyEdges, ...relationEdges];
  }, [model, issues, selection, positionOf]);

  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);
  const flowRef = React.useRef<ReactFlowInstance | null>(null);
  const fittedCountRef = React.useRef(0);

  React.useEffect(() => {
    setNodes(initialNodes);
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
      flowRef.current?.fitView({ padding: 0.16, minZoom: 0.5, maxZoom: 1, duration: 280 });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [model.entities.length]);

  return (
    <div className="om-canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onInit={instance => {
          flowRef.current = instance;
        }}
        fitView
        fitViewOptions={{ padding: 0.16, minZoom: 0.5, maxZoom: 1 }}
        minZoom={0.2}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, node) => onSelect({ kind: 'entity', code: node.id })}
        onEdgeClick={(_, edge) => onSelect({ kind: 'relation', code: edge.id })}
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
            {model.domains.length === 0 && <span className="om-canvas__legend-empty">尚未归属业务域</span>}
            {model.domains.map((domain, index) => (
              <span className="om-canvas__legend-item" key={domain.domainCode}>
                <i style={{ background: domainColor(index) }} />
                {domain.name || domain.domainCode}
              </span>
            ))}
          </div>
        </div>
        <div className="om-canvas__legend-section">
          <span className="om-canvas__legend-title">推导方式</span>
          <div className="om-canvas__legend-items">
            {DERIVATION_OPTIONS.map(option => (
              <span className="om-canvas__legend-item" key={option.value}>
                <i
                  className="om-canvas__legend-line"
                  style={{
                    borderTopColor: option.color,
                    borderTopStyle: option.value === 'declared_fk' ? 'solid' : 'dashed'
                  }}
                />
                {option.label}
              </span>
            ))}
            <span className="om-canvas__legend-item">
              <i className="om-canvas__legend-line om-canvas__legend-line--conflict" />
              冲突
            </span>
          </div>
        </div>
        <div className="om-canvas__legend-section">
          <span className="om-canvas__legend-title">规模</span>
          <div className="om-canvas__legend-items">
            <span className="om-canvas__legend-item">{model.entities.length} 概念</span>
            <span className="om-canvas__legend-item">{model.relations.length} 对象属性</span>
            <span className="om-canvas__legend-item">{derivedRelationCount} 条推导</span>
            {individualCount > 0 && <span className="om-canvas__legend-item">{individualCount} 枚举个体</span>}
          </div>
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
