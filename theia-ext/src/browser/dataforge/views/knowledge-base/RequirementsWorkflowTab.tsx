/**
 * 需求记录与提案中心。
 * 左：记录列表/打开；右：正文与条目、校验、删除影响、上线、提案、关联和一跳追溯。
 * 另提供跨文件待审批队列，批量通过/拒绝后展示需求回绑版本。
 */
import React from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  FileText,
  GitBranch,
  Link2,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  XCircle
} from 'lucide-react';
import { ApiError } from '../../api';
import {
  proposedItemCount,
  requirementPublishBlock,
  requirementRecordsApi
} from '../../api/requirementRecords';
import { mapRequirementModelRecords } from '../../../../common/requirement-submission/requirement-model-records';
import type { RequirementModel } from '../../../../common/requirement-model/types';
import { loadBrowserRequirementModel } from '../../requirement/requirement-model-file';
import { readFile as readWorkspaceFile } from '../../bridge/fs';
import type {
  RemovalImpact,
  RequirementIssue,
  RequirementProposal,
  RequirementRecord,
  RequirementTrace,
  RequirementValidation
} from '../../api/requirementRecords';
import './RequirementsWorkflowTab.css';

type Mode = 'record' | 'approvals' | 'trace';
type ItemField = 'indicators' | 'cleaningRules' | 'qualityRules' | 'acceptanceItems' | 'deliveryObjects';

const ITEM_LABELS: Record<ItemField, string> = {
  indicators: '指标',
  cleaningRules: '清洗规则',
  qualityRules: '质检规则',
  acceptanceItems: '验收项',
  deliveryObjects: '交付对象'
};

const statusLabel = (status: string): string => ({
  PENDING: '待审批',
  APPROVED: '已通过',
  REJECTED: '已拒绝'
}[status] ?? status);

