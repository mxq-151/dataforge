/**
 * 本体建模工作台：左侧智能体对话框，右侧模型结果（画布 + 检查器）。
 *
 * 数据流：ModelSpec 是唯一编辑对象；画布/检查器/智能体都读写它。
 * - Agent 分批产出由 services/ontologyModelingAgent 完成，本组件负责编排与合并；
 * - 所有编辑先入撤销栈，自动写本地草稿，保存后成为后端修订；
 * - 校验/应用/审批/发布都作用在「已保存修订」上，因此执行前会自动保存。
 */

import React from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  GitBranch,
  LayoutGrid,
  Loader2,
  PanelRight,
  PenLine,
  Play,
  Plus,
  Rocket,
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
import type { DdlContext, ModelSpec, ModelSpecEntity, ModelSpecRelation, ModelingSession, ValidationIssue } from '../../api/ontologyModeling';
import { planOntologyModelingBatches, runOntologyModeling } from '../../services/ontologyModelingAgent';
import type { ModelingRunLog, OntologyModelingBatch, OntologyModelingStage } from '../../services/ontologyModelingAgent';
import { addMissingEntitiesFromContext, emptyModelSpec, normalizeModelSpec, radialLayout, uniqueRelationCount, CANVAS_RADIAL_OPTIONS } from './ontologyModelSpec';
import ModelingCanvas from './ModelingCanvas';
import ModelingInspector from './ModelingInspector';
import ModelingRelationTable from './ModelingRelationTable';
import ModelingReportView from './ModelingReportView';
import ModelingRunLogPanel from './ModelingRunLogPanel';
import type { ModelingLogEntry } from './ModelingRunLogPanel';
import SessionLauncher from './SessionLauncher';
import type { SessionCreatePayload } from './SessionLauncher';
import ModelingChatPanel from './ModelingChatPanel';
import type { ModelingChatMessage } from './ModelingChatPanel';
import { EntityEditorModal, RelationEditorModal } from './ModelingEditModal';
import './OntologyModelingPanel.css';

type Phase = 'idle' | 'creating' | 'planning' | 'generating' | 'saving' | 'validating' | 'applying' | 'approving' | 'publishing';
type Selection = { kind: 'entity' | 'relation'; code: string } | null;

const DRAFT_PREFIX = 'ontology-modeling:draft:';
const LAYOUT_PREFIX = 'ontology-modeling:layout:';
const LAST_SESSION_KEY = 'ontology-modeling:last-session';

const nowTime = (): string => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const STATUS_LABEL: Record<string, string> = {
  DRAFT: '草稿',
  REVIEWING: '待确认',
  APPLIED: '已应用',
  PUBLISHED: '已发布',
  CANCELLED: '已取消'
};

const statusLabel = (status: string): string => STATUS_LABEL[status] || status;

interface StoredDraft {
  model: ModelSpec;
  savedAt: string;
}

