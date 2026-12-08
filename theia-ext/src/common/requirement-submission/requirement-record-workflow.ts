/**
 * Theia 与 DSH 共用的需求记录提交流程。
 *
 * 固定顺序：解析 → open → saveDraft → 本地语义门禁 → validation →
 * removal-impact → publish（幂等上线版本跳过）→ proposals/submit。
 * 任一结构错误、校验失败、删除影响或版本冲突都停止后续自动写入。
 */
import { parseRequirementDocumentItems } from './requirement-document-records';
import { reconcileRequirementMainItems } from './requirement-record-reconcile';
import type {
  RemovalImpact,
  RequirementProposal,
  RequirementRecord,
  RequirementRecordPayload,
  RequirementRecordSaveResult,
  RequirementValidation
} from './requirement-record-types';

export interface RequirementSubmissionProgress {
  stage: 'opening' | 'saving' | 'validating' | 'removal-impact' | 'publishing' | 'submitting-proposals';
  message: string;
}

export interface RequirementRecordSubmissionResult {
  ok: boolean;
  filePath: string;
  record?: RequirementRecord;
  validation?: RequirementValidation;
  proposalCount?: number;
  warnings?: string[];
  message: string;
  needsAttention?: boolean;
}

export interface RequirementRecordGateway {
  open(payload: RequirementRecordPayload): Promise<RequirementRecordSaveResult>;
  saveDraft(payload: RequirementRecordPayload): Promise<RequirementRecordSaveResult>;
  validate(filePath: string): Promise<RequirementValidation>;
  removalImpact(filePath: string): Promise<RemovalImpact>;
  publish(payload: {
    filePath: string;
    expectedVersion?: number;
    removalConfirmationToken?: string;
  }): Promise<RequirementRecord>;
  submitProposals(filePath: string, reqVersion?: number): Promise<RequirementProposal[]>;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function submitRequirementRecordWorkflow(input: {
  filePath: string;
  document: string;
  gateway: RequirementRecordGateway;
  onProgress?: (progress: RequirementSubmissionProgress) => void;
  isConflict?: (error: unknown) => boolean;
}): Promise<RequirementRecordSubmissionResult> {
  const { filePath, document, gateway, onProgress, isConflict } = input;
  const parsed = parseRequirementDocumentItems(document);
  const parseErrors = parsed.issues.filter(issue => issue.code === 'unparseable');
  if (parseErrors.length > 0) {
    return {
      ok: false,
      filePath,
      warnings: parsed.warnings,
      message: parseErrors.slice(0, 6).map(issue => issue.message).join('；'),
      needsAttention: true
    };
  }

  const totalParsed = parsed.indicators.length + parsed.cleaningRules.length + parsed.qualityRules.length;
  if (totalParsed === 0) {
    return {
      ok: false,
      filePath,
      needsAttention: true,
      message: '未从当前 Markdown 解析到任何指标/清洗/质检条目；已停止自动保存和上线，避免把空数组误当作明确清空。若确实要清空，请在需求中心核对后手动保存。'
    };
  }

  if (parsed.issues.length > 0) {
    return {
      ok: false,
      filePath,
      warnings: parsed.warnings,
      needsAttention: true,
      message: `${parsed.issues.slice(0, 6).map(issue => issue.message).join('；')} 尚未保存或上线；请修正文档后重新提交。`
    };
  }

  let record: RequirementRecord | undefined;
  try {
    onProgress?.({ stage: 'opening', message: '正在打开需求记录…' });
    // 首次创建必须携带完整解析条目；已存在记录时 open 不覆盖，随后再合并保存。
    const opened = await gateway.open({
      filePath,
      reqContent: document,
      indicators: parsed.indicators,
      cleaningRules: parsed.cleaningRules,
      qualityRules: parsed.qualityRules,
      // open 不覆盖已有记录；首次创建时后两类尚未提取，null 表示未提取而非清空。
      acceptanceItems: null,
      deliveryObjects: null
    });
    record = opened.record;
    const reconciled = reconcileRequirementMainItems(parsed, record);
    if (reconciled.blockers.length > 0) {
      return {
        ok: false,
        filePath,
        record,
        warnings: [...parsed.warnings, ...reconciled.warnings],
        needsAttention: true,
        message: `${reconciled.blockers.slice(0, 6).join('；')} 尚未保存或上线。`
      };
    }

    const payload: RequirementRecordPayload = {
      filePath,
      reqContent: document,
      indicators: reconciled.indicators,
      cleaningRules: reconciled.cleaningRules,
      qualityRules: reconciled.qualityRules,
      // 当前流程只编辑前三类；验收/交付对象沿用已打开记录，不能用 null 覆盖。
      acceptanceItems: record.acceptanceItems ?? null,
      deliveryObjects: record.deliveryObjects ?? null
    };

    onProgress?.({ stage: 'saving', message: '正在保存需求正文与条目…' });
    const saved = await gateway.saveDraft({ ...payload, expectedVersion: record.reqVersion });
    record = saved.record;

    onProgress?.({ stage: 'validating', message: '正在校验需求资产引用…' });
    const validation = await gateway.validate(filePath);
    if (!validation.passed) {
      return {
        ok: false,
        filePath,
        record,
        validation,
        needsAttention: true,
        message: `需求校验未通过：${validation.issues.filter(issue => issue.severity === 'error').slice(0, 5).map(issue => issue.message).join('；')}`
      };
    }

    onProgress?.({ stage: 'removal-impact', message: '正在检查删除影响…' });
    const impact = await gateway.removalImpact(filePath);
    if (impact.confirmationRequired || (impact.removedCount > 0 && impact.confirmationToken)) {
      return {
        ok: false,
        filePath,
        record,
        validation,
        needsAttention: true,
        message: `检测到 ${impact.removedCount} 项资产删除影响；请在「知识库 → 需求与提案」查看影响并明确确认后上线`
      };
    }

    // 内容与已上线版本一致时，saveDraft 会幂等返回 reqStatus=1；此时不能再调用 publish。
    if (record.reqStatus !== 1) {
      onProgress?.({ stage: 'publishing', message: '正在上线需求版本…' });
      record = await gateway.publish({ filePath, expectedVersion: record.reqVersion });
    }

    onProgress?.({ stage: 'submitting-proposals', message: '正在提交 proposed 条目…' });
    const proposals = await gateway.submitProposals(filePath, record.reqVersion);
    const count = proposals?.length ?? 0;
    return {
      ok: true,
      filePath,
      record,
      validation,
      proposalCount: count,
      warnings: [...parsed.warnings, ...reconciled.warnings],
      message: `需求 V${record.reqVersion} 已上线，已登记 ${count} 条提案；请在「需求与提案 → 提案审批」中签核`
    };
  } catch (error) {
    const conflict = Boolean(isConflict?.(error));
    return {
      ok: false,
      filePath,
      record,
      needsAttention: conflict,
      message: conflict
        ? `需求记录版本或状态已变化，已停止自动覆盖：${errorText(error)}。请在需求中心刷新后处理`
        : `需求记录提交失败：${errorText(error)}`
    };
  }
}