const errorText = (error: unknown): string => {
  if (error instanceof ApiError) {
    if (error.code === 409) {
      return `版本/状态冲突，已停止覆盖：${error.message}。请刷新最新记录并核对未发布草稿。`;
    }
    const data = error.data && typeof error.data === 'object' && 'data' in error.data
      ? (error.data as { data?: unknown }).data
      : error.data;
    if (Array.isArray(data) && data.length > 0) {
      return data.map(item => {
        const row = item as Record<string, unknown>;
        return [row.rule, row.assetId, row.message].filter(Boolean).join(' · ');
      }).join('\n');
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
};

const itemName = (item: unknown, index: number): string => {
  const row = item && typeof item === 'object' ? item as Record<string, unknown> : {};
  return String(row.name ?? row.canonicalName ?? row.code ?? row.ruleCode ?? row.id ?? `#${index + 1}`);
};

const itemId = (item: unknown): string => {
  const row = item && typeof item === 'object' ? item as Record<string, unknown> : {};
  return String(row.assetId ?? row.proposedId ?? row.id ?? '—');
};

const RequirementsWorkflowTab: React.FC = () => {
  const [mode, setMode] = React.useState<Mode>('record');
  const [keyword, setKeyword] = React.useState('');
  const [records, setRecords] = React.useState<RequirementRecord[]>([]);
  const [filePath, setFilePath] = React.useState('');
  const [record, setRecord] = React.useState<RequirementRecord | null>(null);
  const [content, setContent] = React.useState('');
  const [validation, setValidation] = React.useState<RequirementValidation | null>(null);
  const [validatedContent, setValidatedContent] = React.useState<string | null>(null);
  const [impact, setImpact] = React.useState<RemovalImpact | null>(null);
  const [confirmationToken, setConfirmationToken] = React.useState<string | undefined>();
  const [removalAcknowledged, setRemovalAcknowledged] = React.useState(false);
  const [proposals, setProposals] = React.useState<RequirementProposal[]>([]);
  const [pending, setPending] = React.useState<RequirementProposal[]>([]);
  const [selectedProposalIds, setSelectedProposalIds] = React.useState<Set<number>>(new Set());
  const [reviewNote, setReviewNote] = React.useState('');
  const [trace, setTrace] = React.useState<RequirementTrace | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [, setRequirementModel] = React.useState<RequirementModel | null>(null);

  const readModelForContent = React.useCallback(async (path: string, markdown: string) => {
    const result = await loadBrowserRequirementModel({
      docUri: path,
      document: markdown,
      readText: async modelPath => new TextDecoder().decode(await readWorkspaceFile(modelPath)),
    });
    setRequirementModel(result.ok ? result.model ?? null : null);
    return result;
  }, []);

  const loadRecords = React.useCallback(async () => {
    try {
      const res = await requirementRecordsApi.list(keyword);
      setRecords(res.data.records ?? []);
    } catch (err) {
      setError(errorText(err));
    }
  }, [keyword]);

  const loadPending = React.useCallback(async () => {
    try {
      const res = await requirementRecordsApi.pendingProposals(undefined, 200);
      setPending(res.data ?? []);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  React.useEffect(() => {
    void loadRecords();
    void loadPending();
  }, [loadRecords, loadPending]);

  const openRecord = React.useCallback(async (path: string) => {
    if (!path.trim()) {
      return;
    }
    setLoading(true);
    setError(null);
    setNotice(null);
    setValidation(null);
    setValidatedContent(null);
    setImpact(null);
    setConfirmationToken(undefined);
    setRemovalAcknowledged(false);
    setTrace(null);
    try {
      const res = await requirementRecordsApi.detail(path.trim());
      setFilePath(res.data.filePath);
      setRecord(res.data);
      setContent(res.data.reqContent ?? '');
      void readModelForContent(res.data.filePath, res.data.reqContent ?? '');
      const proposalRes = await requirementRecordsApi.listProposals(res.data.filePath).catch(() => null);
      setProposals(proposalRes?.data ?? []);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [readModelForContent]);

  const refresh = async (): Promise<void> => {
    if (record) {
      await openRecord(record.filePath);
    }
    await Promise.all([loadRecords(), loadPending()]);
  };

  const saveDraft = async (): Promise<RequirementRecord | null> => {
    if (!record) {
      setError('请先打开需求记录');
      return null;
    }
    const modelResult = await readModelForContent(record.filePath, content);
    if (!modelResult.ok || !modelResult.model) {
      setError(modelResult.message ?? '结构化需求模型缺失或已失效，不能保存条目映射；请先由 docs-agent 重建并重新定稿。');
      return null;
    }
    const mapped = mapRequirementModelRecords(modelResult.model);
    setBusy('save');
    setError(null);
    try {
      const res = await requirementRecordsApi.saveDraft({
        filePath: record.filePath,
        reqContent: content,
        indicators: mapped.indicators,
        cleaningRules: mapped.cleaningRules,
        qualityRules: mapped.qualityRules,
        // 模型显式包含验收/交付时更新；否则保留服务端原值，避免误清空。
        acceptanceItems: mapped.acceptanceItems.length > 0 ? mapped.acceptanceItems : record.acceptanceItems ?? null,
        deliveryObjects: mapped.deliveryObjects.length > 0 ? mapped.deliveryObjects : record.deliveryObjects ?? null,
        expectedVersion: record.reqVersion
      });
      setRecord(res.data.record);
      setContent(res.data.record.reqContent ?? content);
      setNotice(res.data.changed ? `草稿已保存为 V${res.data.record.reqVersion}` : '内容无变化，未新增版本');
      await loadRecords();
      return res.data.record;
    } catch (err) {
      setError(errorText(err));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const validate = async (): Promise<void> => {
    const saved = await saveDraft();
    if (!saved) {
      return;
    }
    const refreshed = await readModelForContent(saved.filePath, saved.reqContent ?? content);
    const currentModel = refreshed.ok ? refreshed.model : null;
    if (!currentModel) {
      setError('结构化需求模型缺失或失效，不能执行条目校验；请先由 docs-agent 重建并重新定稿。');
      return;
    }
    const mapping = mapRequirementModelRecords(currentModel);
    if (mapping.issues.length > 0) {
      const localValidation: RequirementValidation = {
        filePath: saved.filePath,
        reqVersion: saved.reqVersion,
        reqStatus: saved.reqStatus,
        passed: false,
        issues: mapping.issues.map(issue => ({
          severity: 'error',
          field: issue.itemType,
          itemRef: issue.itemRef,
          message: issue.message
        }))
      };
      setValidation(localValidation);
      setValidatedContent(saved.reqContent ?? content);
      setNotice(`结构化模型映射发现 ${mapping.issues.length} 个阻断问题，请通过 docs-agent 修正条目 ID 或参数`);
      return;
    }
    setBusy('validate');
    setError(null);
    try {
      const res = await requirementRecordsApi.validate(saved.filePath);
      setValidation(res.data);
      setValidatedContent(saved.reqContent ?? content);
      setImpact(res.data.removalImpact ?? null);
      setConfirmationToken(undefined);
      setRemovalAcknowledged(false);
      setNotice(res.data.passed ? '校验通过（warning 不阻断上线）' : `校验发现 ${res.data.issues.filter(issue => issue.severity === 'error').length} 个阻断问题`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const checkRemoval = async (): Promise<RemovalImpact | null> => {
    if (!record) {
      return null;
    }
    setBusy('impact');
    try {
      const res = await requirementRecordsApi.removalImpact(record.filePath);
      setImpact(res.data);
      setConfirmationToken(undefined);
      setRemovalAcknowledged(false);
      return res.data;
    } catch (err) {
      setError(errorText(err));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const publish = async (): Promise<void> => {
    if (!record) {
      return;
    }
    if (record.reqStatus === 1 && content === (record.reqContent ?? '')) {
      setNotice(`需求 V${record.reqVersion} 已是上线版本；无需重复上线，可直接提交提案。`);
      return;
    }
    const block = requirementPublishBlock({ record, content, validation, validatedContent, impact, removalAcknowledged });
    if (block) {
      setError(block);
      return;
    }
    setBusy('publish');
    setError(null);
    try {
      const res = await requirementRecordsApi.publish({
        filePath: record.filePath,
        expectedVersion: record.reqVersion,
        ...(impact?.confirmationRequired && impact.confirmationToken
          ? { removalConfirmationToken: impact.confirmationToken }
          : {})
      });
      setRecord(res.data);
      setConfirmationToken(undefined);
      setImpact(null);
      setNotice(`需求 V${res.data.reqVersion} 已上线；可提交 proposed 条目为提案。`);
      await loadRecords();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const submitProposals = async (): Promise<void> => {
    if (!record) {
      return;
    }
    setBusy('submit');
    setError(null);
    try {
      const res = await requirementRecordsApi.submitProposals(record.filePath, record.reqStatus === 1 ? record.reqVersion : undefined);
      setNotice(`已登记 ${res.data?.length ?? 0} 条提案；重复提交已按幂等处理。`);
      const history = await requirementRecordsApi.listProposals(record.filePath);
      setProposals(history.data ?? res.data ?? []);
      await loadPending();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const loadTrace = async (): Promise<void> => {
    if (!record) {
      return;
    }
    setBusy('trace');
    setError(null);
    try {
      const [traceRes, linksRes] = await Promise.all([
        requirementRecordsApi.trace(record.filePath, record.reqVersion),
        requirementRecordsApi.links({ filePath: record.filePath, reqVersion: record.reqVersion })
      ]);
      setTrace(traceRes.data);
      setMode('trace');
      setNotice(`已加载 ${linksRes.data.links?.length ?? 0} 条资产关联；追溯图 ${traceRes.data.nodes?.length ?? 0} 个节点。`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const approveSelected = async (reject = false): Promise<void> => {
    const ids = [...selectedProposalIds];
    if (ids.length === 0) {
      return;
    }
    if (reject && !reviewNote.trim() && !window.confirm('拒绝原因可为空，确认直接拒绝选中提案？')) {
      return;
    }
    setBusy(reject ? 'reject' : 'approve');
    setError(null);
    try {
      if (reject) {
        for (const id of ids) {
          await requirementRecordsApi.rejectProposal(id, reviewNote);
        }
        setNotice(`已拒绝 ${ids.length} 条提案`);
      } else {
        const res = await requirementRecordsApi.approveProposals(ids, reviewNote);
        const versions = Object.entries(res.data.resolvedReqVersions ?? {})
          .map(([path, version]) => `${path} → V${version}`)
          .join('；');
        setNotice(`已通过 ${res.data.proposals?.length ?? ids.length} 条提案并物化审批。${versions ? `需求回绑：${versions}` : ''}；仍需全局发布。`);
      }
      setSelectedProposalIds(new Set());
      setReviewNote('');
      await loadPending();
      if (record) {
        const [latest, history] = await Promise.all([
          requirementRecordsApi.detail(record.filePath),
          requirementRecordsApi.listProposals(record.filePath)
        ]);
        setRecord(latest.data);
        setContent(latest.data.reqContent ?? content);
        setProposals(history.data ?? []);
        setValidation(null);
        setValidatedContent(null);
        setImpact(null);
      }
    } catch (err) {
      setError(errorText(err));
      await loadPending();
    } finally {
      setBusy(null);
    }
  };

  const issues = validation?.issues ?? [];
  const blockingIssues = issues.filter(issue => issue.severity === 'error' || issue.severity === 'conflict');
  const itemCounts = record ? (Object.keys(ITEM_LABELS) as ItemField[]).map(field => ({
    field,
    count: Array.isArray(record[field]) ? record[field]!.length : 0
  })) : [];

  return (
    <div className="req-flow">
      <div className="req-flow__bar">
        <div className="req-flow__modes" role="tablist">
          <button className={mode === 'record' ? 'active' : ''} onClick={() => setMode('record')}><FileText size={13} /> 需求记录</button>
          <button className={mode === 'approvals' ? 'active' : ''} onClick={() => setMode('approvals')}><ShieldCheck size={13} /> 提案审批 {pending.length > 0 && <span>{pending.length}</span>}</button>
          <button className={mode === 'trace' ? 'active' : ''} onClick={() => setMode('trace')}><GitBranch size={13} /> 关联与追溯</button>
        </div>
        <span className="req-flow__spacer" />
        <button className="biz-model__btn" onClick={() => void refresh()} title="刷新"><RefreshCw size={13} /> 刷新</button>
      </div>

      {error && <div className="req-flow__alert req-flow__alert--error"><AlertCircle size={14} /><pre>{error}</pre><button onClick={() => setError(null)}>×</button></div>}
      {notice && <div className="req-flow__alert req-flow__alert--ok"><CheckCircle2 size={14} /><span>{notice}</span><button onClick={() => setNotice(null)}>×</button></div>}

      {mode === 'record' && (
        <div className="req-layout">
          <aside className="req-records">
            <div className="req-records__search">
              <Search size={12} />
              <input value={keyword} placeholder="搜索 filePath" onChange={event => setKeyword(event.target.value)} onKeyDown={event => event.key === 'Enter' && void loadRecords()} />
            </div>
            <div className="req-records__open">
              <input value={filePath} placeholder="requirements/order.md" onChange={event => setFilePath(event.target.value)} />
              <button className="biz-model__btn biz-model__btn--primary" onClick={() => void openRecord(filePath)}>打开</button>
            </div>
            <div className="req-records__list">
              {records.map(item => (
                <button key={item.filePath} className={record?.filePath === item.filePath ? 'active' : ''} onClick={() => void openRecord(item.filePath)}>
                  <span>{item.filePath}</span>
                  <small>V{item.reqVersion} · {item.reqStatus === 1 ? '已上线' : '草稿'}{item.hasOnline ? ' · 有上线版' : ''}</small>
                </button>
              ))}
              {records.length === 0 && <div className="req-flow__empty">{loading ? '加载中…' : '暂无需求记录；可从需求 Markdown 右键提交，或输入 filePath 打开。'}</div>}
            </div>
          </aside>

          <section className="req-editor">
            {!record ? <div className="req-flow__empty">选择或打开一份需求记录</div> : (
              <>
                <div className="req-editor__head">
                  <div>
                    <b>{record.filePath}</b>
                    <span>V{record.reqVersion} · {record.reqStatus === 1 ? '已上线（不可变）' : '草稿'} · {proposedItemCount(record)} 个 proposed 条目</span>
                  </div>
                  <div className="req-editor__actions">
                    <button className="biz-model__btn" disabled={busy !== null} onClick={() => void saveDraft()}><FileText size={13} /> 保存草稿</button>
                    <button className="biz-model__btn" disabled={busy !== null} onClick={() => void validate()}><ShieldCheck size={13} /> 校验</button>
                    <button className="biz-model__btn" disabled={busy !== null} onClick={() => void checkRemoval()}><AlertCircle size={13} /> 删除影响</button>
                    <button className="biz-model__btn biz-model__btn--primary" disabled={busy !== null || blockingIssues.length > 0} title={blockingIssues.length ? '请先修复阻断问题' : '上线当前版本'} onClick={() => void publish()}><ArrowRight size={13} /> 上线</button>
                    <button className="biz-model__btn" disabled={busy !== null || record.reqStatus !== 1} title="仅已上线版本的 proposed 条目可提交" onClick={() => void submitProposals()}><Send size={13} /> 提交提案</button>
                    <button className="biz-model__btn" disabled={busy !== null} onClick={() => void loadTrace()}><Link2 size={13} /> 追溯</button>
                  </div>
                </div>

                <div className="req-counts">
                  {itemCounts.map(({ field, count }) => <span key={field}>{ITEM_LABELS[field]} <b>{count}</b></span>)}
                  <span>提案记录 <b>{proposals.length}</b></span>
                </div>

                <div className="req-editor__grid">
                  <textarea className="req-content" value={content} spellCheck={false} onChange={event => { setContent(event.target.value); setValidation(null); }} title={record.reqStatus === 1 ? '当前展示已上线版本；编辑后保存会创建下一草稿版本' : '需求 Markdown 正文'} />
                  <div className="req-side">
                    <div className="req-side__title">校验问题 {issues.length > 0 && <span>{blockingIssues.length} 阻断 / {issues.length - blockingIssues.length} 提示</span>}</div>
                    <div className="req-issues">
                      {issues.length === 0 && <div className="req-flow__empty">尚未执行校验，或当前版本无问题。</div>}
                      {issues.map((issue: RequirementIssue, index) => (
                        <div key={`${issue.field}-${issue.jsonPointer}-${index}`} className={`req-issue req-issue--${issue.severity}`}>
                          <b>{issue.severity} · {issue.field ?? 'document'}{issue.itemIndex != null ? ` #${issue.itemIndex}` : issue.itemRef ? ` · ${issue.itemRef}` : ''}</b>
                          <span>{issue.message}</span>
                          {issue.jsonPointer && <code>{issue.jsonPointer}</code>}
                        </div>
                      ))}
                    </div>

                    {impact && (
                      <div className="req-impact">
                        <div className="req-side__title">删除影响 · {impact.removedCount} 项</div>
                        <p>{impact.notice ?? (impact.confirmationRequired ? '上线前必须核对以下资产并原样回传确认令牌。' : '当前无需删除确认。')}</p>
                        {impact.assets?.map(asset => (
                          <div className="req-impact__row" key={asset.assetId}>
                            <span>{asset.displayName || asset.assetId}</span>
                            <small>{asset.assetId} · {asset.deletable === false ? `不可删：${asset.skipReason ?? '存在引用'}` : '可删除'}</small>
                          </div>
                        ))}
                        {impact.confirmationRequired && impact.confirmationToken && (
                          <label className="req-confirm">
                            <input type="checkbox" checked={removalAcknowledged} onChange={event => setRemovalAcknowledged(event.target.checked)} />
                            我已核对删除影响，允许本次上线并原样使用确认令牌
                          </label>
                        )}
                      </div>
                    )}

                    <div className="req-side__title">提案历史（{proposals.length}）<span>含已通过 / 已拒绝与回绑版本</span></div>
                    {proposals.length > 0 && (
                      <div className="req-proposal-history">
                        {proposals.map(proposal => (
                          <div className={`req-proposal req-proposal--${proposal.proposalStatus.toLowerCase()}`} key={proposal.id}>
                            <div>
                              <b>#{proposal.id} · {ITEM_LABELS[proposal.itemType as ItemField] ?? proposal.itemType}</b>
                              <span>{statusLabel(proposal.proposalStatus)} · V{proposal.reqVersion} · 条目 {proposal.itemIndex}</span>
                            </div>
                            <code>{proposal.proposedId ?? proposal.itemRef}</code>
                            <small>
                              资产版本 {proposal.assetVersion ?? '—'} · 回绑需求版本 {proposal.resolvedReqVersion ? `V${proposal.resolvedReqVersion}` : '—'}
                              {proposal.reviewNote ? ` · 意见：${proposal.reviewNote}` : ''}
                            </small>
                            {proposal.reviewedAt && <time>{proposal.reviewedAt.replace('T', ' ')}</time>}
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="req-side__title">需求条目</div>
                    <div className="req-items">
                      {(['indicators', 'cleaningRules', 'qualityRules'] as ItemField[]).flatMap(field =>
                        (record[field] ?? []).map((item, index) => {
                          const row = item as Record<string, unknown>;
                          return (
                            <div className="req-item" key={`${field}-${index}`}>
                              <span>{ITEM_LABELS[field]} · {itemName(item, index)}</span>
                              <code>{itemId(item)}</code>
                              <small>{String(row.status ?? (row.assetId ? 'resolved' : '—'))}{row.assetVersion != null ? ` · V${row.assetVersion}` : ''}</small>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>
              </>
            )}
          </section>
        </div>
      )}

      {mode === 'approvals' && (
        <section className="req-approvals">
          <div className="req-approval__head">
            <div>
              <b>待审批提案</b>
              <span>审批通过会物化并审批资产，同时回绑新的需求上线版本；不会自动全局发布。同一需求有未发布草稿时后端返回 409。</span>
            </div>
            <div className="req-approval__actions">
              <input value={reviewNote} placeholder="审批意见（可选）" onChange={event => setReviewNote(event.target.value)} />
              <button className="biz-model__btn biz-model__btn--primary" disabled={busy !== null || selectedProposalIds.size === 0} onClick={() => void approveSelected(false)}><CheckCircle2 size={13} /> 通过选中（{selectedProposalIds.size}）</button>
              <button className="biz-model__btn biz-model__btn--danger" disabled={busy !== null || selectedProposalIds.size === 0} onClick={() => void approveSelected(true)}><XCircle size={13} /> 拒绝</button>
            </div>
          </div>
          <div className="req-table-wrap">
            <table className="req-table">
              <thead><tr><th></th><th>ID</th><th>需求 / 版本</th><th>类型</th><th>条目</th><th>提议资产</th><th>状态</th><th>回绑</th></tr></thead>
              <tbody>
                {pending.map(item => (
                  <tr key={item.id}>
                    <td><input type="checkbox" checked={selectedProposalIds.has(item.id)} onChange={event => setSelectedProposalIds(prev => {
                      const next = new Set(prev);
                      if (event.target.checked) next.add(item.id); else next.delete(item.id);
                      return next;
                    })} /></td>
                    <td>#{item.id}</td>
                    <td title={item.filePath}>{item.filePath} · V{item.reqVersion}</td>
                    <td>{item.itemType} / {item.entityType}</td>
                    <td>{item.itemRef ?? item.itemIndex}</td>
                    <td><code>{item.proposedId}</code></td>
                    <td>{statusLabel(item.proposalStatus)}</td>
                    <td>{item.resolvedReqVersion ? `V${item.resolvedReqVersion}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {pending.length === 0 && <div className="req-flow__empty">没有待审批提案。请先将需求上线并提交 proposed 条目。</div>}
          </div>
        </section>
      )}

      {mode === 'trace' && (
        <section className="req-trace">
          <div className="req-trace__head">
            <b>一跳资产追溯</b>
            <span>{trace ? `${trace.nodes?.length ?? 0} 节点 · ${trace.edges?.length ?? 0} 关系 · ${trace.unresolved?.length ?? 0} 未解析` : '打开需求后点击“追溯”加载'}</span>
            {trace?.truncated && <span className="req-warn">结果被截断</span>}
            {trace?.warnings?.map((warning, index) => <span className="req-warn" key={index}>{warning}</span>)}
          </div>
          {trace && (
            <div className="req-trace__grid">
              <div>
                <div className="req-side__title">节点（直接需求资产 + 已发布关系邻居）</div>
                {(trace.nodes ?? []).map(node => (
                  <div className="req-trace__node" key={node.assetId}>
                    <b>{node.displayName || node.assetId}</b>
                    <code>{node.assetId}</code>
                    <small>{node.entityType}{node.requirementField ? ` · ${node.requirementField}` : ' · 关系邻居'}</small>
                  </div>
                ))}
              </div>
              <div>
                <div className="req-side__title">有真实 content.relations 证据的边</div>
                {(trace.edges ?? []).map((edge, index) => (
                  <div className="req-trace__edge" key={`${edge.source}-${edge.target}-${index}`}>
                    <code>{edge.source}</code><ArrowRight size={12} /><span>{edge.relation}{edge.direction === 'IN' ? '（IN 已校正方向）' : ''}</span><ArrowRight size={12} /><code>{edge.target}</code>
                  </div>
                ))}
                <div className="req-side__title">未解析引用（不伪造成节点）</div>
                {(trace.unresolved ?? []).map((item, index) => (
                  <div className="req-trace__unresolved" key={`${item.assetId}-${index}`}><code>{item.assetId}</code><span>{item.reason ?? '当前发布快照无法解析'}</span></div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}
      <div className="req-flow__busy" aria-live="polite">{busy ? `处理中：${busy}…` : loading ? '加载中…' : ''}</div>
    </div>
  );
};

export default RequirementsWorkflowTab;
