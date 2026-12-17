/**
 * 本体建模工作台 v2：BusinessModel v2 的生成、蓝图确认、展示、校验与保存。
 *
 * 数据流：
 * - 建模记录 ontologyJson 存储 BusinessModel v2（后端 v2 校验/归档）；
 * - Agent 生成由 services/ontologyModelingAgent 驱动（事实抽取 → 蓝图 → 人工确认 → 单元细化 → 校对 → 编译）；
 * - 本组件负责蓝图确认编辑、运行日志、模型结构可视化、手动 JSON 编辑、保存/校验/上线。
 */

import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Play,
  Save,
  ScrollText,
  ShieldCheck,
  Sparkles,
  UploadCloud
} from 'lucide-react';
import { ontologyModelingApi } from '../../api/ontologyModeling';
import type {
  Blueprint,
  BusinessModel,
  BusinessOntologyRecord,
  DdlContext,
  ModelOverlap,
  ValidationIssue
} from '../../api/ontologyModeling';
import { runOntologyModelingV2 } from '../../services/ontologyModelingAgent';
import type { ModelingRunLog } from '../../services/ontologyModelingAgent';
import { useAuth } from '../../contexts/AuthContext';
import {
  cardinalityLabel,
  emptyModelSpec,
  entityDomainName,
  entityKindLabel,
  formatAttributeMeta,
  isBusinessModelV2,
  normalizeModelSpec,
  roleLabel,
  semanticTypeLabel,
  tableRoleLabel
} from './ontologyModelSpec';
import ModelingRunLogPanel from './ModelingRunLogPanel';
import ModelingCanvas from './ModelingCanvas';
import {
  CANVAS_RADIAL_OPTIONS,
  domainColor,
  entityKindLabel as canvasEntityKindLabel,
  primaryDomainOf,
  radialLayout,
  toCanvasModel
} from './modelingGraphAdapter';
import type { ModelingLogEntry } from './ModelingRunLogPanel';
import SessionLauncher from './SessionLauncher';
import type { SessionCreatePayload } from './SessionLauncher';
import { extractFactBase, validateBlueprint } from '@dataforge/contracts/ontology';
import './OntologyModelingPanel.css';

const LAST_RECORD_KEY = 'ontology-modeling:last-record';
const DRAFT_PREFIX = 'ontology-modeling:v2:draft:';

type Phase = 'idle' | 'creating' | 'generating' | 'saving' | 'validating' | 'publishing';

const nowTime = (): string => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const statusLabel = (record: BusinessOntologyRecord): string => {
  const status = record.modelStatus ?? (record.bmStatus === 2 ? 'archived' : record.bmStatus === 1 ? 'online' : 'draft');
  return status === 'online' ? '已上线' : status === 'archived' ? '已归档' : '草稿';
};

interface StoredDraft {
  model: BusinessModel;
  savedAt: string;
}

