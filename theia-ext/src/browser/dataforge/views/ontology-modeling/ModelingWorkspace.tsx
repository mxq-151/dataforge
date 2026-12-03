/**
 * 本体建模工作台：模型结果区（画布 + 检查器），Agent 由顶栏「Agent 生成」驱动。
 *
 * 数据流：ModelSpec 是唯一编辑对象；画布/检查器都读写它。
 * - Agent 分批产出由 services/ontologyModelingAgent 完成，本组件负责编排与合并；
 * - 所有编辑先入撤销栈，自动写本地草稿，保存后成为后端修订；
 * - 校验/应用/审批/发布都作用在「已保存修订」上，因此执行前会自动保存。
 */

import React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  GitBranch,
  Loader2,
  PanelRight,
  PenLine,
  Plus,
  Save,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Table2,
  TableProperties,
  Undo2,
  Redo2
} from 'lucide-react';
import { ontologyModelingApi } from '../../api/ontologyModeling';
import type { DdlContext, ModelSpec, ModelSpecEntity, ModelSpecRelation, BusinessOntologyRecord, ModelOverlap, ValidationIssue } from '../../api/ontologyModeling';
import { planOntologyModelingBatches, runOntologyModeling } from '../../services/ontologyModelingAgent';
import type { ModelingRunLog, OntologyModelingBatch, OntologyModelingStage } from '../../services/ontologyModelingAgent';
import { addMissingEntitiesFromContext, emptyModelSpec, normalizeModelSpec, radialLayout, uniqueRelationCount, CANVAS_RADIAL_OPTIONS } from './ontologyModelSpec';
import ModelingCanvas from './ModelingCanvas';
import ModelingInspector from './ModelingInspector';
import ModelingRelationTable from './ModelingRelationTable';
import ModelingReportView from './ModelingReportView';
import ModelingRunLogPanel from './ModelingRunLogPanel';
import type { ModelingLogEntry } from './ModelingRunLogPanel';
import { useAuth } from '../../contexts/AuthContext';
import SessionLauncher from './SessionLauncher';
import type { SessionCreatePayload } from './SessionLauncher';
import ModelMergeWizard from './ModelMergeWizard';
import { EntityEditorModal, RelationEditorModal } from './ModelingEditModal';
import './OntologyModelingPanel.css';

type Phase = 'idle' | 'creating' | 'planning' | 'generating' | 'saving' | 'validating' | 'applying' | 'approving' | 'publishing';
type Selection = { kind: 'entity' | 'relation'; code: string } | null;

const DRAFT_PREFIX = 'ontology-modeling:draft:';
const LAST_RECORD_KEY = 'ontology-modeling:last-record';

const nowTime = (): string => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** bm_status：0=草稿（可覆盖），1=已上线（不可变）。 */
const bmStatusLabel = (status: number): string => (status === 1 ? '已上线' : '草稿');
const bmStatusClass = (status: number): string => (status === 1 ? 'published' : 'draft');

interface StoredDraft {
  model: ModelSpec;
  savedAt: string;
}

const readDraft = (modelKey: string): StoredDraft | null => {
  try {
    const raw = window.localStorage.getItem(`${DRAFT_PREFIX}${modelKey}`);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as StoredDraft;
    if (!parsed || typeof parsed !== 'object' || !parsed.model) {
      return null;
    }
    return { model: normalizeModelSpec(parsed.model), savedAt: parsed.savedAt || nowTime() };
  } catch {
    return null;
  }
};

const writeDraft = (modelKey: string, model: ModelSpec): void => {
  try {
    window.localStorage.setItem(`${DRAFT_PREFIX}${modelKey}`, JSON.stringify({ model, savedAt: nowTime() }));
  } catch {
    // 本地存储不可用时只影响刷新恢复，不阻断编辑
  }
};

const clearDraft = (modelKey: string): void => {
  try {
    window.localStorage.removeItem(`${DRAFT_PREFIX}${modelKey}`);
  } catch {
    // 忽略
  }
};

type StoredPositions = Record<string, { x: number; y: number }>;

const isStoredPoint = (value: unknown): value is { x: number; y: number } =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { x?: unknown }).x === 'number' &&
  typeof (value as { y?: unknown }).y === 'number';

/** 从记录的 layout_json 还原手动节点位置；自动布局结果不入库。 */
const parseLayout = (layoutJson: unknown): StoredPositions => {
  if (!layoutJson || typeof layoutJson !== 'object') {
    return {};
  }
  const positionsNode = (layoutJson as { positions?: unknown }).positions;
  if (!positionsNode || typeof positionsNode !== 'object') {
    return {};
  }
  const positions: StoredPositions = {};
  Object.entries(positionsNode as Record<string, unknown>).forEach(([code, value]) => {
    if (isStoredPoint(value)) {
      positions[code] = { x: value.x, y: value.y };
    }
  });
  return positions;
};

const STAGE_ORDER: OntologyModelingStage[] = ['entities', 'attributes', 'relations'];

/** 从模型推断已完成阶段：优先读 provenance.stages，旧模型按内容兜底。 */
const completedStagesOf = (model: ModelSpec): OntologyModelingStage[] => {
  const declared = (model.provenance as { stages?: unknown } | undefined)?.stages;
  if (Array.isArray(declared)) {
    return STAGE_ORDER.filter(stage => declared.includes(stage));
  }
  const done: OntologyModelingStage[] = [];
  if (model.entities.length > 0) {
    done.push('entities');
  }
  if (model.entities.some(entity => entity.attributes.length > 0 || (entity.enumIndividuals?.length ?? 0) > 0)) {
    done.push('attributes');
  }
  if (model.relations.length > 0) {
    done.push('relations');
  }
  return done;
};

/** 把已完成阶段写进 provenance.stages，随修订落库，刷新后仍能恢复进度。 */
const markStageCompleted = (model: ModelSpec, stage: OntologyModelingStage): ModelSpec => {
  const done = completedStagesOf(model);
  const stages = STAGE_ORDER.filter(item => done.includes(item) || item === stage);
  return { ...model, provenance: { ...(model.provenance ?? {}), stages } };
};

/** 已完成阶段 → 下一个待生成阶段序号（1 起；全部完成时为 total+1）。 */
const nextStageIndex = (done: OntologyModelingStage[], total: number): number => {
  if (done.includes('relations')) {
    return total + 1;
  }
  if (done.includes('attributes')) {
    return Math.min(3, total + 1);
  }
  if (done.includes('entities')) {
    return Math.min(2, total + 1);
  }
  return 1;
};

