/**
 * 新需求记录 / 提案 API 契约与 Markdown 条目映射单测。
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalRequirementFilePath } from '../src/common/requirement-submission/requirement-file-path';
import { buildRequirementModelFromLegacyMarkdown } from '../src/common/requirement-model/legacy-markdown-import';
import { parseRequirementDocumentItems } from '../src/common/requirement-submission/requirement-document-records';

const HOST = 'http://localhost:9393';
const PROBE_PATH = '/api/system/auth/info';

interface FetchCall { url: string; init: RequestInit }
let calls: FetchCall[] = [];
let responder: (url: string, init: RequestInit) => Promise<Response>;
let api: typeof import('../src/browser/dataforge/api/requirementRecords');
let workflow: typeof import('../src/browser/dataforge/requirement/requirement-record-submission');
let sharedWorkflow: typeof import('../src/common/requirement-submission/requirement-record-workflow');
let ApiError: new (message: string, code: number, data?: unknown) => Error & { code: number; data?: unknown };

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, statusText: 'OK' });
const env = <T>(data: T) => ({ code: 200, message: 'ok', data });
const apiCalls = () => calls.filter(call => !call.url.endsWith(PROBE_PATH));
const lastCall = () => apiCalls()[apiCalls().length - 1];
const bodyOf = (call: FetchCall) => JSON.parse(String(call.init.body)) as Record<string, unknown>;
/** 仅测试：显式旧稿导入器构造模型；生产 workflow 不解析 Markdown。 */
const modelOf = (document: string) => buildRequirementModelFromLegacyMarkdown(
  document,
  createHash('sha256').update(document).digest('hex'),
);

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, String(value)),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() { return storage.size; }
};