const readDraft = (modelKey: string): StoredDraft | null => {
  try {
    const raw = window.localStorage.getItem(`${DRAFT_PREFIX}${modelKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredDraft;
    if (!parsed?.model) return null;
    return { model: normalizeModelSpec(parsed.model), savedAt: parsed.savedAt || nowTime() };
  } catch {
    return null;
  }
};

const writeDraft = (modelKey: string, model: BusinessModel): void => {
  try {
    window.localStorage.setItem(`${DRAFT_PREFIX}${modelKey}`, JSON.stringify({ model, savedAt: nowTime() }));
  } catch {
    // 本地存储不可用只影响刷新恢复
  }
};

const clearDraft = (modelKey: string): void => {
  try {
    window.localStorage.removeItem(`${DRAFT_PREFIX}${modelKey}`);
  } catch {
    // ignore
  }
};

const tableCellStyle: React.CSSProperties = { padding: '6px 8px', borderBottom: '1px solid rgba(128,128,128,0.25)', verticalAlign: 'top', textAlign: 'left' };
const tableStyle: React.CSSProperties = { width: '100%', borderCollapse: 'collapse', fontSize: 12 };
const cardStyle: React.CSSProperties = { border: '1px solid rgba(128,128,128,0.28)', borderRadius: 6, padding: '10px 12px', marginBottom: 10 };
const badgeStyle: React.CSSProperties = { display: 'inline-block', padding: '1px 6px', borderRadius: 10, background: 'rgba(77,156,247,0.15)', color: '#7cb5ff', fontSize: 11, marginRight: 4 };

const ModelingWorkspace: React.FC = () => {
  const { user } = useAuth();
  const userName = user?.username || 'anonymous';
  const [record, setRecord] = React.useState<BusinessOntologyRecord | null>(null);
  const [records, setRecords] = React.useState<BusinessOntologyRecord[]>([]);
  const [context, setContext] = React.useState<DdlContext | null>(null);
  const [model, setModel] = React.useState<BusinessModel>(emptyModelSpec);
  const [baseline, setBaseline] = React.useState<BusinessModel>(emptyModelSpec);
  const [modelName, setModelName] = React.useState('');
  const [layout, setLayout] = React.useState<Record<string, { x: number; y: number }>>({});
  const [phase, setPhase] = React.useState<Phase>('idle');
  const [progress, setProgress] = React.useState<string | null>(null);
  const [logs, setLogs] = React.useState<ModelingLogEntry[]>([]);
  const [showLogs, setShowLogs] = React.useState(false);
  const [launcherOpen, setLauncherOpen] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [savedAt, setSavedAt] = React.useState<string | null>(null);
  const [issues, setIssues] = React.useState<ValidationIssue[]>([]);
  const [instruction, setInstruction] = React.useState('');
  const [blueprintModal, setBlueprintModal] = React.useState(false);
  const [blueprintText, setBlueprintText] = React.useState('');
  const [blueprintIssues, setBlueprintIssues] = React.useState<ValidationIssue[]>([]);
  const [showModelEditor, setShowModelEditor] = React.useState(false);
  const [modelEditorText, setModelEditorText] = React.useState('');
  const [legacyRecord, setLegacyRecord] = React.useState(false);
  const [viewMode, setViewMode] = React.useState<'graph' | 'detail'>('graph');
  const [selection, setSelection] = React.useState<{ kind: 'entity' | 'relation'; code: string } | null>(null);

  const recordRef = React.useRef<BusinessOntologyRecord | null>(null);
  const contextRef = React.useRef<DdlContext | null>(null);
  const modelRef = React.useRef<BusinessModel>(model);
  const modelNameRef = React.useRef(modelName);
  const layoutRef = React.useRef(layout);
  const logSeq = React.useRef(0);
  const blueprintResolverRef = React.useRef<((blueprint: Blueprint | null) => void) | null>(null);

  modelRef.current = model;
  modelNameRef.current = modelName;
  layoutRef.current = layout;
  recordRef.current = record;
  contextRef.current = context;

  const busy = phase !== 'idle';
  const dirty = React.useMemo(() => JSON.stringify(model) !== JSON.stringify(baseline), [model, baseline]);

  const pushLog = React.useCallback((log: ModelingRunLog): void => {
    logSeq.current += 1;
    setLogs(prev => [...prev.slice(-499), { ...log, id: `log${logSeq.current}`, time: nowTime() }]);
  }, []);

  const refreshRecords = React.useCallback(async () => {
    try {
      const res = await ontologyModelingApi.listRecords({ limit: 50 });
      setRecords(res.data.records || []);
    } catch {
      // list 失败不影响当前模型
    }
  }, []);

  const openRecord = React.useCallback(async (modelKey: string): Promise<void> => {
    try {
      setPhase('creating');
      setProgress('正在打开建模记录…');
      const res = await ontologyModelingApi.getRecord(modelKey);
      const next = res.data;
      const rawModel = next.ontologyJson ?? emptyModelSpec();
      const legacy = Boolean(
        (next.schemaVersion && next.schemaVersion !== 'business-model/v2') ||
        (rawModel && typeof rawModel === 'object' && (rawModel as { schemaVersion?: string }).schemaVersion &&
          (rawModel as { schemaVersion?: string }).schemaVersion !== 'business-model/v2')
      );
      setLegacyRecord(legacy);
      const savedModel = legacy ? emptyModelSpec() : normalizeModelSpec(rawModel);
      const positions = (next.layoutJson && typeof next.layoutJson === 'object' && 'positions' in (next.layoutJson as object))
        ? ((next.layoutJson as { positions?: Record<string, { x: number; y: number }> }).positions ?? {})
        : {};
      setRecord(next);
      setContext(next.tableJson);
      setModelName(next.modelName ?? next.title ?? '');
      setLayout(positions);
      setIssues([]);
      setNotice(legacy ? '该记录为旧版 model-spec/v1 模型，已停用编辑/校验/上线，请新建 v2 模型重新建模' : null);
      const draft = legacy ? null : readDraft(modelKey);
      const editable = draft ? draft.model : savedModel;
      setModel(editable);
      setBaseline(savedModel);
      setSavedAt(next.updatedAt ? new Date(next.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : null);
      try { window.localStorage.setItem(LAST_RECORD_KEY, modelKey); } catch { /* ignore */ }
      pushLog({ level: legacy ? 'warn' : 'success', text: legacy ? `旧版模型 ${modelKey} 只读` : `已打开「${next.title}」V${next.bmVersion} ${statusLabel(next)}` });
    } catch (error) {
      setNotice(`打开建模记录失败：${errorText(error)}`);
      pushLog({ level: 'error', text: `打开建模记录失败：${errorText(error)}` });
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [pushLog]);

  const createRecord = React.useCallback(async (payload: SessionCreatePayload): Promise<void> => {
    try {
      setPhase('creating');
      setProgress('正在构建设模上下文…');
      pushLog({ level: 'info', text: `构建设模上下文：${payload.databaseName}／${payload.tables.length} 张表` });
      const contextRes = await ontologyModelingApi.buildDdlContext({
        datasourceId: payload.datasourceId,
        databaseName: payload.databaseName,
        tables: payload.tables
      });
      const nextContext = contextRes.data;
      const result = await ontologyModelingApi.openRecord({
        modelName: payload.modelName,
        tableJson: nextContext,
        ontologyJson: emptyModelSpec(),
        layoutJson: { positions: {} },
        createV2: true
      });
      const created = result.data.record;
      const raw = created.ontologyJson ?? emptyModelSpec();
      const legacy = Boolean((raw as { schemaVersion?: string }).schemaVersion && (raw as { schemaVersion?: string }).schemaVersion !== 'business-model/v2');
      const nextModel = legacy ? emptyModelSpec() : normalizeModelSpec(raw);
      setRecord(created);
      setContext(nextContext);
      setModelName(created.modelName ?? created.title ?? payload.modelName);
      setLayout({});
      setModel(nextModel);
      setBaseline(nextModel);
      setLegacyRecord(legacy);
      setIssues([]);
      setNotice(legacy ? '该表集合存在旧版 v1 模型，请后端启用 v2 新建路径或更换表集合' : null);
      setLauncherOpen(false);
      setSavedAt(null);
      try { window.localStorage.setItem(LAST_RECORD_KEY, created.modelKey); } catch { /* ignore */ }
      await refreshRecords();
      pushLog({ level: legacy ? 'warn' : 'success', text: legacy ? '打开到旧版模型，只读' : `已创建建模记录 ${created.modelKey}` });
    } catch (error) {
      setNotice(`创建建模记录失败：${errorText(error)}`);
      pushLog({ level: 'error', text: `创建建模记录失败：${errorText(error)}` });
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [pushLog, refreshRecords]);

  React.useEffect(() => {
    void refreshRecords();
    const last = window.localStorage.getItem(LAST_RECORD_KEY);
    if (last) void openRecord(last);
  }, [openRecord, refreshRecords]);

  React.useEffect(() => {
    if (!record || legacyRecord) return;
    const timer = window.setTimeout(() => {
      if (dirty) writeDraft(record.modelKey, model);
      else clearDraft(record.modelKey);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [dirty, legacyRecord, model, record]);

  const saveModel = React.useCallback(async (silent = false): Promise<boolean> => {
    const current = recordRef.current;
    const currentContext = contextRef.current;
    if (!current || !currentContext) return false;
    if (legacyRecord) {
      setNotice('旧版 v1 模型只读，不能保存');
      return false;
    }
    setPhase('saving');
    setProgress('正在保存…');
    try {
      const res = await ontologyModelingApi.saveDraft({
        modelKey: current.modelKey,
        modelName: modelNameRef.current.trim() || current.title,
        tableJson: currentContext,
        ontologyJson: modelRef.current,
        layoutJson: { positions: layoutRef.current },
        expectedVersion: current.bmVersion
      });
      const next = res.data.record;
      setRecord(next);
      setBaseline(modelRef.current);
      setSavedAt(nowTime());
      clearDraft(next.modelKey);
      if (!silent) pushLog({ level: 'success', text: `已保存 V${next.bmVersion}（${res.data.changed ? '已更新' : '无变更'}）` });
      await refreshRecords();
      return true;
    } catch (error) {
      setNotice(`保存失败：${errorText(error)}`);
      pushLog({ level: 'error', text: `保存失败：${errorText(error)}` });
      return false;
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [legacyRecord, pushLog, refreshRecords]);

  const startGeneration = React.useCallback(async (): Promise<void> => {
    const current = recordRef.current;
    const currentContext = contextRef.current;
    if (!current || !currentContext) return;
    if (legacyRecord) {
      setNotice('旧版 v1 模型只读，请新建 v2 模型');
      return;
    }
    if (dirty) {
      const saved = await saveModel(true);
      if (!saved) return;
    }
    setPhase('generating');
    setProgress('正在执行建模流水线…');
    setShowLogs(true);
    setNotice(null);
    setIssues([]);
    pushLog({ level: 'info', stage: 'pipeline', text: '开始业务本体建模 v2：事实抽取 → 全局蓝图 → 单元细化 → 校对编译' });
    try {
      const result = await runOntologyModelingV2({
        modelKey: current.modelKey,
        userName,
        context: currentContext,
        ddlDigest: currentContext.digest,
        databaseName: currentContext.databaseName,
        instruction: instruction.trim() || undefined,
        onLog: log => {
          pushLog(log);
          if (log.text) setProgress(log.text);
        },
        confirmBlueprint: (blueprint) => new Promise<Blueprint | null>(resolve => {
          blueprintResolverRef.current = resolve;
          setBlueprintText(JSON.stringify(blueprint, null, 2));
          const check = validateBlueprint(blueprint, currentContext, { facts: extractFactBase(currentContext) });
          setBlueprintIssues(check.issues as unknown as ValidationIssue[]);
          setBlueprintModal(true);
          setProgress('等待确认全局蓝图…');
          setPhase('idle');
        }),
        options: {
          enableReconciliation: 'auto',
          maxUnitConcurrency: 4,
          blueprintTimeoutMs: 150_000,
          unitTimeoutMs: 150_000,
          reconcileTimeoutMs: 90_000
        }
      });
      setModel(result.model);
      setBaseline(result.model);
      setViewMode('graph');
      modelRef.current = result.model;
      // 自动保存 v2 草稿
      const saveRes = await ontologyModelingApi.saveDraft({
        modelKey: current.modelKey,
        modelName: modelNameRef.current.trim() || current.title,
        tableJson: currentContext,
        ontologyJson: result.model,
        layoutJson: { positions: layoutRef.current },
        expectedVersion: recordRef.current?.bmVersion ?? current.bmVersion
      }).catch(() => null);
      if (saveRes?.data?.record) {
        setRecord(saveRes.data.record);
        setSavedAt(nowTime());
        await refreshRecords();
      }
      pushLog({ level: 'success', stage: 'pipeline', text: `生成完成并已保存草稿：实体 ${result.model.entities.length} 个、关系 ${result.model.relations.length} 条` });
    } catch (error) {
      const message = errorText(error);
      if (/取消/.test(message)) {
        pushLog({ level: 'warn', text: '已取消建模' });
      } else {
        setNotice(`建模失败：${message}`);
        pushLog({ level: 'error', text: `建模失败：${message}` });
      }
    } finally {
      blueprintResolverRef.current = null;
      setPhase('idle');
      setProgress(null);
    }
  }, [instruction, legacyRecord, pushLog, refreshRecords, saveModel, userName]);

  const confirmBlueprint = (): void => {
    const currentContext = contextRef.current;
    if (!currentContext) return;
    let parsed: Blueprint;
    try {
      parsed = JSON.parse(blueprintText) as Blueprint;
    } catch (error) {
      setBlueprintIssues([{ code: 'E_BLUEPRINT_JSON', severity: 'error', path: '/', message: `蓝图 JSON 解析失败：${errorText(error)}` }]);
      return;
    }
    const checked = validateBlueprint(parsed, currentContext, { facts: extractFactBase(currentContext) });
    setBlueprintIssues(checked.issues as unknown as ValidationIssue[]);
    if (!checked.ok) return;
    setBlueprintModal(false);
    setPhase('generating');
    const resolve = blueprintResolverRef.current;
    blueprintResolverRef.current = null;
    resolve?.({ ...parsed, status: 'confirmed' });
  };

  const cancelBlueprint = (): void => {
    setBlueprintModal(false);
    const resolve = blueprintResolverRef.current;
    blueprintResolverRef.current = null;
    resolve?.(null);
  };

  const validateCurrent = React.useCallback(async (): Promise<void> => {
    if (!recordRef.current || !contextRef.current) return;
    if (dirty) {
      const saved = await saveModel(true);
      if (!saved) return;
    }
    setPhase('validating');
    setProgress('正在校验模型…');
    try {
      const res = await ontologyModelingApi.validateRecord(recordRef.current.modelKey);
      setIssues((res.data.issues ?? []) as ValidationIssue[]);
      const errors = (res.data.issues ?? []).filter(issue => issue.severity === 'error' || issue.severity === 'conflict').length;
      pushLog({ level: res.data.ok ? 'success' : 'warn', text: res.data.ok ? '模型校验通过' : `模型校验发现 ${errors} 个阻断问题` });
    } catch (error) {
      setNotice(`校验失败：${errorText(error)}`);
      pushLog({ level: 'error', text: `校验失败：${errorText(error)}` });
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [pushLog, saveModel]);

  const publishCurrent = React.useCallback(async (): Promise<void> => {
    if (!recordRef.current) return;
    if (legacyRecord) {
      setNotice('旧版 v1 模型不可上线');
      return;
    }
    if (dirty) {
      const saved = await saveModel(true);
      if (!saved) return;
    }
    setPhase('publishing');
    setProgress('正在上线模型…');
    try {
      const res = await ontologyModelingApi.publishRecord(recordRef.current.modelKey, recordRef.current.bmVersion);
      setRecord(res.data);
      await refreshRecords();
      pushLog({ level: 'success', text: `模型已上线 V${res.data.bmVersion}` });
      setNotice(null);
    } catch (error) {
      setNotice(`上线失败：${errorText(error)}`);
      pushLog({ level: 'error', text: `上线失败：${errorText(error)}` });
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [legacyRecord, pushLog, refreshRecords, saveModel]);

  const applyModelEditor = (): void => {
    try {
      const parsed = JSON.parse(modelEditorText);
      const next = normalizeModelSpec(parsed);
      setModel(next);
      setShowModelEditor(false);
      setNotice(null);
    } catch (error) {
      setNotice(`模型 JSON 解析失败：${errorText(error)}`);
    }
  };

  const handleSelectRecord = (value: string): void => {
    if (value === '__new__') {
      setLauncherOpen(true);
      return;
    }
    if (value) void openRecord(value);
  };

  const stats = model.meta?.stats;
  const openQuestions = model.openQuestions ?? [];
  const tableMappings = model.tableMappings ?? [];
  const canvasModel = React.useMemo(() => toCanvasModel(model), [model]);
  const autoLayout = React.useMemo(() => radialLayout(canvasModel, CANVAS_RADIAL_OPTIONS), [canvasModel]);
  const mergedLayout = React.useMemo(() => ({ ...autoLayout.positions, ...layout }), [autoLayout.positions, layout]);

  return (
    <div className="om-workbench">
      <div className="om-topbar">
        <div className="om-topbar__title">
          <span className="om-topbar__logo">本体</span>
          <select
            className="om-select om-session-select"
            value={record?.modelKey ?? ''}
            onChange={event => handleSelectRecord(event.target.value)}
            disabled={busy}
          >
            <option value="">选择建模记录…</option>
            {records.map(item => (
              <option key={item.modelKey} value={item.modelKey}>
                {item.modelName || item.title} · V{item.bmVersion} · {statusLabel(item)}{item.schemaVersion && item.schemaVersion !== 'business-model/v2' ? ' · 旧版' : ''}
              </option>
            ))}
            <option value="__new__">＋ 选择表并新建会话</option>
          </select>
          <input
            className="om-topbar__name-input"
            value={modelName}
            placeholder="模型名称"
            onChange={event => setModelName(event.target.value)}
            disabled={busy || !record}
          />
        </div>
        <div className="om-topbar__actions">
          <button type="button" className="om-btn om-btn--primary" onClick={() => { setLauncherOpen(true); }} disabled={busy}>
            新建模型
          </button>
          <button type="button" className="om-btn om-btn--primary" onClick={() => void startGeneration()} disabled={busy || !record || legacyRecord}>
            {phase === 'generating' ? <Loader2 size={13} className="om-spin" /> : <Sparkles size={13} />} Agent 生成
          </button>
          <button type="button" className="om-btn" onClick={() => void saveModel()} disabled={busy || !record || legacyRecord}>
            <Save size={13} /> 保存
          </button>
          <button type="button" className="om-btn" onClick={() => void validateCurrent()} disabled={busy || !record || legacyRecord}>
            <ShieldCheck size={13} /> 校验
          </button>
          <button type="button" className="om-btn" onClick={() => void publishCurrent()} disabled={busy || !record || legacyRecord}>
            <UploadCloud size={13} /> 上线
          </button>
          <button type="button" className="om-icon-btn" title="运行日志" onClick={() => setShowLogs(prev => !prev)}>
            <ScrollText size={14} />
          </button>
        </div>
      </div>

      {record && (
        <div className="om-result__toolbar" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '6px 12px' }}>
          <span className="om-statusbar">记录 {record.modelKey} · V{record.bmVersion} · {statusLabel(record)}</span>
          {context && <span>{context.tables.length} 张表</span>}
          {dirty && <span style={{ color: '#f0b429' }}>未保存</span>}
          {savedAt && !dirty && <span>已保存 {savedAt}</span>}
          {legacyRecord && <span style={{ color: '#f0659b' }}>旧版 v1 模型只读</span>}
          <button type="button" className={`om-btn om-btn--small${viewMode === 'graph' ? ' om-btn--primary' : ''}`} onClick={() => setViewMode('graph')}>图视图</button>
          <button type="button" className={`om-btn om-btn--small${viewMode === 'detail' ? ' om-btn--primary' : ''}`} onClick={() => setViewMode('detail')}>明细视图</button>
          <button type="button" className="om-btn om-btn--small" onClick={() => { setModelEditorText(JSON.stringify(model, null, 2)); setShowModelEditor(prev => !prev); }} disabled={busy || legacyRecord}>
            {showModelEditor ? '收起模型 JSON' : '查看/编辑模型 JSON'}
          </button>
          <button type="button" className="om-btn om-btn--small" onClick={() => void refreshRecords()} disabled={busy}>刷新记录</button>
        </div>
      )}

      <div className="om-main" style={{ display: 'flex', gap: 12, padding: 12, overflow: 'auto' }}>
        <div className="om-result" style={{ flex: 1, minWidth: 0 }}>
          {!record && (
            <div className="om-pending" style={{ padding: 24 }}>
              <Sparkles size={16} /> 尚未打开建模记录：请选择已有记录，或点击「新建模型」选择表创建。
            </div>
          )}
          {record && legacyRecord && (
            <div className="om-stage-error" role="alert" style={{ marginBottom: 10 }}>
              <AlertTriangle size={14} /> 该记录为旧版 model-spec/v1，已停用校验/上线与 Agent 生成。请点击「新建模型」选择相同表集合重建 v2 模型。
            </div>
          )}
          {record && !legacyRecord && (
            <>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
                {[
                  ['实体', stats?.entities ?? model.entities.length],
                  ['属性', stats?.attributes ?? 0],
                  ['关系', stats?.relations ?? model.relations.length],
                  ['表', stats?.tables ?? context?.tables.length ?? 0],
                  ['忽略表', stats?.ignoredTables ?? 0],
                  ['忽略列', stats?.ignoredColumns ?? 0],
                  ['开放问题', openQuestions.length]
                ].map(([label, value]) => (
                  <div key={String(label)} style={{ ...cardStyle, marginBottom: 0, minWidth: 92, textAlign: 'center' }}>
                    <div style={{ fontSize: 20, fontWeight: 600 }}>{value}</div>
                    <div style={{ fontSize: 11, opacity: 0.7 }}>{label}</div>
                  </div>
                ))}
              </div>
              <div style={{ marginBottom: 10 }}>
                <textarea
                  value={instruction}
                  onChange={event => setInstruction(event.target.value)}
                  placeholder="可选：补充建模目标/约束（例如重点业务域、别名约定、需要忽略的临时表）"
                  style={{ width: '100%', minHeight: 52, padding: 8, borderRadius: 6, background: 'transparent', color: 'inherit', border: '1px solid rgba(128,128,128,0.3)' }}
                  disabled={busy || legacyRecord}
                />
              </div>
              {notice && <div className="om-stage-error" role="alert" style={{ marginBottom: 10 }}>{notice}</div>}
              {progress && phase !== 'idle' && (
                <div className="om-batch__progress" style={{ marginBottom: 8 }}>
                  {phase === 'generating' ? <Loader2 size={12} className="om-spin" /> : null} {progress}
                </div>
              )}

              {showModelEditor && (
                <div style={cardStyle}>
                  <div style={{ marginBottom: 6, fontWeight: 600 }}>模型 JSON（BusinessModel v2）</div>
                  <textarea
                    value={modelEditorText}
                    onChange={event => setModelEditorText(event.target.value)}
                    style={{ width: '100%', minHeight: 260, fontFamily: 'monospace', fontSize: 12, padding: 8, background: 'transparent', color: 'inherit' }}
                    disabled={busy || legacyRecord}
                  />
                  <div style={{ marginTop: 6, display: 'flex', gap: 8 }}>
                    <button type="button" className="om-btn om-btn--primary" onClick={applyModelEditor}>应用到画布</button>
                    <button type="button" className="om-btn" onClick={() => setShowModelEditor(false)}>取消</button>
                  </div>
                </div>
              )}

              {viewMode === 'graph' && (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ height: 'min(62vh, 640px)', minHeight: 460, border: '1px solid rgba(128,128,128,0.28)', borderRadius: 8, overflow: 'hidden' }}>
                    <ModelingCanvas
                      model={canvasModel}
                      layout={mergedLayout}
                      selection={selection}
                      issues={issues}
                      onSelect={setSelection}
                      onMoveEntity={(entityCode, position) => setLayout(prev => ({ ...prev, [entityCode]: position }))}
                      onCreateRelation={() => undefined}
                      onEditEntity={() => {
                        setModelEditorText(JSON.stringify(modelRef.current, null, 2));
                        setShowModelEditor(true);
                      }}
                      onEditRelation={() => {
                        setModelEditorText(JSON.stringify(modelRef.current, null, 2));
                        setShowModelEditor(true);
                      }}
                      centerCode={autoLayout.centerCode}
                    />
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', marginTop: 8, fontSize: 12, opacity: 0.9 }}>
                    {canvasModel.domains.map((domain, index) => {
                      const count = canvasModel.entities.filter(entity => primaryDomainOf(entity) === domain.domainCode).length;
                      return (
                        <span key={domain.domainCode} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <i style={{ width: 10, height: 10, borderRadius: 2, background: domainColor(index), display: 'inline-block' }} />
                          {domain.name}（{count}）
                        </span>
                      );
                    })}
                    {selection && (
                      <span style={{ marginLeft: 'auto', color: '#7cb5ff' }}>
                        已选：{selection.kind === 'entity'
                          ? `${model.entities.find(entity => entity.code === selection.code)?.name ?? selection.code}（${canvasEntityKindLabel(canvasModel.entities.find(entity => entity.entityCode === selection.code)?.entityKind)}）`
                          : `${model.relations.find(relation => relation.code === selection.code)?.name ?? selection.code}`}
                        （双击节点/连线或点击铅笔可编辑 JSON；拖拽节点可调整位置）
                      </span>
                    )}
                  </div>
                </div>
              )}

              <div style={{ display: viewMode === 'detail' ? 'block' : 'none' }}>
              <section style={{ marginBottom: 16 }}>
                <h3 style={{ margin: '0 0 8px' }}>实体与属性</h3>
                {model.entities.length === 0 && <div style={{ opacity: 0.7 }}>尚未生成模型。点击右上角「Agent 生成」开始。</div>}
                {model.entities.map(entity => (
                  <div key={entity.code} style={cardStyle}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                      <strong>{entity.name}</strong>
                      <code>{entity.code}</code>
                      <span style={badgeStyle}>{entityKindLabel(entity.kind)}</span>
                      <span style={badgeStyle}>{entityDomainName(model, entity)}</span>
                      <span style={{ fontSize: 11, opacity: 0.75 }}>粒度：{entity.grain || '-'}</span>
                    </div>
                    {entity.definition && <div style={{ fontSize: 12, marginTop: 4 }}>{entity.definition}</div>}
                    {entity.identityAttributes?.length ? <div style={{ fontSize: 11, marginTop: 4 }}>业务标识：{entity.identityAttributes.join('、')}</div> : null}
                    {entity.caveats?.length ? <div style={{ fontSize: 11, marginTop: 4, color: '#f0b429' }}>注意：{entity.caveats.join('；')}</div> : null}
                    <div style={{ overflowX: 'auto', marginTop: 6 }}>
                      <table style={tableStyle}>
                        <thead>
                          <tr>
                            {['属性', '编码', '角色', '语义类型', '单位/聚合/可加性', '值域', '定义/注意事项'].map(head => (
                              <th key={head} style={{ ...tableCellStyle, opacity: 0.7, fontWeight: 600 }}>{head}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {entity.attributes.map(attribute => (
                            <tr key={attribute.code}>
                              <td style={tableCellStyle}>{attribute.name}{attribute.derived ? ' *' : ''}</td>
                              <td style={tableCellStyle}><code>{attribute.code}</code></td>
                              <td style={tableCellStyle}>{roleLabel(attribute.role)}</td>
                              <td style={tableCellStyle}>{semanticTypeLabel(attribute.semanticType)}</td>
                              <td style={tableCellStyle}>{formatAttributeMeta(attribute)}</td>
                              <td style={tableCellStyle}>
                                {attribute.valueDomain?.values?.length
                                  ? attribute.valueDomain.values.map(item => `${item.code}${item.label ? `(${item.label})` : ''}`).join('、')
                                  : attribute.valueDomain?.range
                                    ? `${attribute.valueDomain.range.min ?? ''}~${attribute.valueDomain.range.max ?? ''}`
                                    : '-'}
                              </td>
                              <td style={tableCellStyle}>
                                {[attribute.definition, ...(attribute.caveats ?? []).map(item => `注意：${item}`)].filter(Boolean).join('；') || '-'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {entity.evidence?.length ? (
                      <div style={{ fontSize: 11, opacity: 0.65, marginTop: 4 }}>
                        证据：{entity.evidence.map(item => item.quote || item.note || item.type).slice(0, 3).join(' | ')}
                      </div>
                    ) : null}
                  </div>
                ))}
              </section>

              <section style={{ marginBottom: 16 }}>
                <h3 style={{ margin: '0 0 8px' }}>关系</h3>
                {model.relations.length === 0 ? <div style={{ opacity: 0.7 }}>暂无关系</div> : (
                  <table style={tableStyle}>
                    <thead>
                      <tr>
                        {['关系', '起点 → 终点', '类型', '基数', '可选', '角色', '物理绑定'].map(head => (
                          <th key={head} style={{ ...tableCellStyle, opacity: 0.7 }}>{head}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {model.relations.map(relation => (
                        <tr key={relation.code}>
                          <td style={tableCellStyle}><strong>{relation.name}</strong><div><code>{relation.code}</code></div></td>
                          <td style={tableCellStyle}>{relation.fromEntity} → {relation.toEntity}</td>
                          <td style={tableCellStyle}>{relation.kind}</td>
                          <td style={tableCellStyle}>{cardinalityLabel(relation.cardinality)}</td>
                          <td style={tableCellStyle}>{relation.optional ? '可空' : '必填'}</td>
                          <td style={tableCellStyle}>{relation.fromRole || '-'} / {relation.toRole || '-'}</td>
                          <td style={tableCellStyle}>
                            {relation.bindings.length === 0 ? '-' : relation.bindings.map(binding =>
                              `${binding.fromTableAssetId.split('/').pop()}.${binding.fromColumns.join(',')} → ${binding.toTableAssetId.split('/').pop()}.${binding.toColumns.join(',')} [${binding.type}]`
                            ).join('；')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section style={{ marginBottom: 16 }}>
                <h3 style={{ margin: '0 0 8px' }}>表映射与台账</h3>
                {tableMappings.length === 0 ? <div style={{ opacity: 0.7 }}>暂无表映射</div> : (
                  <table style={tableStyle}>
                    <thead>
                      <tr>
                        {['表', '处置', '实体', '行粒度', '绑定列 / 忽略列', '忽略原因/证据'].map(head => (
                          <th key={head} style={{ ...tableCellStyle, opacity: 0.7 }}>{head}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {tableMappings.map(mapping => (
                        <tr key={mapping.tableAssetId}>
                          <td style={tableCellStyle}><code>{mapping.tableName}</code></td>
                          <td style={tableCellStyle}>{tableRoleLabel(mapping.role)}</td>
                          <td style={tableCellStyle}>{mapping.entityCodes.join('、') || '-'}</td>
                          <td style={tableCellStyle}>{mapping.rowGrain || '-'}</td>
                          <td style={tableCellStyle}>
                            {mapping.role === 'ignored' ? '整表忽略' : `${mapping.columnBindings.length} / ${mapping.ignoredColumns.length}`}
                            {mapping.ignoredColumns.length > 0 && (
                              <div style={{ fontSize: 11, opacity: 0.75 }}>
                                {mapping.ignoredColumns.map(item => `${item.column}(${item.reason})`).join('、')}
                              </div>
                            )}
                          </td>
                          <td style={tableCellStyle}>
                            {mapping.ignoredReason ? `${mapping.ignoredReason}${mapping.ignoredNote ? `：${mapping.ignoredNote}` : ''}` : '-'}
                            {mapping.evidence?.length ? <div style={{ fontSize: 11, opacity: 0.65 }}>证据 {mapping.evidence.length} 条</div> : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              {openQuestions.length > 0 && (
                <section style={{ marginBottom: 16 }}>
                  <h3 style={{ margin: '0 0 8px' }}>开放问题（{openQuestions.length}，已解决 {openQuestions.filter(question => question.status === 'resolved').length}）</h3>
                  <table style={tableStyle}>
                    <thead><tr>{['ID', '问题', '分类', '阻断', '状态', '解决说明 / 建议', '数据画像证据'].map(head => <th key={head} style={{ ...tableCellStyle, opacity: 0.7 }}>{head}</th>)}</tr></thead>
                    <tbody>
                      {openQuestions.map(question => {
                        const profileEvidence = (question.evidence ?? []).filter(item => item.type === 'data_profile' && item.dataProfile);
                        return (
                          <tr key={question.id}>
                            <td style={tableCellStyle}><code>{question.id}</code></td>
                            <td style={tableCellStyle}>{question.question}</td>
                            <td style={tableCellStyle}>{question.category}</td>
                            <td style={tableCellStyle}>{question.blocking ? '是' : '否'}</td>
                            <td style={tableCellStyle}>{question.status}</td>
                            <td style={tableCellStyle}>
                              {question.resolution || question.acceptedRisk?.reason || '-'}
                              {question.recommendation && (
                                <div style={{ marginTop: 4, padding: '4px 6px', borderRadius: 4, background: 'rgba(77,156,247,0.1)', color: '#7cb5ff' }}>
                                  数据建议：{question.recommendation}
                                </div>
                              )}
                            </td>
                            <td style={tableCellStyle}>
                              {profileEvidence.length === 0 ? '-' : profileEvidence.map((item, index) => (
                                <div key={`${item.dataProfile?.profileId ?? index}`} style={{ fontSize: 11, marginBottom: 2 }}>
                                  <span style={badgeStyle}>{item.dataProfile?.template ?? 'data_profile'}</span>
                                  {item.note || (item.dataProfile?.sql ? `${item.dataProfile.sql.slice(0, 80)}…` : '')}
                                </div>
                              ))}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </section>
              )}

              {issues.length > 0 && (
                <section style={{ marginBottom: 16 }}>
                  <h3 style={{ margin: '0 0 8px' }}>校验问题（{issues.length}）</h3>
                  <table style={tableStyle}>
                    <thead><tr>{['级别', '编码', '位置', '信息'].map(head => <th key={head} style={{ ...tableCellStyle, opacity: 0.7 }}>{head}</th>)}</tr></thead>
                    <tbody>
                      {issues.map((issue, index) => (
                        <tr key={`${issue.code}-${index}`}>
                          <td style={tableCellStyle}>{issue.severity}</td>
                          <td style={tableCellStyle}><code>{issue.code}</code></td>
                          <td style={tableCellStyle}>{issue.path || '-'}</td>
                          <td style={tableCellStyle}>{issue.message}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}
              </div>
            </>
          )}
        </div>

        {showLogs && (
          <div style={{ width: 430, maxWidth: '40vw', flexShrink: 0 }}>
            <ModelingRunLogPanel
              logs={logs}
              busy={phase !== 'idle'}
              progress={progress}
              onClear={() => setLogs([])}
              onClose={() => setShowLogs(false)}
            />
          </div>
        )}
      </div>

      {launcherOpen && (
        <div className="om-modal__mask" onClick={() => { if (!busy) setLauncherOpen(false); }}>
          <div className="om-modal__content" onClick={event => event.stopPropagation()}>
            <SessionLauncher
              busy={busy}
              onCreate={createRecord}
              onOpenModel={key => { setLauncherOpen(false); void openRecord(key); }}
              onClose={() => setLauncherOpen(false)}
            />
          </div>
        </div>
      )}

      {blueprintModal && (
        <div className="om-modal__mask">
          <div className="om-modal__content" style={{ maxWidth: '88vw', width: 1000 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <strong>确认全局蓝图（可编辑 JSON 后确认；确认后冻结并开始细化）</strong>
            </div>
            {blueprintIssues.length > 0 && (
              <div style={{ maxHeight: 120, overflow: 'auto', marginBottom: 8, fontSize: 12, color: '#f0b429' }}>
                {blueprintIssues.map((issue, index) => (
                  <div key={index}>{issue.code} {issue.path || ''}：{issue.message}</div>
                ))}
              </div>
            )}
            <textarea
              value={blueprintText}
              onChange={event => setBlueprintText(event.target.value)}
              spellCheck={false}
              style={{ width: '100%', height: '56vh', fontFamily: 'monospace', fontSize: 12, padding: 8, background: 'transparent', color: 'inherit' }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
              <button type="button" className="om-btn" onClick={cancelBlueprint}>取消建模</button>
              <button type="button" className="om-btn om-btn--primary" onClick={confirmBlueprint}>
                <CheckCircle2 size={13} /> 校验并确认蓝图
              </button>
            </div>
          </div>
        </div>
      )}
      {busy && (
        <div className="om-statusbar" style={{ position: 'fixed', right: 16, bottom: 12, zIndex: 20, display: 'flex', gap: 8, alignItems: 'center' }}>
          <Loader2 size={12} className="om-spin" /> {progress || '处理中…'}
        </div>
      )}
    </div>
  );
};

export default ModelingWorkspace;
void ChevronDown; void Play;