const readDraft = (sessionId: number): StoredDraft | null => {
  try {
    const raw = window.localStorage.getItem(`${DRAFT_PREFIX}${sessionId}`);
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

const writeDraft = (sessionId: number, model: ModelSpec): void => {
  try {
    window.localStorage.setItem(`${DRAFT_PREFIX}${sessionId}`, JSON.stringify({ model, savedAt: nowTime() }));
  } catch {
    // 本地存储不可用时只影响刷新恢复，不阻断编辑
  }
};

const clearDraft = (sessionId: number): void => {
  try {
    window.localStorage.removeItem(`${DRAFT_PREFIX}${sessionId}`);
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

/** 读取会话里用户手动拖过的节点位置；自动布局结果不入库，保证重开时只回显手动位置。 */
const readLayout = (sessionId: number): StoredPositions => {
  try {
    const raw = window.localStorage.getItem(`${LAYOUT_PREFIX}${sessionId}`);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as { positions?: unknown };
    if (!parsed || typeof parsed !== 'object' || typeof parsed.positions !== 'object' || parsed.positions === null) {
      return {};
    }
    const positions: StoredPositions = {};
    Object.entries(parsed.positions as Record<string, unknown>).forEach(([code, value]) => {
      if (isStoredPoint(value)) {
        positions[code] = { x: value.x, y: value.y };
      }
    });
    return positions;
  } catch {
    return {};
  }
};

const writeLayout = (sessionId: number, positions: StoredPositions): void => {
  try {
    window.localStorage.setItem(`${LAYOUT_PREFIX}${sessionId}`, JSON.stringify({ positions }));
  } catch {
    // 本地存储不可用时只影响回显，不阻断拖拽
  }
};

const clearLayout = (sessionId: number): void => {
  try {
    window.localStorage.removeItem(`${LAYOUT_PREFIX}${sessionId}`);
  } catch {
    // 忽略
  }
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
  const [session, setSession] = React.useState<ModelingSession | null>(null);
  const [sessions, setSessions] = React.useState<ModelingSession[]>([]);
  const [context, setContext] = React.useState<DdlContext | null>(null);
  const [model, setModel] = React.useState<ModelSpec>(emptyModelSpec);
  const [baseline, setBaseline] = React.useState<ModelSpec>(emptyModelSpec);
  const [manualLayout, setManualLayout] = React.useState<StoredPositions>({});
  const [selection, setSelection] = React.useState<Selection>(null);
  const [issues, setIssues] = React.useState<ValidationIssue[]>([]);
  const [batches, setBatches] = React.useState<OntologyModelingBatch[]>([]);
  const [activeBatch, setActiveBatch] = React.useState(1);
  const [phase, setPhase] = React.useState<Phase>('idle');
  const [progress, setProgress] = React.useState<string | null>(null);
  const [messages, setMessages] = React.useState<ModelingChatMessage[]>([]);
  const [launcherOpen, setLauncherOpen] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<string | null>(null);
  const [revisionNo, setRevisionNo] = React.useState(0);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [showRelations, setShowRelations] = React.useState(false);
  const [showInspector, setShowInspector] = React.useState(true);
  const [viewMode, setViewMode] = React.useState<'canvas' | 'report'>('canvas');
  const [logs, setLogs] = React.useState<ModelingLogEntry[]>([]);
  const [showLogs, setShowLogs] = React.useState(false);
  const [completedStages, setCompletedStages] = React.useState<OntologyModelingStage[]>([]);
  const [stageError, setStageError] = React.useState<{ index: number; message: string } | null>(null);
  /** 节点 / 关系手动新增与编辑弹窗；code 为空表示新增。 */
  const [entityEditor, setEntityEditor] = React.useState<{ code: string | null } | null>(null);
  const [relationEditor, setRelationEditor] = React.useState<{ code: string | null } | null>(null);

  const rootRef = React.useRef<HTMLDivElement>(null);
  const modelRef = React.useRef<ModelSpec>(model);
  const sessionRef = React.useRef<ModelingSession | null>(session);
  const contextRef = React.useRef<DdlContext | null>(context);
  const batchesRef = React.useRef<OntologyModelingBatch[]>(batches);
  const activeBatchRef = React.useRef(activeBatch);
  const revisionNoRef = React.useRef(revisionNo);
  const undoRef = React.useRef<ModelSpec[]>([]);
  const redoRef = React.useRef<ModelSpec[]>([]);
  const lastEditAtRef = React.useRef(0);
  const messageSeq = React.useRef(0);
  const logSeq = React.useRef(0);
  const dirtyRef = React.useRef(false);
  const layoutSessionRef = React.useRef<number | null>(null);

  const busy = phase !== 'idle';
  const dirty = React.useMemo(() => JSON.stringify(model) !== JSON.stringify(baseline), [model, baseline]);

  React.useEffect(() => {
    modelRef.current = model;
  }, [model]);
  React.useEffect(() => {
    sessionRef.current = session;
  }, [session]);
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
    revisionNoRef.current = revisionNo;
  }, [revisionNo]);
  React.useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  /**
   * 自动布局只在没有手动位置的节点上生效。
   * 连接结构未变时复用同一套自动坐标，避免编辑属性触发整图重排与连线重算。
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
            (entity.subClassOf ?? []).join(','),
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

  // 用户拖拽产生的手动位置按会话持久化，重开会话时回显
  React.useEffect(() => {
    if (!session || layoutSessionRef.current !== session.id) {
      return;
    }
    writeLayout(session.id, manualLayout);
  }, [manualLayout, session]);

  // 本地草稿：编辑 1.2s 后写入；保存成功后移除，避免下次打开误报「未保存草稿」
  React.useEffect(() => {
    if (!session) {
      return;
    }
    const sessionId = session.id;
    if (!dirty) {
      clearDraft(sessionId);
      return;
    }
    const timer = window.setTimeout(() => writeDraft(sessionId, model), 1200);
    return () => window.clearTimeout(timer);
  }, [model, session, dirty]);

  // 选中对象时自动展开检查器，避免右侧只留画布
  React.useEffect(() => {
    if (selection) {
      setShowInspector(true);
    }
  }, [selection]);

  /** 重排：丢弃全部手动位置，回到自动布局。 */
  const relayout = React.useCallback(() => {
    setManualLayout({});
    const current = sessionRef.current;
    if (current) {
      clearLayout(current.id);
    }
  }, []);

  const pushMessage = React.useCallback((role: ModelingChatMessage['role'], text: string, tone?: 'error' | 'ok') => {
    messageSeq.current += 1;
    const message: ModelingChatMessage = {
      id: `m${messageSeq.current}`,
      role,
      text,
      time: nowTime(),
      ...(tone ? { tone } : {})
    };
    setMessages(prev => [...prev, message]);
  }, []);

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

  const refreshSessions = React.useCallback(async () => {
    try {
      const res = await ontologyModelingApi.listSessions({ limit: 50 });
      setSessions(res.data.records || []);
    } catch {
      // 列表失败不影响当前会话
    }
  }, []);

  const loadContext = React.useCallback(
    async (digest: string): Promise<DdlContext | null> => {
      try {
        const res = await ontologyModelingApi.getDdlContext(digest);
        contextRef.current = res.data;
        setContext(res.data);
        return res.data;
      } catch (error) {
        contextRef.current = null;
        setContext(null);
        pushMessage('system', `表上下文加载失败：${errorText(error)}`, 'error');
        return null;
      }
    },
    [pushMessage]
  );

  const resetGenerationState = (): void => {
    batchesRef.current = [];
    setBatches([]);
    activeBatchRef.current = 1;
    setActiveBatch(1);
    setStageError(null);
    clearLogs();
  };

  const openSession = React.useCallback(
    async (id: number): Promise<void> => {
      try {
        setPhase('creating');
        setProgress('正在打开建模会话…');
        pushLog({ level: 'info', text: `正在打开建模会话 #${id}…` });
        const res = await ontologyModelingApi.getSession(id);
        const next = res.data;
        const savedModel = normalizeModelSpec(next.revision?.modelSpec ?? emptyModelSpec());
        const storedRevision = next.currentRevisionNo ?? 0;
        sessionRef.current = next;
        layoutSessionRef.current = next.id;
        setManualLayout(readLayout(next.id));
        setSession(next);
        revisionNoRef.current = storedRevision;
        setRevisionNo(storedRevision);
        setIssues(next.revision?.validation?.issues ?? []);
        resetGenerationState();
        setSelection(null);
        setEntityEditor(null);
        setRelationEditor(null);
        setNotice(null);
        setBaseline(savedModel);
        const draft = readDraft(id);
        if (draft) {
          applyModel(draft.model, false);
          pushMessage('system', `已恢复本地未保存草稿（${draft.savedAt}）。`);
        } else {
          applyModel(savedModel, false);
        }
        setSavedAt(
          storedRevision > 0 ? (next.updatedAt ? new Date(next.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : nowTime()) : null
        );
        setMessages([]);
        pushMessage(
          'assistant',
          `已打开会话「${next.title}」，当前修订 R${storedRevision}。${next.status === 'DRAFT' ? '点击「Agent 生成」按实体类 → 属性 → 关系生成模型，也可以直接对我说建模目标。' : '可以继续编辑，或对我说新的建模要求。'}`
        );
        try {
          window.localStorage.setItem(LAST_SESSION_KEY, String(id));
        } catch {
          // 忽略
        }
        const loadedContext = await loadContext(next.ddlDigest);
        if (loadedContext) {
          // 恢复阶段进度：按已落库的 provenance.stages（旧模型按内容兜底）定位下一阶段，
          // 避免刷新后把「属性/关系尚未运行」误显示成 0 关系。
          const planned = await planOntologyModelingBatches(loadedContext);
          batchesRef.current = planned.batches;
          setBatches(planned.batches);
          const done = completedStagesOf(draft ? draft.model : savedModel);
          setCompletedStages(done);
          const index = Math.min(nextStageIndex(done, planned.batches.length), planned.batches.length + 1);
          activeBatchRef.current = index;
          setActiveBatch(index);
        }
        pushLog({ level: 'info', text: `会话「${next.title}」已打开，当前修订 R${storedRevision}` });
      } catch (error) {
        pushMessage('system', `打开会话失败：${errorText(error)}`, 'error');
        pushLog({ level: 'error', text: `打开会话失败：${errorText(error)}` });
      } finally {
        setPhase('idle');
        setProgress(null);
      }
    },
    [applyModel, loadContext, pushLog, pushMessage]
  );

  const createSession = React.useCallback(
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
        setProgress('正在创建建模会话…');
        pushLog({ level: 'info', text: '正在创建建模会话…' });
        const sessionRes = await ontologyModelingApi.createSession({
          ddlDigest: nextContext.digest,
          title: payload.title
        });
        const created = sessionRes.data;
        contextRef.current = nextContext;
        setContext(nextContext);
        sessionRef.current = created;
        layoutSessionRef.current = created.id;
        setManualLayout({});
        setSession(created);
        revisionNoRef.current = 0;
        setRevisionNo(0);
        setBaseline(emptyModelSpec());
        applyModel(emptyModelSpec(), false);
        resetGenerationState();
        setCompletedStages([]);
        setIssues([]);
        setSelection(null);
        setEntityEditor(null);
        setRelationEditor(null);
        setSavedAt(null);
        setNotice(null);
        setLauncherOpen(false);
        setMessages([]);
        pushMessage(
          'assistant',
          `会话「${created.title}」已创建，已加载 ${nextContext.tables.length} 张表。点击「Agent 生成」按实体类 → 属性 → 关系生成模型，也可以直接对我说建模目标。`
        );
        pushLog({ level: 'success', text: `会话「${created.title}」已创建（#${created.id}），等待开始建模` });
        try {
          window.localStorage.setItem(LAST_SESSION_KEY, String(created.id));
        } catch {
          // 忽略
        }
        await refreshSessions();
      } catch (error) {
        pushMessage('system', `创建会话失败：${errorText(error)}`, 'error');
        pushLog({ level: 'error', text: `创建会话失败：${errorText(error)}` });
        setNotice(errorText(error));
      } finally {
        setPhase('idle');
        setProgress(null);
      }
    },
    [applyModel, pushLog, pushMessage, refreshSessions]
  );

  const saveRevision = React.useCallback(async (kind: 'AGENT' | 'HUMAN'): Promise<boolean> => {
    const current = sessionRef.current;
    if (!current) {
      return false;
    }
    if (kind === 'HUMAN' && !dirtyRef.current && revisionNoRef.current > 0) {
      return true;
    }
    const res = await ontologyModelingApi.saveRevision(current.id, {
      modelSpec: modelRef.current,
      expectedRevisionNo: revisionNoRef.current,
      kind
    });
    revisionNoRef.current = res.data.revisionNo;
    setRevisionNo(res.data.revisionNo);
    setBaseline(modelRef.current);
    setSavedAt(nowTime());
    setSession(prev => (prev ? { ...prev, currentRevisionNo: res.data.revisionNo, status: res.data.status } : prev));
    return true;
  }, []);

  const ensureSaved = React.useCallback(
    async (kind: 'AGENT' | 'HUMAN'): Promise<boolean> => {
      if (!dirtyRef.current && revisionNoRef.current > 0) {
        return true;
      }
      setPhase('saving');
      setProgress('正在保存修订…');
      try {
        const ok = await saveRevision(kind);
        if (ok && sessionRef.current) {
          clearDraft(sessionRef.current.id);
        }
        return ok;
      } catch (error) {
        pushMessage('system', `保存修订失败：${errorText(error)}`, 'error');
        return false;
      } finally {
        setPhase('idle');
        setProgress(null);
      }
    },
    [pushMessage, saveRevision]
  );

  const runModelForBatch = React.useCallback(
    async (index: number, plan: OntologyModelingBatch[], instruction?: string): Promise<void> => {
      const currentContext = contextRef.current;
      if (!currentContext) {
        pushMessage('assistant', '当前会话缺少表上下文（可能已过期），请新建会话后重试。', 'error');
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
          pushMessage('assistant', '本阶段未产出实体或关系，请补充字段注释或调整阶段后重试。', 'error');
          pushLog({ level: 'warn', stage, text: `${stageName}阶段未产出实体或关系` });
        } else {
          pushMessage(
            'assistant',
            `${plan[index - 1]?.domainName ?? '建模'}阶段 ${index}/${plan.length} 完成：实体 ${result.model.entities.length} 个、关系 ${result.model.relations.length} 条。请在右侧检查，确认后继续下一阶段。`,
            'ok'
          );
        }
        try {
          setPhase('saving');
          setProgress('正在保存本阶段结果…');
          pushLog({ level: 'info', stage, text: '正在保存本阶段结果…' });
          await saveRevision('AGENT');
          if (sessionRef.current) {
            clearDraft(sessionRef.current.id);
          }
          pushLog({ level: 'success', stage, text: `本阶段结果已保存为修订 R${revisionNoRef.current}` });
        } catch (error) {
          pushMessage('system', `本阶段结果自动保存失败：${errorText(error)}`, 'error');
          pushLog({ level: 'error', stage, text: `本阶段结果自动保存失败：${errorText(error)}` });
          setNotice('本阶段结果未保存到后端，请手动保存');
          setStageError({ index, message: `本阶段结果自动保存失败：${errorText(error)}` });
        }
      } catch (error) {
        pushMessage('assistant', `生成失败：${errorText(error)}`, 'error');
        pushLog({ level: 'error', stage, text: `${stageName}阶段生成失败：${errorText(error)}` });
        setNotice(errorText(error));
        setStageError({ index, message: errorText(error) });
      } finally {
        setPhase('idle');
        setProgress(null);
      }
    },
    [applyModel, pushLog, pushMessage, saveRevision]
  );

  const planBatches = React.useCallback(async (): Promise<OntologyModelingBatch[] | null> => {
    const currentContext = contextRef.current;
    if (!currentContext) {
      pushMessage('assistant', '当前会话缺少表上下文（可能已过期），请新建会话后重试。', 'error');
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
      pushMessage(
        'assistant',
        `已规划 ${planned.batches.length} 个建模阶段（${planned.batches.map(batch => batch.domainName).join(' → ')}；每个阶段只加载必需的表/字段上下文）。`
      );
      pushLog({
        level: 'success',
        text: `阶段规划完成：${planned.batches.map(batch => batch.domainName).join(' → ')}`,
        detail: `共 ${currentContext.tables.length} 张表`
      });
      return planned.batches;
    } catch (error) {
      pushMessage('assistant', `阶段规划失败：${errorText(error)}`, 'error');
      pushLog({ level: 'error', text: `阶段规划失败：${errorText(error)}` });
      setNotice(errorText(error));
      setStageError({ index: 1, message: `阶段规划失败：${errorText(error)}` });
      return null;
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [pushLog, pushMessage]);

  const startGeneration = React.useCallback(
    async (instruction?: string): Promise<void> => {
      if (!sessionRef.current) {
        setLauncherOpen(true);
        return;
      }
      if (busy) {
        return;
      }
      const currentContext = contextRef.current;
      if (!currentContext) {
        await loadContext(sessionRef.current.ddlDigest);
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
        pushMessage('assistant', '全部阶段已生成。可在右侧继续编辑；如需按阶段重跑，请使用阶段栏的「重新生成本阶段」。');
        return;
      }
      await runModelForBatch(index, plan, instruction);
    },
    [busy, loadContext, planBatches, pushMessage, runModelForBatch]
  );

  const handleSend = React.useCallback(
    (text: string): void => {
      pushMessage('user', text);
      if (!sessionRef.current) {
        pushMessage('assistant', '请先在左侧选择表并新建会话。', 'error');
        return;
      }
      if (phase !== 'idle') {
        pushMessage('assistant', '智能体正在处理上一批，请稍候。');
        return;
      }
      const plan = batchesRef.current;
      if (plan.length > 0 && (activeBatchRef.current || 1) > plan.length) {
        pushMessage('assistant', '全部阶段已生成。如需按新要求调整，请在阶段栏点「重新生成本阶段」，或在右侧直接编辑。');
        return;
      }
      void startGeneration(text);
    },
    [phase, pushMessage, startGeneration]
  );

  const confirmBatch = React.useCallback(async (): Promise<void> => {
    const plan = batchesRef.current;
    if (!sessionRef.current || plan.length === 0) {
      return;
    }
    const generated = activeBatchRef.current - 1;
    if (generated < 1) {
      pushMessage('assistant', '还没有可确认的阶段，请先生成。');
      return;
    }
    const ok = await ensureSaved('HUMAN');
    if (!ok) {
      return;
    }
    if (generated >= plan.length) {
      activeBatchRef.current = plan.length + 1;
      setActiveBatch(plan.length + 1);
      pushMessage('assistant', '全部阶段已确认并保存，可以校验并应用了。', 'ok');
      return;
    }
    activeBatchRef.current = generated + 1;
    setActiveBatch(generated + 1);
    pushMessage('assistant', `${plan[generated - 1]?.domainName ?? '当前'}阶段 ${generated}/${plan.length} 已确认并保存，继续生成第 ${generated + 1} 个阶段。`);
    await runModelForBatch(generated + 1, plan);
  }, [ensureSaved, pushMessage, runModelForBatch]);

  const regenerateBatch = React.useCallback(async (): Promise<void> => {
    const plan = batchesRef.current;
    if (!sessionRef.current || plan.length === 0) {
      return;
    }
    const index = activeBatchRef.current - 1 >= 1 ? activeBatchRef.current - 1 : 1;
    await runModelForBatch(index, plan);
  }, [runModelForBatch]);

  const validateModel = React.useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    if (!current) {
      return;
    }
    if (!(await ensureSaved('HUMAN'))) {
      return;
    }
    setPhase('validating');
    setProgress('正在校验模型…');
    try {
      const res = await ontologyModelingApi.validate(current.id);
      const nextIssues = res.data.issues ?? [];
      setIssues(nextIssues);
      const errors = nextIssues.filter(issue => issue.severity === 'error' || issue.severity === 'conflict').length;
      pushMessage(
        'assistant',
        res.data.ok
          ? '校验通过，没有阻断问题。'
          : `校验完成：${errors} 个阻断问题、${nextIssues.length - errors} 条建议。可在右侧「待处理」定位。`,
        res.data.ok ? 'ok' : undefined
      );
    } catch (error) {
      pushMessage('system', `校验失败：${errorText(error)}`, 'error');
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [ensureSaved, pushMessage]);

  const applyModelToOntology = React.useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    if (!current) {
      return;
    }
    if (!(await ensureSaved('HUMAN'))) {
      return;
    }
    setPhase('applying');
    setProgress('正在应用到本体…');
    try {
      const res = await ontologyModelingApi.apply(current.id, { autoApprove: false });
      const result = res.data;
      setSession(prev => (prev ? { ...prev, status: result.status } : prev));
      pushMessage(
        'assistant',
        `应用完成：新建 ${result.created}、更新 ${result.updated}、跳过 ${result.skipped}${
          result.conflicts.length > 0 ? `、冲突 ${result.conflicts.length}` : ''
        }。可在「审批」中逐项或全部审批。`,
        result.conflicts.length > 0 ? undefined : 'ok'
      );
      await refreshSessions();
    } catch (error) {
      pushMessage('system', `应用失败：${errorText(error)}`, 'error');
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [ensureSaved, pushMessage, refreshSessions]);

  const approveAssets = React.useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    if (!current) {
      return;
    }
    setPhase('approving');
    setProgress('正在审批…');
    try {
      const res = await ontologyModelingApi.approve(current.id);
      pushMessage('assistant', `已审批 ${res.data.length} 个资产，可以继续发布。`, 'ok');
    } catch (error) {
      pushMessage('system', `审批失败：${errorText(error)}`, 'error');
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [pushMessage]);

  const publishModel = React.useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    if (!current) {
      return;
    }
    if (!(await ensureSaved('HUMAN'))) {
      return;
    }
    setPhase('publishing');
    setProgress('正在发布业务 Schema…');
    try {
      const res = await ontologyModelingApi.publish(current.id);
      const result = res.data;
      setSession(prev => (prev ? { ...prev, status: 'PUBLISHED', publishVersion: result.publishVersion } : prev));
      pushMessage(
        'assistant',
        result.unchanged
          ? `发布完成：内容未变化，沿用发布版本 v${result.publishVersion}（Schema ${result.schemaVersion}）。`
          : `发布成功：发布版本 v${result.publishVersion}，Schema ${result.schemaVersion}。${
              result.warning ? `注意：${result.warning}` : ''
            }`,
        'ok'
      );
      await refreshSessions();
    } catch (error) {
      pushMessage('system', `发布失败：${errorText(error)}`, 'error');
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [ensureSaved, pushMessage, refreshSessions]);

  const saveCheckpoint = React.useCallback(async (): Promise<void> => {
    if (!sessionRef.current) {
      return;
    }
    if (await ensureSaved('HUMAN')) {
      pushMessage('system', `已生成人工修订检查点（${nowTime()}）。`);
    }
  }, [ensureSaved, pushMessage]);

  const draftFromTables = React.useCallback((): void => {
    const currentContext = contextRef.current;
    if (!currentContext) {
      pushMessage('assistant', '当前会话没有可用的表上下文，请新建会话。', 'error');
      return;
    }
    const next =
      modelRef.current.entities.length === 0
        ? addMissingEntitiesFromContext(emptyModelSpec(), currentContext)
        : addMissingEntitiesFromContext(modelRef.current, currentContext);
    applyModel(next);
    pushMessage('assistant', `已按承载表补齐实体初稿，共 ${next.entities.length} 个实体。可继续让智能体建模，或直接在右侧修改。`);
  }, [applyModel, pushMessage]);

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
      pushMessage('system', `已删除实体「${entity.name || entityCode}」及 ${relations.length} 条关系，可按 Cmd/Ctrl+Z 撤销。`);
    },
    [applyModel, pushMessage]
  );

  const deleteRelation = React.useCallback(
    (relationCode: string): void => {
      applyModel({
        ...modelRef.current,
        relations: modelRef.current.relations.filter(relation => relation.relationCode !== relationCode)
      });
      setSelection(null);
      pushMessage('system', `已删除关系「${relationCode}」，可撤销。`);
    },
    [applyModel, pushMessage]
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
      pushMessage('system', `已新建关系「${code}」，请在右侧设置基数或补充外键证据。`);
    },
    [applyModel, pushMessage]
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
        pushMessage('system', `已更新节点「${next.name}」。`);
      } else {
        applyModel({ ...current, entities: [...current.entities, next] });
        pushMessage('system', `已新增节点「${next.name}」，可在右侧检查器补充属性与承载表。`);
      }
      setSelection({ kind: 'entity', code: next.entityCode });
      setEntityEditor(null);
    },
    [applyModel, entityEditor, pushMessage]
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
        pushMessage('system', `已更新关系「${next.name}」。`);
      } else {
        applyModel({ ...current, relations: [...current.relations, next] });
        pushMessage('system', `已新增关系「${next.name}」。`);
      }
      setSelection({ kind: 'relation', code: next.relationCode });
      setRelationEditor(null);
    },
    [applyModel, pushMessage, relationEditor]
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

  // 启动：恢复上次会话，并加载会话列表
  React.useEffect(() => {
    let alive = true;
    void (async () => {
      await refreshSessions();
      let lastId: number | null = null;
      try {
        const raw = window.localStorage.getItem(LAST_SESSION_KEY);
        lastId = raw ? Number(raw) : null;
      } catch {
        lastId = null;
      }
      if (alive && lastId && Number.isFinite(lastId)) {
        await openSession(lastId);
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
    (session ? `已选 ${selectionLabel} · ${dirty ? '未保存 · 已本地备份' : '已保存'}${savedAt ? ` · ${savedAt}` : ''}` : '尚未创建会话');

  return (
    <div className="om-workbench" ref={rootRef}>
      <header className="om-topbar">
        <div className="om-topbar__identity">
          <span className="om-topbar__logo">本体建模</span>
          {session ? (
            <span className="om-topbar__title" title={session.title}>
              {session.title}
            </span>
          ) : (
            <span className="om-topbar__title om-topbar__title--muted">未选择会话</span>
          )}
          {session && <span className={`om-status om-status--${session.status.toLowerCase()}`}>{statusLabel(session.status)}</span>}
          {session && (
            <span className="om-topbar__save">
              {dirty ? '未保存 · 已本地备份' : `已保存${savedAt ? ` ${savedAt}` : ''}`}
              {revisionNo > 0 ? ` · R${revisionNo}` : ''}
            </span>
          )}
        </div>

        <div className="om-topbar__actions">
          <div className="om-session-select">
            <select
              className="om-select"
              value={session ? String(session.id) : ''}
              onChange={event => {
                const value = event.target.value;
                if (value === '__new__') {
                  setLauncherOpen(true);
                  return;
                }
                if (value) {
                  void openSession(Number(value));
                }
              }}
              disabled={busy}
            >
              <option value="" disabled>
                选择建模会话…
              </option>
              <option value="__new__">＋ 新建会话…</option>
              {sessions.map(item => (
                <option key={item.id} value={item.id}>
                  {item.title} · {statusLabel(item.status)}
                </option>
              ))}
            </select>
            <ChevronDown size={12} className="om-session-select__icon" />
          </div>

          <span className={`om-pending ${issues.length > 0 ? 'om-pending--warn' : 'om-pending--ok'}`}>
            {errorCount > 0 ? `阻断 ${errorCount}` : issues.length > 0 ? `待处理 ${issues.length}` : '无待处理'}
          </span>

          <button
            type="button"
            className="om-btn om-btn--primary"
            onClick={() => void startGeneration()}
            disabled={!session || busy || allDone}
            title={allDone ? '全部阶段已生成，可在阶段栏重新生成本阶段' : '按实体类 → 属性 → 关系三阶段生成模型'}
          >
            {phase === 'generating' || phase === 'planning' ? <Loader2 size={13} className="om-spin" /> : <Sparkles size={13} />}
            {allDone ? '已生成全部' : 'Agent 生成'}
          </button>
          <button
            type="button"
            className="om-btn"
            onClick={relayout}
            disabled={!session}
            title="清除手动拖拽位置，按自动布局重新排布"
          >
            <LayoutGrid size={13} /> 重排
          </button>
          <button
            type="button"
            className={`om-btn ${viewMode === 'report' ? 'om-btn--active' : ''}`}
            onClick={() => setViewMode(current => (current === 'canvas' ? 'report' : 'canvas'))}
            disabled={!session}
            title={viewMode === 'report' ? '返回可编辑画布' : '按参考页样式查看完整业务本体报告'}
          >
            {viewMode === 'report' ? <PenLine size={13} /> : <BookOpen size={13} />}
            {viewMode === 'report' ? '返回编辑' : '报告视图'}
          </button>
          <button type="button" className="om-btn" onClick={() => void validateModel()} disabled={!session || busy}>
            <ShieldCheck size={13} /> 校验
          </button>
          <button type="button" className="om-btn" onClick={() => void applyModelToOntology()} disabled={!session || busy}>
            <Play size={13} /> 应用
          </button>
          <button type="button" className="om-btn" onClick={() => void approveAssets()} disabled={!session || busy}>
            <CheckCircle2 size={13} /> 审批
          </button>
          <button type="button" className="om-btn" onClick={() => void publishModel()} disabled={!session || busy}>
            <Rocket size={13} /> 发布
          </button>
          <button
            type="button"
            className="om-icon-btn"
            title="保存检查点 (Cmd/Ctrl+S)"
            onClick={() => void saveCheckpoint()}
            disabled={!session || busy}
          >
            <Save size={14} />
          </button>
        </div>
      </header>

      <div className="om-main">
        {viewMode === 'report' ? (
          <ModelingReportView model={model} title={session?.title} layout={layout} centerCode={autoResult.centerCode} />
        ) : (
        <>
        <ModelingChatPanel
          session={session}
          messages={messages}
          busy={busy}
          progress={progress}
          ready={Boolean(context)}
          onCreateSession={() => setLauncherOpen(true)}
          onSend={handleSend}
        />

        <section className="om-result">
          <div className="om-result__toolbar">
            <span className="om-result__title">业务建模结果</span>
            <div className="om-result__tools">
              <button
                type="button"
                className="om-icon-btn"
                title="重排：清除手动位置并恢复自动布局"
                onClick={relayout}
              >
                <LayoutGrid size={14} />
              </button>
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
                disabled={!session || busy}
              >
                <Plus size={12} /> 添加节点
              </button>
              <button
                type="button"
                className="om-btn om-btn--small"
                title={model.entities.length < 2 ? '至少需要两个节点才能添加关系' : '手动添加关系'}
                onClick={() => openRelationEditor()}
                disabled={!session || busy || model.entities.length < 2}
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

          {session && model.entities.length === 0 && !busy && (
            <div className="om-result__hint">
              <span>还没有模型结果。可以让左侧智能体按阶段生成，也可以先按承载表生成结构初稿。</span>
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
            <SessionLauncher busy={phase === 'creating'} onCreate={createSession} onClose={() => setLauncherOpen(false)} />
          </div>
        </div>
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