describe('requirementRecordsApi', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(async () => {
    storage.set('dataforge_api_host', HOST);
    storage.set('auth_token', 'tok-records');
    responder = async () => json(env(null));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith(PROBE_PATH)) return new Response(null, { status: 401 });
      return responder(url, init ?? {});
    }) as typeof fetch;
    (globalThis as Record<string, unknown>).window = {
      localStorage: localStorageStub,
      setTimeout,
      clearTimeout,
      location: { search: '' }
    };
    const apiModule = await import('../src/browser/dataforge/api/index');
    ApiError = apiModule.ApiError;
    api = await import('../src/browser/dataforge/api/requirementRecords');
    workflow = await import('../src/browser/dataforge/requirement/requirement-record-submission');
    sharedWorkflow = await import('../src/common/requirement-submission/requirement-record-workflow');
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  beforeEach(() => { calls = []; });

  test('filePath 含斜杠时通过 query/body 传递，不进入路径变量', async () => {
    responder = async () => json(env({ filePath: 'requirements/order-domain.md', reqVersion: 3 }));
    await api.requirementRecordsApi.detail('requirements/order-domain.md');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/requirements/records/detail?filePath=${encodeURIComponent('requirements/order-domain.md')}`);

    await api.requirementRecordsApi.validate('requirements/order-domain.md');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/requirements/records/validation`);
    assert.deepEqual(bodyOf(lastCall()), { filePath: 'requirements/order-domain.md' });

    await api.requirementRecordsApi.trace('requirements/order-domain.md', 3);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/requirements/records/trace?filePath=${encodeURIComponent('requirements/order-domain.md')}&reqVersion=3`);
  });

  test('保存/上线携带 expectedVersion，删除确认令牌原样回传', async () => {
    responder = async () => json(env({ filePath: 'requirements/a.md', reqVersion: 6 }));
    await api.requirementRecordsApi.saveDraft({
      filePath: 'requirements/a.md', reqContent: '# x', indicators: [], cleaningRules: null,
      qualityRules: [], acceptanceItems: null, deliveryObjects: null, expectedVersion: 5
    });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/requirements/records/drafts`);
    const save = bodyOf(lastCall());
    assert.equal(save.expectedVersion, 5);
    assert.deepEqual(save.indicators, []);
    assert.equal(save.cleaningRules, null);

    await api.requirementRecordsApi.publish({
      filePath: 'requirements/a.md', expectedVersion: 6, removalConfirmationToken: 'token-123'
    });
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/requirements/records/publish`);
    assert.deepEqual(bodyOf(lastCall()), {
      filePath: 'requirements/a.md', expectedVersion: 6, removalConfirmationToken: 'token-123'
    });
  });

  test('提案提交、批量审批与拒绝使用新路径和请求体', async () => {
    responder = async () => json(env([]));
    await api.requirementRecordsApi.submitProposals('requirements/a.md', 7);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/requirements/proposals/submit`);
    assert.deepEqual(bodyOf(lastCall()), { filePath: 'requirements/a.md', reqVersion: 7 });

    await api.requirementRecordsApi.pendingProposals(undefined, 100);
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/requirements/proposals/pending?limit=100`);

    await api.requirementRecordsApi.approveProposals([101, 102], '同意');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/requirements/proposals/approvals`);
    assert.deepEqual(bodyOf(lastCall()), { ids: [101, 102], note: '同意' });

    await api.requirementRecordsApi.rejectProposal(103, '口径不符');
    assert.equal(lastCall().url, `${HOST}/api/ontology/v2/requirements/proposals/103/reject`);
    assert.deepEqual(bodyOf(lastCall()), { note: '口径不符' });
  });

  test('409 业务错误保留 code，调用方据此停止覆盖', async () => {
    responder = async () => json({ code: 409, message: '草稿内容已被修改，请刷新后重试', data: null });
    await assert.rejects(
      () => api.requirementRecordsApi.publish({ filePath: 'requirements/a.md', expectedVersion: 2 }),
      (error: unknown) => error instanceof ApiError && error.code === 409 && /刷新/.test(error.message)
    );
  });

  test('Markdown 显式正式 assetId 保留；拟新增 ID 标记 proposed；临时编号被拦截', () => {
    const parsed = parseRequirementDocumentItems([
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID |',
      '| --- | --- | --- | --- | --- |',
      '| M-1 | 订单量 | COUNT(order_id) | dw.orders | metric:dw/order_count |',
      '| M-2 | 新指标 | COUNT(*) | dw.orders | metric:dw/new_metric（拟新增） |',
      '## 6. 数据清洗规则',
      '| 规则编码 | 阶段 | 动作 | 目标表 | 资产/提议 ID |',
      '| --- | --- | --- | --- | --- |',
      '| C-1 | normalize | trim | dw.orders |  |',
      '## 7. 数据质检规则',
      '| 规则编码 | 规则类型 | 目标 | 资产/提议 ID |',
      '| --- | --- | --- | --- |',
      '| Q-1 | NOT_NULL | dw.orders.order_id | quality:dw/q_not_null（拟新增） |'
    ].join('\n'));

    assert.equal(parsed.indicators[0].assetId, 'metric:dw/order_count');
    assert.equal(parsed.indicators[1].proposedId, 'metric:dw/new_metric');
    assert.equal(parsed.indicators[1].status, 'proposed');
    assert.equal(parsed.qualityRules[0].proposedId, 'quality:dw/q_not_null');
    assert.ok(parsed.issues.some(issue => issue.itemType === 'cleaningRules' && issue.itemRef === 'C-1'));
  });

  test('仅状态列 proposed 也生成提案绑定；resolved 生成正式 assetId；冲突报错', () => {
    const document = (rows: string[]) => [
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID | 状态 |',
      '| --- | --- | --- | --- | --- | --- |',
      ...rows
    ].join('\n');

    const proposed = parseRequirementDocumentItems(document([
      '| M-1 | 新指标 | COUNT(*) | dw.orders | metric:dw/new_one | proposed |'
    ]));
    assert.equal(proposed.issues.length, 0);
    assert.equal(proposed.indicators[0].proposedId, 'metric:dw/new_one');
    assert.equal(proposed.indicators[0].status, 'proposed');
    assert.equal('assetId' in proposed.indicators[0], false);

    const resolved = parseRequirementDocumentItems(document([
      '| M-2 | 已有指标 | COUNT(*) | dw.orders | metric:dw/existing | resolved |'
    ]));
    assert.equal(resolved.issues.length, 0);
    assert.equal(resolved.indicators[0].assetId, 'metric:dw/existing');
    assert.equal('proposedId' in resolved.indicators[0], false);
    assert.equal('status' in resolved.indicators[0], false);

    const conflict = parseRequirementDocumentItems(document([
      '| M-3 | 冲突指标 | COUNT(*) | dw.orders | metric:dw/conflict（拟新增） | resolved |'
    ]));
    assert.ok(conflict.issues.some(issue => issue.code === 'unparseable' && /冲突/.test(issue.message)));
  });

  test('右键流程保留已有验收/交付对象；零解析条目不继续保存或上线', async () => {
    const onlineRecord = {
      filePath: 'requirements/a.md', reqVersion: 4, reqStatus: 1,
      indicators: [{
        docRef: 'M-1', code: 'new_one', name: '新指标', caliber: 'COUNT(*)',
        source: { table: 'dw.orders', fields: [] }, timeBinding: {}, sourceOfTruth: 'req-doc@dsh',
        proposedId: 'metric:dw/new_one', status: 'proposed'
      }],
      cleaningRules: null, qualityRules: null,
      acceptanceItems: [{ id: 'A-1', assetId: 'acceptance:a/1' }],
      deliveryObjects: [{ proposedId: 'delivery:a/1' }]
    };
    let savedBody: Record<string, unknown> | null = null;
    responder = async (url) => {
      if (url.endsWith('/records/open')) return json(env({ record: onlineRecord, changed: false }));
      if (url.endsWith('/records/drafts')) {
        savedBody = bodyOf(lastCall());
        return json(env({ record: { ...onlineRecord, reqVersion: 5, reqStatus: 0 }, changed: true }));
      }
      if (url.endsWith('/records/validation')) return json(env({ passed: true, issues: [], reqVersion: 5 }));
      if (url.endsWith('/records/removal-impact')) return json(env({ removedCount: 0, assets: [], confirmationRequired: false }));
      if (url.endsWith('/records/publish')) return json(env({ ...onlineRecord, reqVersion: 6, reqStatus: 1 }));
      if (url.endsWith('/proposals/submit')) return json(env([]));
      return json(env(null));
    };

    const doc = [
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID | 状态 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| M-1 | 新指标 | COUNT(*) | dw.orders | metric:dw/new_one | proposed |'
    ].join('\n');
    const result = await workflow.submitRequirementRecordWorkflow({
      filePath: 'requirements/a.md', document: doc, requirementModel: modelOf(doc),
    });
    assert.equal(result.ok, true, result.message);
    assert.ok(savedBody);
    assert.deepEqual(savedBody!.acceptanceItems, onlineRecord.acceptanceItems);
    assert.deepEqual(savedBody!.deliveryObjects, onlineRecord.deliveryObjects);

    // 内容无变化时 /drafts 幂等返回已上线 V4，不得再调用 /publish。
    calls = [];
    responder = async (url) => {
      if (url.endsWith('/records/open')) return json(env({ record: onlineRecord, changed: false }));
      if (url.endsWith('/records/drafts')) return json(env({ record: onlineRecord, changed: false }));
      if (url.endsWith('/records/validation')) return json(env({ passed: true, issues: [], reqVersion: 4 }));
      if (url.endsWith('/records/removal-impact')) return json(env({ removedCount: 0, assets: [], confirmationRequired: false }));
      if (url.endsWith('/proposals/submit')) return json(env([]));
      return json(env(null));
    };
    const repeated = await workflow.submitRequirementRecordWorkflow({
      filePath: 'requirements/a.md', document: doc, requirementModel: modelOf(doc),
    });
    assert.equal(repeated.ok, true, repeated.message);
    assert.equal(apiCalls().some(call => call.url.endsWith('/records/publish')), false);

    calls = [];
    const emptyDocument = '# 没有可解析条目';
    const empty = await workflow.submitRequirementRecordWorkflow({
      filePath: 'requirements/a.md', document: emptyDocument, requirementModel: modelOf(emptyDocument),
    });
    assert.equal(empty.ok, false);
    assert.match(empty.message, /没有任何指标/);
    assert.equal(apiCalls().some(call => call.url.endsWith('/records/drafts')), false);
    assert.equal(apiCalls().some(call => call.url.endsWith('/records/publish')), false);
  });

  test('质检目标不能复用规则自身 ID；清洗版本 ID 被明确阻断；默认通道保留 proposed', () => {
    const qualityDoc = [
      '## 7. 数据质检规则',
      '| 规则编码 | 规则名称 | 规则类型 | 目标 | 资产/提议 ID | 状态 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| Q-1 | 非空检查 | NOT_NULL | dw.orders.order_id | quality:dw/q_new | proposed |'
    ].join('\n');
    const quality = parseRequirementDocumentItems(qualityDoc);
    assert.equal(quality.qualityRules[0].code, 'q_new');
    assert.equal(quality.qualityRules[0].proposedId, 'quality:dw/q_new');
    assert.deepEqual(quality.qualityRules[0].targets, [{ kind: 'SourceField', ref: 'dw.orders.order_id' }]);

    const cleaningDoc = [
      '## 6. 数据清洗规则',
      '| 规则编码 | 阶段 | 动作 | 目标表 | 资产/提议 ID | 状态 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| CLN_ORDERS_ID_001 | normalize | trim | dw.orders | cleaning:dw/rules/CLN_ORDERS_ID_001/v1 | proposed |'
    ].join('\n');
    const cleaning = parseRequirementDocumentItems(cleaningDoc);
    assert.equal(cleaning.cleaningRules[0].ruleCode, 'CLN_ORDERS_ID_001');
    assert.ok(cleaning.issues.some(issue => issue.code === 'unsupported-cleaning-version'));

    const defaultParsed = parseRequirementDocumentItems([
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID | 状态 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| M-1 | 新指标 | COUNT(*) | dw.orders | metric:dw/new_one | proposed |'
    ].join('\n'));
    assert.equal(defaultParsed.indicators.length, 1);
  });

  test('来源列中的上游 metric ID 不能冒充新指标自身 ID', () => {
    const parsed = parseRequirementDocumentItems([
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 来源资产 ID |',
      '| --- | --- | --- | --- | --- |',
      '| M-1 | 下游指标 | COUNT(*) | dw.orders | metric:dw/upstream_metric |'
    ].join('\n'));
    assert.ok(parsed.issues.some(issue => issue.code === 'missing-stable-id' && issue.itemType === 'indicators'));
    assert.equal('assetId' in parsed.indicators[0], false);
    // 上游 metric 不是字段关系，不得写入 source.assetIds/fromField。
    assert.deepEqual(parsed.indicators[0].sourceAssetIds, undefined);
  });

  test('来源 field ID 保留为 fromField 上游引用，但仍不能充当指标自身 ID', () => {
    const parsed = parseRequirementDocumentItems([
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 来源资产 ID |',
      '| --- | --- | --- | --- | --- |',
      '| M-1 | 新指标 | COUNT(*) | dw.orders | field:dw/orders/order_id |'
    ].join('\n'));
    assert.ok(parsed.issues.some(issue => issue.code === 'missing-stable-id'));
    assert.deepEqual(parsed.indicators[0].sourceAssetIds, ['field:dw/orders/order_id']);
    assert.equal('assetId' in parsed.indicators[0], false);
  });

  test('filePath 规范化拒绝绝对路径、盘符和越界 ..', () => {
    assert.equal(canonicalRequirementFilePath('docs\\requirements\\a.md'), 'docs/requirements/a.md');
    assert.equal(canonicalRequirementFilePath('./docs/../requirements/a.md'), 'requirements/a.md');
    assert.equal(canonicalRequirementFilePath('/tmp/requirements/a.md'), '');
    assert.equal(canonicalRequirementFilePath('C:/workspace/requirements/a.md'), '');
    assert.equal(canonicalRequirementFilePath('../outside/a.md'), '');
  });

  test('共享工作流：已有单类条目在 Markdown 缺失时停止保存，不清空该类', async () => {
    const record = {
      filePath: 'requirements/a.md', reqVersion: 4, reqStatus: 1,
      indicators: [], cleaningRules: [],
      qualityRules: [{ assetId: 'quality:dw/q_old', code: 'Q-OLD', status: 'resolved' }],
      acceptanceItems: null, deliveryObjects: null
    };
    const calls: string[] = [];
    const gateway = {
      open: async () => { calls.push('open'); return { record, changed: false }; },
      saveDraft: async () => { calls.push('drafts'); throw new Error('不应保存'); },
      validate: async () => { calls.push('validation'); throw new Error('不应校验'); },
      removalImpact: async () => { calls.push('impact'); throw new Error('不应检查'); },
      publish: async () => { calls.push('publish'); throw new Error('不应上线'); },
      submitProposals: async () => { calls.push('submit'); throw new Error('不应提交'); }
    };
    const doc = [
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID | 状态 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| M-1 | 新指标 | COUNT(*) | dw.orders | metric:dw/new_one | proposed |'
    ].join('\n');
    const result = await sharedWorkflow.submitRequirementRecordWorkflow({
      filePath: record.filePath, document: doc, requirementModel: modelOf(doc), gateway
    });
    assert.equal(result.ok, false);
    assert.deepEqual(calls, ['open']);
    assert.match(result.message, /需求记录已有 1 项（Q-OLD）/);
    assert.match(result.message, /尚未保存或上线/);
  });

  test('共享工作流：审批回绑后的同内容条目保持 resolved，不重复登记提案', async () => {
    const previousResolved = {
      docRef: 'M-1', code: 'new_one', name: '新指标', caliber: 'COUNT(*)',
      computation: { kind: 'agg', fn: 'COUNT', formula: 'COUNT(*)' },
      source: { table: 'dw.orders', fields: [], assetIds: [] },
      timeBinding: {}, sourceOfTruth: 'req-doc@dsh',
      assetId: 'metric:dw/new_one', assetVersion: 3, status: 'resolved'
    };
    const record = {
      filePath: 'requirements/a.md', reqVersion: 4, reqStatus: 1,
      indicators: [previousResolved], cleaningRules: null, qualityRules: null,
      acceptanceItems: null, deliveryObjects: null
    };
    let savedBody: Record<string, unknown> | null = null;
    const gateway = {
      open: async () => ({ record, changed: false }),
      saveDraft: async (payload: api.RequirementRecordPayload) => {
        savedBody = payload as unknown as Record<string, unknown>;
        return { record: { ...record, reqVersion: 5, reqStatus: 0 }, changed: true };
      },
      validate: async () => ({ filePath: record.filePath, reqVersion: 5, reqStatus: 0, passed: true, issues: [] }),
      removalImpact: async () => ({ removedCount: 0, assets: [], confirmationRequired: false }),
      publish: async () => ({ ...record, reqVersion: 6, reqStatus: 1 }),
      submitProposals: async () => []
    };
    const doc = [
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID | 状态 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| M-1 | 新指标 | COUNT(*) | dw.orders | metric:dw/new_one | proposed |'
    ].join('\n');
    const result = await sharedWorkflow.submitRequirementRecordWorkflow({
      filePath: record.filePath, document: doc, requirementModel: modelOf(doc), gateway
    });
    assert.equal(result.ok, true, result.message);
    const indicators = savedBody!.indicators as Array<Record<string, unknown>>;
    assert.equal(indicators[0].assetId, 'metric:dw/new_one');
    assert.equal(indicators[0].status, 'resolved');
    assert.equal('proposedId' in indicators[0], false);
    assert.match(result.warnings?.join('；') ?? '', /不重复登记提案/);
  });

  test('缺少自身 ID 在 open 前阻断，绝不先保存覆盖原绑定', async () => {
    let opens = 0;
    let saves = 0;
    const document = [
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 |',
      '| --- | --- | --- | --- |',
      '| M-1 | 新指标 | COUNT(*) | dw.orders |'
    ].join('\n');
    const result = await sharedWorkflow.submitRequirementRecordWorkflow({
      filePath: 'requirements/a.md',
      document,
      requirementModel: modelOf(document),
      gateway: {
        open: async () => { opens += 1; throw new Error('不应 open'); },
        saveDraft: async () => { saves += 1; throw new Error('不应保存'); },
        validate: async () => { throw new Error('不应校验'); },
        removalImpact: async () => { throw new Error('不应检查'); },
        publish: async () => { throw new Error('不应上线'); },
        submitProposals: async () => { throw new Error('不应提交'); }
      }
    });
    assert.equal(result.ok, false);
    assert.equal(opens, 0);
    assert.equal(saves, 0);
    assert.match(result.message, /缺少资产\/提议 ID/);
    assert.match(result.message, /尚未保存或上线/);
  });

  test('同一已有资产改口径时保留 assetId，并以同值 proposedId 提交更新提案', async () => {
    const previousResolved = {
      docRef: 'M-1', code: 'existing', name: '原指标', caliber: 'COUNT(*)',
      computation: { kind: 'agg', fn: 'COUNT', formula: 'COUNT(*)' },
      source: { table: 'dw.orders', fields: [], assetIds: [] },
      timeBinding: {}, sourceOfTruth: 'req-doc@dsh',
      assetId: 'metric:dw/existing', assetVersion: 3, status: 'resolved'
    };
    const record = {
      filePath: 'requirements/a.md', reqVersion: 4, reqStatus: 1,
      indicators: [previousResolved], cleaningRules: null, qualityRules: null,
      acceptanceItems: null, deliveryObjects: null
    };
    let savedBody: Record<string, unknown> | null = null;
    const gateway = {
      open: async () => ({ record, changed: false }),
      saveDraft: async (payload: api.RequirementRecordPayload) => {
        savedBody = payload as unknown as Record<string, unknown>;
        return { record: { ...record, reqVersion: 5, reqStatus: 0 }, changed: true };
      },
      validate: async () => ({ filePath: record.filePath, reqVersion: 5, reqStatus: 0, passed: true, issues: [] }),
      removalImpact: async () => ({ removedCount: 0, assets: [], confirmationRequired: false }),
      publish: async () => ({ ...record, reqVersion: 6, reqStatus: 1 }),
      submitProposals: async () => []
    };
    const result = await sharedWorkflow.submitRequirementRecordWorkflow({
      filePath: record.filePath,
      document: [
        '## 5. 指标定义',
        '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID | 状态 |',
        '| --- | --- | --- | --- | --- | --- |',
        '| M-1 | 原指标 | SUM(price) | dw.orders | metric:dw/existing | proposed |'
      ].join('\n'),
      requirementModel: modelOf([
        '## 5. 指标定义',
        '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID | 状态 |',
        '| --- | --- | --- | --- | --- | --- |',
        '| M-1 | 原指标 | SUM(price) | dw.orders | metric:dw/existing | proposed |'
      ].join('\n')),
      gateway
    });
    assert.equal(result.ok, true, result.message);
    const indicator = (savedBody!.indicators as Array<Record<string, unknown>>)[0];
    assert.equal(indicator.assetId, 'metric:dw/existing');
    assert.equal(indicator.proposedId, 'metric:dw/existing');
    assert.equal(indicator.status, 'proposed');
    assert.equal(indicator.caliber, 'SUM(price)');
  });

  test('共享工作流：本地阻断时不调用 validation，删除影响与 409 停止后续写入', async () => {
    const record = {
      filePath: 'requirements/a.md', reqVersion: 4, reqStatus: 0,
      indicators: [], cleaningRules: [], qualityRules: [], acceptanceItems: null, deliveryObjects: null
    };
    const calls: string[] = [];
    const gateway = {
      open: async () => { calls.push('open'); return { record, changed: false }; },
      saveDraft: async () => { calls.push('drafts'); return { record: { ...record, reqVersion: 5 }, changed: true }; },
      validate: async () => { calls.push('validation'); throw new Error('不应校验'); },
      removalImpact: async () => { calls.push('removal-impact'); throw new Error('不应检查删除'); },
      publish: async () => { calls.push('publish'); throw new Error('不应上线'); },
      submitProposals: async () => { calls.push('submit'); throw new Error('不应提交提案'); }
    };
    const doc = [
      '## 5. 指标定义',
      '| 指标编码 | 指标名称 | 计算口径 | 数据来源 |',
      '| --- | --- | --- | --- |',
      '| M-1 | 新指标 | COUNT(*) | dw.orders |'
    ].join('\n');
    const blocked = await sharedWorkflow.submitRequirementRecordWorkflow({
      filePath: record.filePath, document: doc, requirementModel: modelOf(doc), gateway
    });
    assert.equal(blocked.ok, false);
    assert.deepEqual(calls, []);
    assert.match(blocked.message, /缺少资产\/提议 ID/);

    calls.length = 0;
    const conflict = await sharedWorkflow.submitRequirementRecordWorkflow({
      filePath: record.filePath,
      document: [
        '## 5. 指标定义',
        '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID | 状态 |',
        '| --- | --- | --- | --- | --- | --- |',
        '| M-1 | 新指标 | COUNT(*) | dw.orders | metric:dw/new_one | proposed |'
      ].join('\n'),
      requirementModel: modelOf([
        '## 5. 指标定义',
        '| 指标编码 | 指标名称 | 计算口径 | 数据来源 | 资产/提议 ID | 状态 |',
        '| --- | --- | --- | --- | --- | --- |',
        '| M-1 | 新指标 | COUNT(*) | dw.orders | metric:dw/new_one | proposed |'
      ].join('\n')),
      gateway: {
        ...gateway,
        saveDraft: async () => {
          calls.push('drafts');
          const error = new Error('版本冲突') as Error & { code: number };
          error.code = 409;
          throw error;
        }
      },
      isConflict: error => (error as { code?: number }).code === 409
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.needsAttention, true);
    assert.deepEqual(calls, ['open', 'drafts']);
    assert.match(conflict.message, /停止自动覆盖/);
  });

  test('上线闸门要求同版校验、正文未变和删除影响确认', () => {
    const record = { filePath: 'requirements/a.md', reqVersion: 4, reqStatus: 0 } as api.RequirementRecord;
    const validation = {
      filePath: record.filePath, reqVersion: 4, reqStatus: 0, passed: true, issues: []
    } as api.RequirementValidation;
    const base = {
      record, content: '# doc', validation, validatedContent: '# doc', impact: null, removalAcknowledged: false
    };
    assert.equal(api.requirementPublishBlock(base), null);
    assert.match(api.requirementPublishBlock({ ...base, validatedContent: '# changed' }) ?? '', /当前草稿/);
    assert.match(api.requirementPublishBlock({ ...base, validation: { ...validation, reqVersion: 3 } }) ?? '', /当前草稿/);
    assert.match(api.requirementPublishBlock({ ...base, validation: { ...validation, passed: false } }) ?? '', /当前草稿/);
    const impact = {
      removedCount: 1, assets: [], confirmationRequired: true, confirmationToken: 'tok'
    } as api.RemovalImpact;
    assert.match(api.requirementPublishBlock({ ...base, impact }) ?? '', /删除影响/);
    assert.equal(api.requirementPublishBlock({ ...base, impact, removalAcknowledged: true }), null);
  });

  test('proposedItemCount 只统计 proposed/pending 状态', () => {
    const count = api.proposedItemCount({
      indicators: [{ status: 'proposed' }, { status: 'resolved' }, {}],
      cleaningRules: [{ status: 'approval-pending' }],
      qualityRules: null,
      acceptanceItems: [{ status: 'resolved' }]
    } as unknown as api.RequirementRecord);
    assert.equal(count, 2);
  });
});
