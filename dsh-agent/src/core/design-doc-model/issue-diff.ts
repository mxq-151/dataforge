/**
 * 问题归属分类：模型校验是全量跑的，局部修改也常被“存量问题”挡住。
 * 用改动前的模型跑同一条校验链作基线，把问题分成「本次引入」与「存量遗留」，
 * 让 agent 知道该修自己刚写坏的，还是先清历史债。
 */
export interface IssueLike {
  code: unknown;
  itemRef?: string;
  field?: string;
  message: string;
}

/** 问题签名：同码同条目同字段同描述视为同一条问题。 */
export function issueSignature(issue: IssueLike): string {
  return `${String(issue.code)}|${issue.itemRef ?? ''}|${issue.field ?? ''}|${issue.message}`;
}

export interface IssueSplit<T extends IssueLike> {
  introduced: T[];
  preExisting: T[];
  summary: string;
}

export function splitIssuesByBaseline<T extends IssueLike>(
  current: T[],
  baseline: T[],
): IssueSplit<T> {
  return splitIssuesBySignatures(current, baseline.map(issueSignature));
}

/** 用已持久化的签名集合做基线（如上次校验的问题快照）。 */
export function splitIssuesBySignatures<T extends IssueLike>(
  current: T[],
  baselineSignatures: Iterable<string>,
): IssueSplit<T> {
  const signatures = new Set(baselineSignatures);
  const introduced = current.filter(issue => !signatures.has(issueSignature(issue)));
  const preExisting = current.filter(issue => signatures.has(issueSignature(issue)));
  return {
    introduced,
    preExisting,
    summary: `本次改动引入 ${introduced.length} 条 / 存量遗留 ${preExisting.length} 条`,
  };
}
