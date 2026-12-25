/**
 * 设计文档「回写语义规约」前的三类规则实时后端校验。
 *
 * 与 dsh-agent 共用纯 SQL 选择/businessInputs 构造；本模块只负责浏览器请求，
 * READY、diagnostics、unmapped 与 requiredInputs 的判定与 docs 门禁保持一致：
 * 网络失败、空候选、重复候选、NEEDS_INPUT、error diagnostic 均 fail closed。
 */
import { resultRequest } from './envelope';
import {
  mapBackendDiagnosticsToLocalIssues,
  SQL_RULE_ENTITY_TYPE,
  activeRuleEntries,
  itemRequiresSqlValidation,
  mappingImplementationSql,
  ruleMappingRefs,
  ruleSqlForItem,
  extractRuleStatement,
  type DesignDocItem,
  type DesignDocModel,
  type SqlRuleCollection,
} from '@dataforge/contracts';
import type { ProposalRuleValidation } from '@dataforge/contracts/design-doc-model/proposal';

interface ParseCandidate extends ProposalRuleValidation {
  requiredInputs?: Array<{ path?: string; reason?: string }>;
}

interface ParseResult {
  parserVersion: string;
  catalog?: { publishVersion?: number | null };
  items?: ParseCandidate[];
  unmapped?: Array<{
    code?: string | null;
    entityType?: string | null;
    reasonCode?: string | null;
    message?: string | null;
  }>;
  diagnostics?: Array<{ severity?: string; code?: string; message?: string }>;
}

export interface ProposalValidationFailure {
  code: string;
  /** 后端诊断原始 code（本地 code 由诊断码映射得到时保留）。 */
  backendCode?: string;
  message: string;
}

export type ProposalValidationResult =
  | { ok: true; validations: Record<string, ProposalRuleValidation>; checked: number }
  | { ok: false; error: string; failures: ProposalValidationFailure[] };

const READY_CONCURRENCY = 3;

async function parseRules(body: {
  sql: string;
  businessInputs: Record<string, Record<string, unknown>>;
}): Promise<ParseResult> {
  const response = await resultRequest<ParseResult>('/api/semspec/sql/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sql: body.sql,
      dialect: 'hive',
      storageEngine: 'hive',
      catalogScope: 'published',
      businessInputs: body.businessInputs,
    }),
    suppressError: true,
  });
  return response.data;
}

function evaluate(
  collection: SqlRuleCollection,
  item: DesignDocItem,
  result: ParseResult,
): { candidate?: ParseCandidate; failures: ProposalValidationFailure[] } {
  const expectedType = SQL_RULE_ENTITY_TYPE[collection];
  const candidates = (result.items ?? []).filter(candidate =>
    candidate.entityType === expectedType
    && String(candidate.code ?? '').toLowerCase() === item.code.toLowerCase());
  const failures: ProposalValidationFailure[] = [];
  if (candidates.length !== 1) {
    failures.push({
      code: candidates.length === 0 ? 'E_SQL_RULE_CANDIDATE_MISSING' : 'E_SQL_RULE_CANDIDATE_DUPLICATE',
      message: `${item.code}: 后端未返回唯一匹配的 ${expectedType} 候选（实际 ${candidates.length} 个）`,
    });
  }
  const candidate = candidates[0];
  if (candidate && candidate.status !== 'READY') {
    const required = (candidate.requiredInputs ?? [])
      .map(row => `${row.path ?? 'requiredInput'}: ${row.reason ?? ''}`)
      .join('；');
    failures.push({
      code: 'E_SQL_RULE_NEEDS_INPUT',
      message: `${item.code}: 后端状态 ${candidate.status}，拒绝回写。${required}`,
    });
  }
  for (const required of candidate?.requiredInputs ?? []) {
    failures.push({
      code: 'E_SQL_RULE_REQUIRED_INPUT',
      message: `${item.code}: ${required.path ?? 'requiredInput'}: ${required.reason ?? ''}`,
    });
  }
  for (const diagnostic of mapBackendDiagnosticsToLocalIssues(result.diagnostics ?? [])) {
    if (diagnostic.severity !== 'error') continue;
    failures.push({
      code: diagnostic.code || 'E_SQL_RULE_DIAGNOSTIC',
      ...(diagnostic.backendCode ? { backendCode: diagnostic.backendCode } : {}),
      message: `${item.code}: ${diagnostic.message}`,
    });
  }
  for (const unmapped of result.unmapped ?? []) {
    if (unmapped.code && unmapped.code.toLowerCase() !== item.code.toLowerCase()) continue;
    if (unmapped.entityType && unmapped.entityType !== expectedType) continue;
    failures.push({
      code: unmapped.reasonCode || 'E_SQL_RULE_UNMAPPED',
      message: `${item.code}: ${unmapped.message || 'SQL 无法映射为目标规则'}`,
    });
  }
  if (failures.length > 0 || !candidate || candidate.status !== 'READY') return { failures };
  return { candidate, failures };
}