const ModelingWorkspace: React.FC = () => {
  const { user } = useAuth();
  const workspaceUser = user?.username || 'anonymous';
  const [record, setRecord] = React.useState<BusinessOntologyRecord | null>(null);
  const [records, setRecords] = React.useState<BusinessOntologyRecord[]>([]);
  const [context, setContext] = React.useState<DdlContext | null>(null);
  const [model, setModel] = React.useState<ModelSpec>(emptyModelSpec);
  const [baseline, setBaseline] = React.useState<ModelSpec>(emptyModelSpec);
  const [modelName, setModelName] = React.useState('');
  const [baselineName, setBaselineName] = React.useState('');
  const [manualLayout, setManualLayout] = React.useState<StoredPositions>({});
  const [baselineLayout, setBaselineLayout] = React.useState<StoredPositions>({});
  const [selection, setSelection] = React.useState<Selection>(null);
  const [issues, setIssues] = React.useState<ValidationIssue[]>([]);
  const [batches, setBatches] = React.useState<OntologyModelingBatch[]>([]);
  const [activeBatch, setActiveBatch] = React.useState(1);
  const [phase, setPhase] = React.useState<Phase>('idle');
  const [progress, setProgress] = React.useState<string | null>(null);
  const [launcherOpen, setLauncherOpen] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [showRelations, setShowRelations] = React.useState(false);
  const [showInspector, setShowInspector] = React.useState(true);
  const [logs, setLogs] = React.useState<ModelingLogEntry[]>([]);
  const [showLogs, setShowLogs] = React.useState(false);
  const [completedStages, setCompletedStages] = React.useState<OntologyModelingStage[]>([]);
  const [stageError, setStageError] = React.useState<{ index: number; message: string } | null>(null);
  /** 节点 / 关系手动新增与编辑弹窗；code 为空表示新增。 */
  const [entityEditor, setEntityEditor] = React.useState<{ code: string | null } | null>(null);
  const [relationEditor, setRelationEditor] = React.useState<{ code: string | null } | null>(null);
  /** 保存/上线前的表重合提示；只提示，不自动合并。 */
  const [overlapPrompt, setOverlapPrompt] = React.useState<{
    action: 'save' | 'publish';
    overlaps: ModelOverlap[];
  } | null>(null);
  /** 合并向导：源模型为当前模型，目标模型默认最早上线。 */
  const [mergeWizard, setMergeWizard] = React.useState<{
    sourceModelKey: string;
    defaultTargetKey?: string;
  } | null>(null);
  /** 下拉框默认隐藏已合并模型。 */
  const [showMerged, setShowMerged] = React.useState(false);
  /** 结果区视图：可编辑画布 / 只读报告。 */
  const [viewMode, setViewMode] = React.useState<'canvas' | 'report'>('canvas');

  const rootRef = React.useRef<HTMLDivElement>(null);
  const modelRef = React.useRef<ModelSpec>(model);
  const modelNameRef = React.useRef(modelName);
  const recordRef = React.useRef<BusinessOntologyRecord | null>(record);
  const contextRef = React.useRef<DdlContext | null>(context);
  const batchesRef = React.useRef<OntologyModelingBatch[]>(batches);
  const activeBatchRef = React.useRef(activeBatch);
  const manualLayoutRef = React.useRef<StoredPositions>(manualLayout);
  const undoRef = React.useRef<ModelSpec[]>([]);
  const redoRef = React.useRef<ModelSpec[]>([]);
  const lastEditAtRef = React.useRef(0);
  const logSeq = React.useRef(0);
  const dirtyRef = React.useRef(false);

  const busy = phase !== 'idle';
  const modelDirty = React.useMemo(() => JSON.stringify(model) !== JSON.stringify(baseline), [model, baseline]);
  const layoutDirty = React.useMemo(
    () => JSON.stringify(manualLayout) !== JSON.stringify(baselineLayout),
    [manualLayout, baselineLayout]
  );
  const nameDirty = modelName.trim() !== baselineName;
  const dirty = modelDirty || layoutDirty || nameDirty;

  React.useEffect(() => {
    modelRef.current = model;
  }, [model]);
  React.useEffect(() => {
    modelNameRef.current = modelName;
  }, [modelName]);
  React.useEffect(() => {
    recordRef.current = record;
  }, [record]);
  React.useEffect(() => {
    contextRef.current = context;
  }, [context]);
  React.useEffect(() => {
    batchesRef.current = batches;
  }, [batches]);
  React.useEffect(() => {
    activeBatchRef.current = activeBatch;
  }, [activeBatch]);
  React.useEffect(() => {
    manualLayoutRef.current = manualLayout;
  }, [manualLayout]);
  React.useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  /**
   * 自动布局只在没有手动位置的节点上生效。
   * 连接结构未变时复用同一套自动坐标，避免编辑属性（含父概念）触发整图重排与连线重算。
   */
  const layoutStructureKey = React.useMemo(
    () =>
      model.entities
        .map(entity =>
          [
            entity.entityCode,
            entity.name,
            entity.entityKind ?? '',
            entity.entityNature ?? '',
            entity.abstract ? '1' : '0',
            entity.derivationKind ?? '',
            String(entity.enumIndividuals?.length ?? 0),
            entity.domainCodes.join(',')
          ].join('~')
        )
        .join('|') +
      '#' +
      model.relations
        .map(relation => `${relation.fromEntity}>${relation.toEntity}:${relation.inverseOf ?? ''}`)
        .join('|') +
      '#' +
      model.domains.map(domain => domain.domainCode).join(','),
    [model]
  );

  const autoResult = React.useMemo(
    () => radialLayout(model, CANVAS_RADIAL_OPTIONS),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layoutStructureKey]
  );

  const layout = React.useMemo(() => {
    const merged: StoredPositions = {};
    Object.keys(autoResult.positions).forEach(code => {
      merged[code] = manualLayout[code] ?? autoResult.positions[code] ?? { x: 0, y: 0 };
    });
    return merged;
  }, [autoResult, manualLayout]);

  // 模型里删掉的实体不再保留手动位置
  React.useEffect(() => {
    setManualLayout(prev => {
      const codes = new Set(model.entities.map(entity => entity.entityCode));
      if (Object.keys(prev).every(code => codes.has(code))) {
        return prev;
      }
      const next: StoredPositions = {};
      Object.keys(prev).forEach(code => {
        if (codes.has(code)) {
          next[code] = prev[code];
        }
      });
      return next;
    });
  }, [model]);

  // 本地草稿：编辑 1.2s 后写入；保存成功后移除，避免下次打开误报「未保存草稿」
  React.useEffect(() => {
    if (!record) {
      return;
    }
    const modelKey = record.modelKey;
    if (!dirty) {
      clearDraft(modelKey);
      return;
    }
    const timer = window.setTimeout(() => writeDraft(modelKey, model), 1200);
    return () => window.clearTimeout(timer);
  }, [model, record, dirty]);

  // 选中对象时自动展开检查器，避免右侧只留画布
  React.useEffect(() => {
    if (selection) {
      setShowInspector(true);
    }
  }, [selection]);

  /** 记录一条运行日志；超过 500 条时裁掉最早的，避免长时间运行无限增长。 */
  const pushLog = React.useCallback((log: ModelingRunLog): void => {
    logSeq.current += 1;
    const entry: ModelingLogEntry = {
      ...log,
      id: `log${logSeq.current}`,
      time: nowTime()
    };
    setLogs(prev => {
      const next = [...prev, entry];
      return next.length > 500 ? next.slice(next.length - 500) : next;
    });
  }, []);

  const clearLogs = React.useCallback((): void => {
    logSeq.current = 0;
    setLogs([]);
  }, []);

  /** 所有模型变更的统一入口：写撤销栈、同步 ref、触发渲染。 */
  const applyModel = React.useCallback((next: ModelSpec, history = true) => {
    if (history) {
      // 连续输入（改名等）合并为一步，避免逐字吃掉撤销栈
      const now = Date.now();
      if (now - lastEditAtRef.current > 600) {
        undoRef.current.push(modelRef.current);
        if (undoRef.current.length > 100) {
          undoRef.current.shift();
        }
      }
      lastEditAtRef.current = now;
      redoRef.current = [];
    } else {
      undoRef.current = [];
      redoRef.current = [];
      lastEditAtRef.current = 0;
    }
    modelRef.current = next;
    setModel(next);
  }, []);

  const refreshRecords = React.useCallback(async () => {
    try {
      const res = await ontologyModelingApi.listRecords({ limit: 50 });
      setRecords(res.data.records || []);
    } catch {
      // 列表失败不影响当前建模
    }
  }, []);

  const resetGenerationState = (): void => {
    batchesRef.current = [];
    setBatches([]);
    activeBatchRef.current = 1;
    setActiveBatch(1);
    setStageError(null);
    clearLogs();
  };

  const openRecord = React.useCallback(
    async (modelKey: string): Promise<void> => {
      try {
        setPhase('creating');
        setProgress('正在打开建模记录…');
        pushLog({ level: 'info', text: `正在打开建模记录 ${modelKey.slice(0, 10)}…` });
        const res = await ontologyModelingApi.getRecord(modelKey);
        const next = res.data;
        const savedModel = normalizeModelSpec(next.ontologyJson ?? emptyModelSpec());
        const savedLayout = parseLayout(next.layoutJson);
        recordRef.current = next;
        setRecord(next);
        contextRef.current = next.tableJson;
        setContext(next.tableJson);
        setBaseline(savedModel);
        setModelName(next.modelName ?? next.title);
        setBaselineName(next.modelName ?? next.title);
        setBaselineLayout(savedLayout);
        setManualLayout(savedLayout);
        setIssues([]);
        resetGenerationState();
        setSelection(null);
        setEntityEditor(null);
        setRelationEditor(null);
        setNotice(null);
        const draft = readDraft(modelKey);
        applyModel(draft ? draft.model : savedModel, false);
        setSavedAt(
          next.updatedAt ? new Date(next.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : null
        );
        try {
          window.localStorage.setItem(LAST_RECORD_KEY, modelKey);
        } catch {
          // 忽略
        }
        // 恢复阶段进度：按已落库的 provenance.stages（旧模型按内容兜底）定位下一阶段。
        const planned = await planOntologyModelingBatches(next.tableJson);
        batchesRef.current = planned.batches;
        setBatches(planned.batches);
        const done = completedStagesOf(draft ? draft.model : savedModel);
        setCompletedStages(done);
        const index = Math.min(nextStageIndex(done, planned.batches.length), planned.batches.length + 1);
        activeBatchRef.current = index;
        setActiveBatch(index);
        pushLog({ level: 'info', text: `「${next.title}」已打开，V${next.bmVersion} ${bmStatusLabel(next.bmStatus)}` });
      } catch (error) {
        pushLog({ level: 'error', text: `打开建模记录失败：${errorText(error)}` });
      } finally {
        setPhase('idle');
        setProgress(null);
      }
    },
    [applyModel, pushLog]
  );

  const createRecord = React.useCallback(
    async (payload: SessionCreatePayload): Promise<void> => {
      try {
        setPhase('creating');
        setProgress('正在构建设模上下文…');
        pushLog({
          level: 'info',
          text: `正在构建设模上下文：${payload.databaseName}／${payload.tables.length} 张表`,
          detail: payload.tables.slice(0, 8).join('、') + (payload.tables.length > 8 ? ` 等 ${payload.tables.length} 张` : '')
        });
        const contextRes = await ontologyModelingApi.buildDdlContext({
          datasourceId: payload.datasourceId,
          databaseName: payload.databaseName,
          tables: payload.tables
        });
        const nextContext = contextRes.data;
        pushLog({ level: 'success', text: `表上下文已加载：${nextContext.tables.length} 张表` });
        setProgress('正在打开建模记录…');
        const result = await ontologyModelingApi.openRecord({
          modelName: payload.modelName,
          tableJson: nextContext,
          ontologyJson: emptyModelSpec(),
          layoutJson: { positions: {} }
        });
        const created = result.data.record;
        const savedModel = normalizeModelSpec(created.ontologyJson ?? emptyModelSpec());
        const savedLayout = parseLayout(created.layoutJson);
        contextRef.current = nextContext;
        setContext(nextContext);
        recordRef.current = created;
        setRecord(created);
        setBaseline(savedModel);
        setModelName(created.modelName ?? created.title);
        setBaselineName(created.modelName ?? created.title);
        setBaselineLayout(savedLayout);
        setManualLayout(savedLayout);
        applyModel(savedModel, false);
        resetGenerationState();
        setCompletedStages([]);
        setIssues([]);
        setSelection(null);
        setEntityEditor(null);
        setRelationEditor(null);
        setSavedAt(null);
        setNotice(null);
        setLauncherOpen(false);
        pushLog({
          level: 'success',
          text: result.data.changed
            ? `已创建建模记录 ${created.modelKey.slice(0, 10)}（V${created.bmVersion} 草稿）`
            : `已存在相同表集合的建模记录，已打开 ${created.modelKey.slice(0, 10)}（V${created.bmVersion}）`
        });
        try {
          window.localStorage.setItem(LAST_RECORD_KEY, created.modelKey);
        } catch {
          // 忽略
        }
        if (nextContext.tables.length > 0) {
          const planned = await planOntologyModelingBatches(nextContext);
          batchesRef.current = planned.batches;
          setBatches(planned.batches);
          const done = completedStagesOf(savedModel);
          setCompletedStages(done);
          const index = Math.min(nextStageIndex(done, planned.batches.length), planned.batches.length + 1);
          activeBatchRef.current = index;
          setActiveBatch(index);
        }
        await refreshRecords();
      } catch (error) {
        pushLog({ level: 'error', text: `创建建模记录失败：${errorText(error)}` });
        setNotice(errorText(error));
      } finally {
        setPhase('idle');
        setProgress(null);
      }
    },
    [applyModel, pushLog, refreshRecords]
  );

  const findOverlaps = React.useCallback(async (): Promise<ModelOverlap[]> => {
    const current = recordRef.current;
    const currentContext = contextRef.current;
    if (!current || !currentContext) {
      return [];
    }
    try {
      const res = await ontologyModelingApi.checkOverlaps({
        tableJson: currentContext,
        excludeModelKey: current.modelKey
      });
      return res.data || [];
    } catch {
      // 重合检测失败不阻断保存/上线，只跳过提示。
      return [];
    }
  }, []);

  const saveRecord = React.useCallback(async (skipOverlapCheck = false): Promise<boolean> => {
    const current = recordRef.current;
    const currentContext = contextRef.current;
    if (!current || !currentContext) {
      return false;
    }
    if (current.mergedInto) {
      setNotice(`模型已合并到 ${current.mergedInto}，源模型只读`);
      return false;
    }
    if (!skipOverlapCheck) {
      const overlaps = await findOverlaps();
      if (overlaps.length > 0) {
        setOverlapPrompt({ action: 'save', overlaps });
        return false;
      }
    }
    const res = await ontologyModelingApi.saveDraft({
      modelKey: current.modelKey,
      modelName: modelNameRef.current.trim(),
      tableJson: currentContext,
      ontologyJson: modelRef.current,
      layoutJson: { positions: manualLayoutRef.current },
      expectedVersion: current.bmVersion
    });
    const next = res.data.record;
    recordRef.current = next;
    setRecord(next);
    setBaseline(modelRef.current);
    setBaselineName(next.modelName ?? modelNameRef.current.trim());
    setBaselineLayout(manualLayoutRef.current);
    setSavedAt(nowTime());
    clearDraft(next.modelKey);
    return true;
  }, [findOverlaps]);

  const ensureSaved = React.useCallback(async (skipOverlapCheck = false): Promise<boolean> => {
    if (!dirtyRef.current) {
      return true;
    }
    setPhase('saving');
    setProgress('正在保存…');
    try {
      return await saveRecord(skipOverlapCheck);
    } catch (error) {
      pushLog({ level: 'error', text: `保存失败：${errorText(error)}` });
      setNotice(errorText(error));
      return false;
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [pushLog, saveRecord]);

  const runModelForBatch = React.useCallback(
    async (index: number, plan: OntologyModelingBatch[], instruction?: string): Promise<void> => {
      const currentContext = contextRef.current;
      if (!currentContext) {
        return;
      }
      const stage = plan[index - 1]?.stage ?? 'entities';
      const stageName = plan[index - 1]?.domainName ?? '建模';
      const tableCount = plan[index - 1]?.tableAssetIds.length ?? currentContext.tables.length;
      const startedAt = Date.now();
      setStageError(null);
      setPhase('generating');
      setProgress(`正在生成${stageName}阶段 ${index}/${plan.length}…`);
      setShowLogs(true);
      pushLog({
        level: 'info',
        stage,
        text: `开始第 ${index}/${plan.length} 阶段：${stageName}`,
        detail: `共 ${tableCount} 张表，按 unit 逐个生成并合并`
      });
      try {
        const result = await runOntologyModeling({
          modelKey: recordRef.current?.modelKey ?? '',
          userName: workspaceUser,
          ddlDigest: currentContext.digest,
          databaseName: currentContext.databaseName,
          datasourceId: currentContext.datasourceId,
          currentModel: modelRef.current,
          stage,
          ...(instruction ? { instruction } : {}),
          onLog: pushLog
        });
        applyModel(markStageCompleted(result.model, stage));
        setCompletedStages(prev => (prev.includes(stage) ? prev : [...prev, stage]));
        activeBatchRef.current = index + 1;
        setActiveBatch(index + 1);
        const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        pushLog({
          level: 'success',
          stage,
          text: `${stageName}阶段 ${index}/${plan.length} 完成：实体 ${result.model.entities.length} 个、关系 ${result.model.relations.length} 条`,
          detail: `耗时 ${elapsed}s`
        });
        if (result.model.entities.length === 0 && result.model.relations.length === 0) {
          pushLog({ level: 'warn', stage, text: `${stageName}阶段未产出实体或关系` });
        }
        try {
          setPhase('saving');
          setProgress('正在保存本阶段结果…');
          pushLog({ level: 'info', stage, text: '正在保存本阶段结果…' });
          await saveRecord(true);
          pushLog({ level: 'success', stage, text: `本阶段结果已保存为 V${recordRef.current?.bmVersion ?? 0}` });
        } catch (error) {
          pushLog({ level: 'error', stage, text: `本阶段结果自动保存失败：${errorText(error)}` });
          setNotice('本阶段结果未保存到后端，请手动保存');
          setStageError({ index, message: `本阶段结果自动保存失败：${errorText(error)}` });
        }
      } catch (error) {
        pushLog({ level: 'error', stage, text: `${stageName}阶段生成失败：${errorText(error)}` });
        setNotice(errorText(error));
        setStageError({ index, message: errorText(error) });
      } finally {
        setPhase('idle');
        setProgress(null);
      }
    },
    [applyModel, pushLog, saveRecord]
  );

  const planBatches = React.useCallback(async (): Promise<OntologyModelingBatch[] | null> => {
    const currentContext = contextRef.current;
    if (!currentContext) {
      return null;
    }
    setPhase('planning');
    setProgress('正在规划建模阶段…');
    pushLog({ level: 'info', text: '正在规划建模阶段（实体类 → 属性 → 关系）…' });
    try {
      const planned = await planOntologyModelingBatches(currentContext);
      batchesRef.current = planned.batches;
      setBatches(planned.batches);
      const done = completedStagesOf(modelRef.current);
      setCompletedStages(done);
      const index = Math.min(nextStageIndex(done, planned.batches.length), planned.batches.length + 1);
      activeBatchRef.current = index;
      setActiveBatch(index);
      pushLog({
        level: 'success',
        text: `阶段规划完成：${planned.batches.map(batch => batch.domainName).join(' → ')}`,
        detail: `共 ${currentContext.tables.length} 张表`
      });
      return planned.batches;
    } catch (error) {
      pushLog({ level: 'error', text: `阶段规划失败：${errorText(error)}` });
      setNotice(errorText(error));
      setStageError({ index: 1, message: `阶段规划失败：${errorText(error)}` });
      return null;
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [pushLog]);

  const startGeneration = React.useCallback(
    async (instruction?: string): Promise<void> => {
      if (!recordRef.current) {
        setLauncherOpen(true);
        return;
      }
      if (busy) {
        return;
      }
      if (!contextRef.current) {
        return;
      }
      let plan = batchesRef.current;
      if (plan.length === 0) {
        const planned = await planBatches();
        if (!planned) {
          return;
        }
        plan = planned;
      }
      const index = activeBatchRef.current || 1;
      if (index > plan.length) {
        return;
      }
      await runModelForBatch(index, plan, instruction);
    },
    [busy, planBatches, runModelForBatch]
  );

  const confirmBatch = React.useCallback(async (): Promise<void> => {
    const plan = batchesRef.current;
    if (!recordRef.current || plan.length === 0) {
      return;
    }
    const generated = activeBatchRef.current - 1;
    if (generated < 1) {
      return;
    }
    const ok = await ensureSaved();
    if (!ok) {
      return;
    }
    if (generated >= plan.length) {
      activeBatchRef.current = plan.length + 1;
      setActiveBatch(plan.length + 1);
      return;
    }
    activeBatchRef.current = generated + 1;
    setActiveBatch(generated + 1);
    await runModelForBatch(generated + 1, plan);
  }, [ensureSaved, runModelForBatch]);

  const regenerateBatch = React.useCallback(async (): Promise<void> => {
    const plan = batchesRef.current;
    if (!recordRef.current || plan.length === 0) {
      return;
    }
    const index = activeBatchRef.current - 1 >= 1 ? activeBatchRef.current - 1 : 1;
    await runModelForBatch(index, plan);
  }, [runModelForBatch]);

  const validateModel = React.useCallback(async (): Promise<void> => {
    const current = recordRef.current;
    if (!current) {
      return;
    }
    if (!(await ensureSaved())) {
      return;
    }
    setPhase('validating');
    setProgress('正在校验模型…');
    try {
      const res = await ontologyModelingApi.validateRecord(current.modelKey);
      setIssues(res.data.issues ?? []);
    } catch (error) {
      pushLog({ level: 'error', text: `校验失败：${errorText(error)}` });
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [ensureSaved, pushLog]);

  /** 上线：先自动保存本地编辑（无变更跳过），再把 ontology_json 物化到 assets_info/assets_history。 */
  const publishModel = React.useCallback(async (skipOverlapCheck = false): Promise<void> => {
    if (!recordRef.current) {
      return;
    }
    if (recordRef.current.mergedInto) {
      setNotice(`模型已合并到 ${recordRef.current.mergedInto}，源模型只读`);
      return;
    }
    if (!skipOverlapCheck) {
      const overlaps = await findOverlaps();
      if (overlaps.length > 0) {
        setOverlapPrompt({ action: 'publish', overlaps });
        return;
      }
    }
    if (!(await ensureSaved(true))) {
      return;
    }
    const latest = recordRef.current;
    if (!latest) {
      return;
    }
    setPhase('publishing');
    setProgress('正在上线…');
    try {
      const res = await ontologyModelingApi.publishRecord(latest.modelKey, latest.bmVersion);
      const next = res.data;
      recordRef.current = next;
      setRecord(next);
      setBaseline(modelRef.current);
      setBaselineName(next.modelName ?? modelNameRef.current.trim());
      setBaselineLayout(manualLayoutRef.current);
      setSavedAt(nowTime());
      pushLog({ level: 'success', text: `已上线 V${next.bmVersion}（业务本体已写入资产）` });
      await refreshRecords();
    } catch (error) {
      pushLog({ level: 'error', text: `上线失败：${errorText(error)}` });
      setNotice(errorText(error));
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [ensureSaved, findOverlaps, pushLog, refreshRecords]);

  const resolveOverlapPrompt = React.useCallback(async (action: 'save' | 'publish'): Promise<void> => {
    setOverlapPrompt(null);
    if (action === 'save') {
      await saveRecord(true);
    } else {
      await publishModel(true);
    }
  }, [publishModel, saveRecord]);

  const openOverlapModel = React.useCallback(async (modelKey: string): Promise<void> => {
    setOverlapPrompt(null);
    setLauncherOpen(false);
    if (recordRef.current && dirtyRef.current) {
      const saved = await saveRecord(true);
      if (!saved) {
        return;
      }
    }
    await openRecord(modelKey);
  }, [openRecord, saveRecord]);

  const openMergeWizard = React.useCallback(async (sourceModelKey: string,
                                                 defaultTargetKey?: string): Promise<void> => {
    setOverlapPrompt(null);
    setLauncherOpen(false);
    if (recordRef.current?.modelKey === sourceModelKey && dirtyRef.current) {
      const saved = await saveRecord(true);
      if (!saved) {
        return;
      }
    }
    setMergeWizard({ sourceModelKey, ...(defaultTargetKey ? { defaultTargetKey } : {}) });
  }, [saveRecord]);

  const finishMerge = React.useCallback(async (targetModelKey: string): Promise<void> => {
    setMergeWizard(null);
    await refreshRecords();
    await openRecord(targetModelKey);
  }, [openRecord, refreshRecords]);

  const saveCheckpoint = React.useCallback(async (): Promise<void> => {
    if (!recordRef.current) {
      return;
    }
    await ensureSaved();
  }, [ensureSaved]);

  const draftFromTables = React.useCallback((): void => {
    const currentContext = contextRef.current;
    if (!currentContext) {
      return;
    }
    const next =
      modelRef.current.entities.length === 0
        ? addMissingEntitiesFromContext(emptyModelSpec(), currentContext)
        : addMissingEntitiesFromContext(modelRef.current, currentContext);
    applyModel(next);
  }, [applyModel]);

  const undo = React.useCallback((): void => {
    const previous = undoRef.current.pop();
    if (!previous) {
      return;
    }
    redoRef.current.push(modelRef.current);
    modelRef.current = previous;
    lastEditAtRef.current = 0;
    setModel(previous);
  }, []);

  const redo = React.useCallback((): void => {
    const next = redoRef.current.pop();
    if (!next) {
      return;
    }
    undoRef.current.push(modelRef.current);
    modelRef.current = next;
    lastEditAtRef.current = 0;
    setModel(next);
  }, []);

  const deleteEntity = React.useCallback(
    (entityCode: string): void => {
      const entity = modelRef.current.entities.find(item => item.entityCode === entityCode);
      if (!entity) {
        return;
      }
      const relations = modelRef.current.relations.filter(
        relation => relation.fromEntity === entityCode || relation.toEntity === entityCode
      );
      const confirmed = window.confirm(`删除实体「${entity.name || entityCode}」？将同时删除 ${relations.length} 条相关关系，可撤销。`);
      if (!confirmed) {
        return;
      }
      applyModel({
        ...modelRef.current,
        entities: modelRef.current.entities.filter(item => item.entityCode !== entityCode),
        relations: modelRef.current.relations.filter(relation => relation.fromEntity !== entityCode && relation.toEntity !== entityCode)
      });
      setSelection(null);
    },
    [applyModel]
  );

  const deleteRelation = React.useCallback(
    (relationCode: string): void => {
      applyModel({
        ...modelRef.current,
        relations: modelRef.current.relations.filter(relation => relation.relationCode !== relationCode)
      });
      setSelection(null);
    },
    [applyModel]
  );

  const createRelation = React.useCallback(
    (fromEntity: string, toEntity: string): void => {
      const current = modelRef.current;
      const existing = new Set(current.relations.map(relation => relation.relationCode));
      let code = `${fromEntity}_ref_${toEntity}`;
      let index = 2;
      while (existing.has(code)) {
        code = `${fromEntity}_ref_${toEntity}_${index}`;
        index += 1;
      }
      const from = current.entities.find(entity => entity.entityCode === fromEntity);
      const to = current.entities.find(entity => entity.entityCode === toEntity);
      applyModel({
        ...current,
        relations: [
          ...current.relations,
          {
            relationCode: code,
            name: `${from?.name ?? fromEntity} 关联 ${to?.name ?? toEntity}`,
            fromEntity,
            toEntity,
            cardinality: 'many_to_one',
            optional: false,
            evidence: []
          }
        ]
      });
      setSelection({ kind: 'relation', code });
    },
    [applyModel]
  );

  const openEntityEditor = React.useCallback((code?: string): void => setEntityEditor({ code: code ?? null }), []);
  const openRelationEditor = React.useCallback((code?: string): void => setRelationEditor({ code: code ?? null }), []);

  const saveEntity = React.useCallback(
    (next: ModelSpecEntity): void => {
      const editingCode = entityEditor?.code ?? null;
      const current = modelRef.current;
      if (editingCode != null) {
        applyModel({
          ...current,
          entities: current.entities.map(entity => (entity.entityCode === editingCode ? next : entity))
        });
      } else {
        applyModel({ ...current, entities: [...current.entities, next] });
      }
      setSelection({ kind: 'entity', code: next.entityCode });
      setEntityEditor(null);
    },
    [applyModel, entityEditor]
  );

  const saveRelation = React.useCallback(
    (next: ModelSpecRelation): void => {
      const editingCode = relationEditor?.code ?? null;
      const current = modelRef.current;
      if (editingCode != null) {
        applyModel({
          ...current,
          relations: current.relations.map(relation => (relation.relationCode === editingCode ? next : relation))
        });
      } else {
        applyModel({ ...current, relations: [...current.relations, next] });
      }
      setSelection({ kind: 'relation', code: next.relationCode });
      setRelationEditor(null);
    },
    [applyModel, relationEditor]
  );

  // 快捷键：保存检查点 / 撤销 / 重做（输入框内保留原生行为）
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const root = rootRef.current;
      if (!root || root.getClientRects().length === 0) {
        return;
      }
      const meta = event.metaKey || event.ctrlKey;
      if (!meta) {
        return;
      }
      if (event.key.toLowerCase() === 's') {
        event.preventDefault();
        void saveCheckpoint();
        return;
      }
      const target = event.target as HTMLElement | null;
      const editing =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (editing) {
        return;
      }
      if (event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) {
          redo();
        } else {
          undo();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [redo, saveCheckpoint, undo]);

  // 启动：恢复上次建模记录，并加载记录列表
  React.useEffect(() => {
    let alive = true;
    void (async () => {
      await refreshRecords();
      let last: string | null = null;
      try {
        last = window.localStorage.getItem(LAST_RECORD_KEY);
      } catch {
        last = null;
      }
      if (alive && last) {
        await openRecord(last);
      }
    })();
    return () => {
      alive = false;
    };
    // 只在挂载时执行一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const total = batches.length;
  const generated = Math.max(0, activeBatch - 1);
  const allDone = total > 0 && generated >= total;
  const currentBatchIndex = Math.min(Math.max(activeBatch, 1), Math.max(total, 1));
  const currentBatch = batches[currentBatchIndex - 1];
  const stageProgress = React.useMemo(
    () => ({
      entities: completedStages.includes('entities'),
      attributes: completedStages.includes('attributes'),
      relations: completedStages.includes('relations')
    }),
    [completedStages]
  );
  const errorCount = issues.filter(issue => issue.severity === 'error' || issue.severity === 'conflict').length;
  const relationGroups = uniqueRelationCount(model);
  const individualCount = model.entities.reduce((sum, entity) => sum + (entity.enumIndividuals?.length ?? 0), 0);
  const selectionLabel = selection ? (selection.kind === 'entity' ? `实体 ${selection.code}` : `关系 ${selection.code}`) : '未选中';
  const statusText =
    notice ||
    (record ? `已选 ${selectionLabel} · ${dirty ? '未保存 · 已本地备份' : '已保存'}${savedAt ? ` · ${savedAt}` : ''}` : '尚未创建建模记录');

  return (
    <div className="om-workbench" ref={rootRef}>
      <header className="om-topbar">
        <div className="om-topbar__identity">
          <span className="om-topbar__logo">本体建模</span>
          {record ? (
            <input
              className="om-topbar__name-input"
              value={modelName}
              title={`${record.title}（模型名称，保存后生效）`}
              onChange={event => setModelName(event.target.value)}
              disabled={busy}
            />
          ) : (
            <span className="om-topbar__title om-topbar__title--muted">未选择模型</span>
          )}
          {record && <span className="om-topbar__title om-topbar__title--muted">{record.title}</span>}
          {record && <span className={`om-status om-status--${bmStatusClass(record.bmStatus)}`}>{bmStatusLabel(record.bmStatus)}</span>}
          {record?.mergedInto && (
            <span className="om-status om-status--merged" title={`已合并到 ${record.mergedInto}`}>已合并</span>
          )}
          {record && (
            <span className="om-topbar__save">
              {dirty ? '未保存 · 已本地备份' : `已保存${savedAt ? ` ${savedAt}` : ''}`}
              {record.bmVersion > 0 ? ` · V${record.bmVersion}` : ''}
            </span>
          )}
        </div>

        <div className="om-topbar__actions">
          <div className="om-session-select">
            <select
              className="om-select"
              value={record ? record.modelKey : ''}
              onChange={event => {
                const value = event.target.value;
                if (value === '__new__') {
                  setLauncherOpen(true);
                  return;
                }
                if (value === '__merge__') {
                  if (record) {
                    void openMergeWizard(record.modelKey);
                  }
                  return;
                }
                if (value) {
                  void openRecord(value);
                }
              }}
              disabled={busy}
            >
              <option value="" disabled>
                选择已有模型…
              </option>
              <option value="__new__">＋ 新建模型…</option>
              {record && !record.mergedInto && <option value="__merge__">⇄ 合并模型…</option>}
              {records.filter(item => showMerged || !item.mergedInto).map(item => (
                <option key={item.modelKey} value={item.modelKey}>
                  {item.modelName || item.title} · V{item.bmVersion} {bmStatusLabel(item.bmStatus)}
                  {item.mergedInto ? ' · 已合并' : ''}
                </option>
              ))}
            </select>
            <ChevronDown size={12} className="om-session-select__icon" />
          </div>
          <label className="om-topbar__merged-toggle" title="默认隐藏已合并模型">
            <input type="checkbox" checked={showMerged} onChange={event => setShowMerged(event.target.checked)} />
            显示已合并
          </label>

          <span className={`om-pending ${issues.length > 0 ? 'om-pending--warn' : 'om-pending--ok'}`}>
            {errorCount > 0 ? `阻断 ${errorCount}` : issues.length > 0 ? `待处理 ${issues.length}` : '无待处理'}
          </span>

          <button
            type="button"
            className={`om-btn ${viewMode === 'report' ? 'om-btn--active' : ''}`}
            onClick={() => setViewMode(current => (current === 'canvas' ? 'report' : 'canvas'))}
            disabled={!record || busy}
            title={viewMode === 'report' ? '返回可编辑画布' : '查看完整业务本体报告'}
          >
            {viewMode === 'report' ? <PenLine size={13} /> : <BookOpen size={13} />}
            {viewMode === 'report' ? '返回编辑' : '报告视图'}
          </button>

          <button type="button" className="om-btn" onClick={() => void validateModel()} disabled={!record || busy}>
            <ShieldCheck size={13} /> 校验
          </button>
          <button
            type="button"
            className="om-btn"
            onClick={() => void saveCheckpoint()}
            disabled={!record || busy || Boolean(record.mergedInto)}
            title="保存本地编辑 (Cmd/Ctrl+S)"
          >
            <Save size={13} /> 保存
          </button>
          <button type="button" className="om-btn om-btn--primary" onClick={() => void publishModel()}
            disabled={!record || busy || Boolean(record.mergedInto)}>
            <CheckCircle2 size={13} /> 上线
          </button>
        </div>
      </header>

      <div className="om-main">
        {viewMode === 'report' ? (
          <ModelingReportView
            model={model}
            title={record?.modelName || record?.title}
            layout={layout}
            centerCode={autoResult.centerCode}
          />
        ) : (
        <>
        <section className="om-result">
          <div className="om-result__toolbar">
            <span className="om-result__title">业务建模结果</span>
            <div className="om-result__tools">
              <button
                type="button"
                className={`om-btn om-btn--small ${showLogs ? 'om-btn--active' : ''}`}
                title="展开/收起运行日志"
                onClick={() => setShowLogs(value => !value)}
              >
                <ScrollText size={12} /> 运行日志 {logs.length}
              </button>
              <button
                type="button"
                className={`om-btn om-btn--small ${showRelations ? 'om-btn--active' : ''}`}
                title="展开/收起关系明细表（反向关系已合并）"
                onClick={() => setShowRelations(value => !value)}
              >
                <TableProperties size={12} /> 关系表 {stageProgress.relations ? relationGroups : '待生成'}
              </button>
              <button
                type="button"
                className="om-btn om-btn--small"
                title="手动添加节点"
                onClick={() => openEntityEditor()}
                disabled={!record || busy}
              >
                <Plus size={12} /> 添加节点
              </button>
              <button
                type="button"
                className="om-btn om-btn--small"
                title={model.entities.length < 2 ? '至少需要两个节点才能添加关系' : '手动添加关系'}
                onClick={() => openRelationEditor()}
                disabled={!record || busy || model.entities.length < 2}
              >
                <GitBranch size={12} /> 添加关系
              </button>
              <button
                type="button"
                className={`om-icon-btn ${showInspector ? 'om-icon-btn--active' : ''}`}
                title={showInspector ? '收起检查器' : '展开检查器'}
                onClick={() => setShowInspector(value => !value)}
              >
                <PanelRight size={14} />
              </button>
              <button type="button" className="om-icon-btn" title="撤销 (Cmd/Ctrl+Z)" onClick={undo}>
                <Undo2 size={14} />
              </button>
              <button type="button" className="om-icon-btn" title="重做 (Shift+Cmd/Ctrl+Z)" onClick={redo}>
                <Redo2 size={14} />
              </button>
              <button type="button" className="om-icon-btn" title="按承载表补齐实体" onClick={draftFromTables} disabled={!context}>
                <Table2 size={14} />
              </button>
            </div>
          </div>

          {(total > 0 || busy) && (
            <div className="om-batch">
              <span className="om-batch__title">
                {total > 0 ? `阶段 ${busy ? currentBatchIndex : Math.min(generated, total)}/${total}` : '阶段 ?'}
              </span>
              {currentBatch && (
                <span className="om-batch__meta">
                  {currentBatch.domainName || '建模阶段'} · {currentBatch.tableAssetIds.length} 张表
                </span>
              )}
              <span className="om-batch__progress">
                {busy ? (
                  <>
                    <Loader2 size={12} className="om-spin" /> {progress || '处理中…'}
                  </>
                ) : allDone ? (
                  '全部阶段已生成'
                ) : (
                  `已生成 ${generated} 批`
                )}
              </span>
              <span className="om-batch__spacer" />
              <button
                type="button"
                className="om-btn om-btn--primary om-btn--small"
                onClick={() => void confirmBatch()}
                disabled={busy || generated < 1}
              >
                <CheckCircle2 size={12} /> {allDone ? '确认完成' : '确认并继续'}
              </button>
              <button
                type="button"
                className="om-btn om-btn--small"
                onClick={() => void regenerateBatch()}
                disabled={busy || generated < 1}
              >
                <Sparkles size={12} /> 重新生成本阶段
              </button>
            </div>
          )}

          {stageError && (
            <div className="om-stage-error" role="alert">
              <AlertCircle size={13} />
              <span>阶段推进失败：{stageError.message}</span>
              <button
                type="button"
                className="om-btn om-btn--small"
                disabled={busy}
                onClick={() => {
                  const failed = stageError;
                  setStageError(null);
                  void runModelForBatch(failed.index, batchesRef.current);
                }}
              >
                重试本阶段
              </button>
              <button type="button" className="om-icon-btn" title="关闭" onClick={() => setStageError(null)}>
                ×
              </button>
            </div>
          )}

          {record && model.entities.length === 0 && !busy && (
            <div className="om-result__hint">
              <span>还没有模型结果。可以点击顶部「Agent 生成」按阶段生成，也可以先按承载表生成结构初稿。</span>
              <div className="om-result__hint-actions">
                <button type="button" className="om-btn om-btn--primary om-btn--small" onClick={() => void startGeneration()}>
                  <Sparkles size={12} /> Agent 生成
                </button>
                <button type="button" className="om-btn om-btn--small" onClick={draftFromTables} disabled={!context}>
                  <Plus size={12} /> 从表生成初稿
                </button>
              </div>
            </div>
          )}

          <div className="om-result__body">
            <ModelingCanvas
              model={model}
              layout={layout}
              selection={selection}
              issues={issues}
              onSelect={setSelection}
              onMoveEntity={(entityCode, position) => setManualLayout(prev => ({ ...prev, [entityCode]: position }))}
              onCreateRelation={createRelation}
              onEditEntity={openEntityEditor}
              onEditRelation={openRelationEditor}
              centerCode={autoResult.centerCode}
            />
            {showInspector && (
              <ModelingInspector
                model={model}
                context={context}
                selection={selection}
                issues={issues}
                stageProgress={stageProgress}
                onChange={next => applyModel(next)}
                onSelect={setSelection}
                onEditEntity={openEntityEditor}
                onEditRelation={openRelationEditor}
                onDeleteEntity={deleteEntity}
                onDeleteRelation={deleteRelation}
              />
            )}
          </div>

          {showLogs && (
            <ModelingRunLogPanel
              logs={logs}
              busy={busy}
              progress={progress}
              onClear={clearLogs}
              onClose={() => setShowLogs(false)}
            />
          )}

          {showRelations && (
            <ModelingRelationTable
              model={model}
              selection={selection}
              onSelect={setSelection}
              onEditRelation={openRelationEditor}
              onClose={() => setShowRelations(false)}
            />
          )}
        </section>
        </>
        )}
      </div>

      <footer className="om-statusbar">
        <span>{statusText}</span>
        <span className="om-statusbar__right">
          <span>
            {model.entities.length} 实体 · {stageProgress.relations ? `${relationGroups} 组关系（${model.relations.length} 条）` : '关系待生成'} ·{' '}
            {model.domains.length} 域{individualCount > 0 ? ` · ${individualCount} 枚举个体` : ''}
          </span>
          <span className={errorCount > 0 ? 'om-statusbar__error' : ''}>{errorCount > 0 ? `${errorCount} 个阻断问题` : '校验无阻断'}</span>
          <span>Cmd/Ctrl+S 保存 · Cmd/Ctrl+Z 撤销</span>
        </span>
      </footer>

      {launcherOpen && (
        <div className="om-modal" role="dialog" aria-modal="true">
          <div className="om-modal__mask" onClick={() => !busy && setLauncherOpen(false)} />
          <div className="om-modal__content">
            <SessionLauncher busy={phase === 'creating'} onCreate={createRecord}
              onOpenModel={modelKey => void openOverlapModel(modelKey)}
              onClose={() => setLauncherOpen(false)} />
          </div>
        </div>
      )}

      {overlapPrompt && (
        <div className="om-modal" role="dialog" aria-modal="true">
          <div className="om-modal__mask" onClick={() => setOverlapPrompt(null)} />
          <div className="om-modal__content">
            <div className="om-overlap-modal">
              <div className="om-overlap-modal__head">
                <AlertTriangle size={15} />
                <span>{overlapPrompt.action === 'publish' ? '上线前' : '保存前'}检测到表重合</span>
              </div>
              <div className="om-overlap__hint">
                以下模型使用了相同的表，建议合并到已有模型继续迭代。当前只做提示，不会自动合并。
              </div>
              {overlapPrompt.overlaps.map(item => (
                <div className="om-overlap__item" key={item.modelKey}>
                  <div className="om-overlap__model">
                    <span>{item.modelName}</span>
                    <span className="om-overlap__meta">V{item.bmVersion} · {item.tableCount} 张重合表</span>
                  </div>
                  <div className="om-overlap__tables">{item.tables.join('、')}</div>
                  <div className="om-overlap__actions">
                    <button type="button" className="om-btn om-btn--small"
                      onClick={() => void openOverlapModel(item.modelKey)}>
                      打开该模型
                    </button>
                    <button type="button" className="om-btn om-btn--small om-btn--primary"
                      onClick={() => void openMergeWizard(record?.modelKey ?? '', item.modelKey)}>
                      合并模型
                    </button>
                  </div>
                </div>
              ))}
              <div className="om-overlap-modal__actions">
                <button type="button" className="om-btn" onClick={() => setOverlapPrompt(null)}>取消</button>
                <button type="button" className="om-btn om-btn--primary"
                  onClick={() => void resolveOverlapPrompt(overlapPrompt.action)}>
                  仍然{overlapPrompt.action === 'publish' ? '上线' : '保存'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {mergeWizard && (
        <ModelMergeWizard
          sourceModelKey={mergeWizard.sourceModelKey}
          defaultTargetKey={mergeWizard.defaultTargetKey}
          models={records}
          onClose={() => setMergeWizard(null)}
          onMerged={modelKey => void finishMerge(modelKey)}
        />
      )}

      {entityEditor && (
        <EntityEditorModal
          model={model}
          entity={
            entityEditor.code ? model.entities.find(entity => entity.entityCode === entityEditor.code) : undefined
          }
          onClose={() => setEntityEditor(null)}
          onSave={saveEntity}
        />
      )}

      {relationEditor && (
        <RelationEditorModal
          model={model}
          relation={
            relationEditor.code
              ? model.relations.find(relation => relation.relationCode === relationEditor.code)
              : undefined
          }
          onClose={() => setRelationEditor(null)}
          onSave={saveRelation}
        />
      )}
    </div>
  );
};

export default ModelingWorkspace;
