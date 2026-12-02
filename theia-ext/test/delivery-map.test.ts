import assert from 'node:assert';
import { describe, test } from 'node:test';
import {
  loadDeliveryMapView,
  resolveProcsDir,
  type DeliveryMapIo
} from '../src/browser/dataforge/services/delivery-map';

const PROJECT_ROOT = '/Users/tester/.dataforge/localhost_8082/warehouse/test_project';
const HOST_DIR = '/Users/tester/.dataforge/localhost_8082';
const PROCS = `${HOST_DIR}/procs`;
const PROCS_DIR = `${PROCS}/test_project`;
const RUN = `${PROCS_DIR}/runs/20261123T003236-99efcb`;
const HANDOFF = `${PROCS_DIR}/req-doc/handoff.json`;
const DOC_DIR = '销售渠道';
const DOC_PATH = `${PROJECT_ROOT}/requirement-docs/${DOC_DIR}/${DOC_DIR}_开发需求.md`;
const DELIVERY_MAP = `${RUN}/req-doc/outputs/domains/${DOC_DIR}/delivery-map.json`;

/** 用文件表构造只读 IO：listDir 从路径前缀推导目录项，readText 缺失返回 null。 */
function memoryIo(files: Record<string, string>): DeliveryMapIo {
  const paths = Object.keys(files);
  return {
    readText: async file => (file in files ? files[file] : null),
    listDir: async dir => {
      const prefix = `${dir.replace(/\/+$/, '')}/`;
      const names = new Set<string>();
      for (const file of paths) {
        if (!file.startsWith(prefix)) continue;
        names.add(file.slice(prefix.length).split('/')[0]);
      }
      return [...names].map(name => ({
        name,
        isDirectory: paths.some(file => file.startsWith(`${prefix}${name}/`))
      }));
    }
  };
}

function handoffV3Of(requirement: Record<string, unknown>): string {
  return JSON.stringify({
    version: 3,
    kit: 'req-doc',
    handoffId: 'HO-20261123-ab12',
    runId: '20261123T003236-99efcb',
    createdAt: '2026-11-23T05:30:12.848Z',
    status: 'final',
    forced: false,
    residualIssues: [],
    requirement: {
      specId: 'REQ-test-1',
      specVersion: 1,
      specPath: `${PROJECT_ROOT}/requirement-docs/${DOC_DIR}/requirement-spec.json`,
      specHash: 'sha256:spec',
      docPath: DOC_PATH,
      docHash: 'sha256:doc',
      ...requirement
    },
    binding: { publishVersionRef: 'run', contentHash: 'sha256:content', schemaRelease: 'v1.22', assetCount: 11 },
    coverage: {},
    proposals: [],
    readiness: { dwDev: 'ready', blockers: [], warnings: [] }
  });
}

function handoffV2Of(domains: unknown[], version = 2): string {
  return JSON.stringify({
    version,
    runId: '20261123T003236-99efcb',
    businessName: 'test_db 数据需求',
    docDir: 'requirement-docs',
    domainMapPath: `${RUN}/req-doc/outputs/domains.json`,
    deliveryPath: null,
    domains,
    finalizedAt: '2026-11-23T05:30:12.848Z'
  });
}

function mapOf(metrics: unknown[], tables: unknown[] = []): string {
  return JSON.stringify({ version: 3, businessName: 'test_db 数据需求', tables, metrics });
}

function metricOf(overrides: Record<string, unknown> = {}) {
  return {
    name: '渠道销售额',
    shortName: 'sales_amt',
    domainCode: 'sales',
    formula: '销售金额合计',
    unit: '元',
    timeField: '销售日期',
    ...overrides
  };
}

