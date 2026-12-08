/**
 * 右键需求文档 → 新需求记录工作流的 Theia 适配器。
 * 编排与 DSH 共用 ../../../common/requirement-submission/requirement-record-workflow。
 */
import { ApiError } from '../api';
import { requirementRecordsApi } from '../api/requirementRecords';
import {
  submitRequirementRecordWorkflow as submitSharedWorkflow,
  type RequirementRecordSubmissionResult,
  type RequirementSubmissionProgress
} from '../../../common/requirement-submission/requirement-record-workflow';
import type { RequirementModel } from '../../../common/requirement-model/types';

export type { RequirementRecordSubmissionResult, RequirementSubmissionProgress };

export async function submitRequirementRecordWorkflow(input: {
  filePath: string;
  document: string;
  requirementModel: RequirementModel;
  onProgress?: (progress: RequirementSubmissionProgress) => void;
}): Promise<RequirementRecordSubmissionResult> {
  return submitSharedWorkflow({
    ...input,
    gateway: {
      open: async payload => (await requirementRecordsApi.open(payload)).data,
      saveDraft: async payload => (await requirementRecordsApi.saveDraft(payload)).data,
      validate: async filePath => (await requirementRecordsApi.validate(filePath)).data,
      removalImpact: async filePath => (await requirementRecordsApi.removalImpact(filePath)).data,
      publish: async payload => (await requirementRecordsApi.publish(payload)).data,
      submitProposals: async (filePath, reqVersion) =>
        (await requirementRecordsApi.submitProposals(filePath, reqVersion)).data
    },
    isConflict: error => error instanceof ApiError && error.code === 409
  });
}