/**
 * 对活跃规则逐条实时 parse。mapping 只有在 expression/validationSql 带匹配锚点时
 * 才属于可执行规则实现；普通历史 ETL/字段表达式不追溯解析，也不会进入候选 payload。
 */
export async function validateProposalRules(model: DesignDocModel): Promise<ProposalValidationResult> {
  const entries = activeRuleEntries(model);
  const validations: Record<string, ProposalRuleValidation> = {};
  const failures: ProposalValidationFailure[] = [];
  let checked = 0;

  const jobs: Array<{
    collection: SqlRuleCollection;
    item: DesignDocItem;
    sql: string;
    businessInputs: Record<string, unknown>;
    kind: 'rule' | 'mapping';
  }> = [];
  for (const entry of entries) {
    if (!itemRequiresSqlValidation(entry.collection, entry.item)) continue;
    const source = ruleSqlForItem(entry.collection, entry.item, entry.model);
    if (!source) {
      const hint = entry.collection === 'indicators'
        ? '缺少 fields.logicalExpression / fields.sourceTable 等 2.2 逻辑契约字段，无法合成校验 SQL'
        : '缺少带匹配锚点的可执行 SQL';
      failures.push({
        code: 'E_SQL_RULE_SQL_MISSING',
        message: `${entry.item.code}: ${hint}，拒绝回写`,
      });
      continue;
    }
    jobs.push({
      collection: entry.collection,
      item: entry.item,
      sql: source.sql,
      businessInputs: source.businessInputs as Record<string, unknown>,
      kind: 'rule',
    });
    for (const ref of ruleMappingRefs(entry.model, entry.collection, entry.item.code)) {
      const sql = mappingImplementationSql(entry.collection, entry.item, ref);
      if (!sql) continue;
      // 与 docs 门禁一致：非空 expression 本身必须带锚点；这里只处理可解析的映射。
      // 普通 INSERT/字段表达式由 ruleSqlForItem 的规则级 validationSql 兜底，不随 proposal 回写。
      if (!/--\s*@(metric|cleaning|rule|quality)\b|\/\*\s*@(metric|cleaning|rule|quality)\b/i.test(sql)) continue;
      // 指标 mapping 的 expression 是一张表物化多个指标的脚本（多个 -- @metric 块），
      // 后端 /sql/parse 按语句解析，必须切出当前指标的锚点+SELECT 再校验。
      const checkedSql = entry.collection === 'indicators'
        ? (extractRuleStatement(sql, 'indicators', entry.item.code) || sql)
        : sql;
      jobs.push({
        collection: entry.collection,
        item: entry.item,
        sql: checkedSql,
        businessInputs: source.businessInputs as Record<string, unknown>,
        kind: 'mapping',
      });
    }
  }

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      try {
        const result = await parseRules({
          sql: job.sql,
          businessInputs: { [job.item.code]: job.businessInputs[job.item.code] as Record<string, unknown> },
        });
        checked += 1;
        const evaluated = evaluate(job.collection, job.item, result);
        if (evaluated.failures.length > 0) {
          failures.push(...evaluated.failures);
          continue;
        }
        // 规则级候选用于资产 payload；mapping 级解析只做额外一致性门禁，不覆盖主候选。
        if (job.kind === 'rule') {
          validations[job.item.code] = {
            ...evaluated.candidate!,
            parserVersion: result.parserVersion,
            publishVersion: result.catalog?.publishVersion ?? null,
            validatedInputs: job.businessInputs[job.item.code] as Record<string, unknown>,
          };
        }
      } catch (error) {
        failures.push({
          code: 'E_SQL_RULE_VALIDATION_UNAVAILABLE',
          message: `${job.item.code}: 后端 SQL 规则校验不可用，已拒绝回写（fail closed）：${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READY_CONCURRENCY, jobs.length) }, () => worker()));

  // 即使规则级请求失败，也不能因 mapping 请求成功而留下缺失 key；plan 层还会再次核验。
  for (const entry of entries) {
    if (!itemRequiresSqlValidation(entry.collection, entry.item)) continue;
    if (!validations[entry.item.code] && !failures.some(row => row.message.startsWith(`${entry.item.code}:`))) {
      failures.push({ code: 'E_SQL_RULE_VALIDATION_MISSING', message: `${entry.item.code}: 未取得有效 READY 候选` });
    }
  }
  if (failures.length > 0) {
    return {
      ok: false,
      error: `SQL 转语义规约后端校验未通过，已阻止生成回写计划：\n${failures.slice(0, 20).map(row => `- [${row.code}] ${row.message}`).join('\n')}${failures.length > 20 ? `\n…另有 ${failures.length - 20} 项` : ''}`,
      failures,
    };
  }
  return { ok: true, validations, checked };
}