describe('交付映射查看器：handoff v3 单文档指针', () => {
  test('读取 requirement 的 deliveryMapPath 与 businessName，输出关键列', async () => {
    const files: Record<string, string> = {
      [`${PROCS_DIR}/index.json`]: JSON.stringify({ projectRoot: PROJECT_ROOT, projectCode: 'test_project' }),
      [HANDOFF]: handoffV3Of({
        businessName: '销售渠道',
        domainCodes: ['sales'],
        deliveryMapPath: DELIVERY_MAP
      }),
      [DELIVERY_MAP]: mapOf([metricOf()], [{ entityId: 't1' }, { entityId: 't2' }])
    };

    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io: memoryIo(files) });
    assert.equal(view.ok, true);
    assert.equal(view.runId, '20261123T003236-99efcb');
    assert.equal(view.businessName, '销售渠道');
    assert.equal(view.domains.length, 1);
    assert.equal(view.domains[0].name, '销售渠道');
    assert.equal(view.domains[0].code, 'sales');
    assert.equal(view.domains[0].dir, DOC_DIR);
    assert.equal(view.domains[0].tableCount, 2);
    assert.equal(view.domains[0].status, 'ok');
    assert.deepEqual(view.domains[0].metrics[0], {
      shortName: 'sales_amt',
      name: '渠道销售额',
      domainCode: 'sales',
      formula: '销售金额合计',
      unit: '元',
      timeField: '销售日期'
    });
  });

  test('v3 未登记 deliveryMapPath 时给出域级提示，不误报版本过旧', async () => {
    const io = memoryIo({ [HANDOFF]: handoffV3Of({ businessName: '销售渠道', deliveryMapPath: null }) });
    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, false);
    assert.equal(view.domains[0].status, 'missing');
    assert.match(view.domains[0].message ?? '', /deliveryMapPath 为空/);
    assert.doesNotMatch(view.message ?? '', /版本过旧/);
  });

  test('v3 映射文件缺失与空指标分别给出域级提示', async () => {
    const io = memoryIo({
      [HANDOFF]: handoffV3Of({ businessName: '销售渠道', deliveryMapPath: `${RUN}/missing.json` })
    });
    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, false);
    assert.equal(view.domains[0].status, 'missing');
    assert.match(view.domains[0].message ?? '', /交付映射文件缺失/);

    const emptyIo = memoryIo({
      [HANDOFF]: handoffV3Of({ businessName: '销售渠道', deliveryMapPath: DELIVERY_MAP }),
      [DELIVERY_MAP]: mapOf([])
    });
    const emptyView = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io: emptyIo });
    assert.equal(emptyView.domains[0].status, 'empty');
    assert.match(emptyView.domains[0].message ?? '', /没有指标口径/);
  });
});

describe('交付映射查看器：兼容旧 v2 按域指针', () => {
  test('v2 handoff 仍按 domains[].deliveryPath 读取', async () => {
    const files: Record<string, string> = {
      [HANDOFF]: handoffV2Of([
        {
          name: '销售渠道',
          code: 'domain1',
          dir: `requirement-docs/${DOC_DIR}`,
          deliveryPath: DELIVERY_MAP,
          tableCount: 11
        }
      ]),
      [DELIVERY_MAP]: mapOf([metricOf()])
    };

    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io: memoryIo(files) });
    assert.equal(view.ok, true);
    assert.equal(view.businessName, 'test_db 数据需求');
    assert.equal(view.domains[0].dir, `requirement-docs/${DOC_DIR}`);
    assert.equal(view.domains[0].tableCount, 11);
    assert.equal(view.domains[0].metrics[0].shortName, 'sales_amt');
  });

  test('v2 handoff 没有域时提示为空', async () => {
    const io = memoryIo({ [HANDOFF]: handoffV2Of([]) });
    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, false);
    assert.match(view.message ?? '', /未登记任何主题域/);
  });

  test('v1 版本过旧时拒绝解析并说明原因', async () => {
    const io = memoryIo({ [HANDOFF]: handoffV2Of([{ name: '销售渠道' }], 1) });
    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, false);
    assert.match(view.message ?? '', /版本过旧/);
  });
});

describe('交付映射查看器：路径定位与缺失提示', () => {
  test('没有 handoff.json 时给出明确提示，而不是空白列表', async () => {
    const io = memoryIo({
      [`${PROCS_DIR}/index.json`]: JSON.stringify({ projectRoot: PROJECT_ROOT })
    });
    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, false);
    assert.match(view.message ?? '', /未找到 req-doc\/handoff\.json/);
    assert.equal(view.domains.length, 0);
  });

  test('目录名带哈希后缀时按 index.json 的 projectRoot 定位', async () => {
    const hashed = `${PROCS}/test_project-ab12cd`;
    const files: Record<string, string> = {
      [`${PROCS}/test_project/index.json`]: JSON.stringify({ projectRoot: '/Users/tester/other/test_project' }),
      [`${hashed}/index.json`]: JSON.stringify({ projectRoot: PROJECT_ROOT }),
      [`${hashed}/req-doc/handoff.json`]: handoffV2Of([
        {
          name: '销售渠道',
          code: 'domain1',
          deliveryPath: `${hashed}/runs/r1/delivery-map.json`
        }
      ]),
      [`${hashed}/runs/r1/delivery-map.json`]: mapOf([metricOf({ formula: '合计' })])
    };
    const io = memoryIo(files);
    assert.equal(await resolveProcsDir(PROJECT_ROOT, 'test_project', io), hashed);

    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, true);
    assert.equal(view.domains[0].metrics[0].shortName, 'sales_amt');
  });
});
