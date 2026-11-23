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

function handoffOf(domains: unknown[], version = 2): string {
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

function mapOf(metrics: unknown[]): string {
  return JSON.stringify({ version: 1, businessName: 'test_db 数据需求', metrics });
}

describe('交付映射查看器：handoff v2 按域指针', () => {
  test('读取真实结构的 handoff 与各域映射，输出关键列', async () => {
    const files: Record<string, string> = {
      [`${PROCS_DIR}/index.json`]: JSON.stringify({ projectRoot: PROJECT_ROOT, projectCode: 'test_project' }),
      [HANDOFF]: handoffOf([
        {
          name: '销售渠道',
          code: 'domain1',
          dir: 'requirement-docs/销售渠道',
          deliveryPath: `${RUN}/req-doc/outputs/domains/销售渠道/delivery-map.json`,
          tableCount: 11
        },
        {
          name: '其他数据',
          code: 'domain4',
          dir: 'requirement-docs/其他数据',
          deliveryPath: null,
          tableCount: 4,
          mergedFrom: ['时间与日历']
        }
      ]),
      [`${RUN}/req-doc/outputs/domains/销售渠道/delivery-map.json`]: mapOf([
        {
          name: '渠道销售额',
          shortName: 'sales_amt',
          domainCode: 'sales',
          formula: '销售金额合计',
          unit: '元',
          timeField: '销售日期'
        }
      ])
    };

    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io: memoryIo(files) });
    assert.equal(view.ok, true);
    assert.equal(view.runId, '20261123T003236-99efcb');
    assert.equal(view.businessName, 'test_db 数据需求');
    assert.equal(view.domains.length, 2);

    assert.equal(view.domains[0].name, '销售渠道');
    assert.equal(view.domains[0].status, 'ok');
    assert.deepEqual(view.domains[0].metrics[0], {
      shortName: 'sales_amt',
      name: '渠道销售额',
      domainCode: 'sales',
      formula: '销售金额合计',
      unit: '元',
      timeField: '销售日期'
    });

    assert.equal(view.domains[1].status, 'missing');
    assert.match(view.domains[1].message ?? '', /没有生成交付映射/);
  });

  test('没有 handoff.json 时给出明确提示，而不是空白列表', async () => {
    const io = memoryIo({
      [`${PROCS_DIR}/index.json`]: JSON.stringify({ projectRoot: PROJECT_ROOT })
    });
    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, false);
    assert.match(view.message ?? '', /未找到 req-doc\/handoff\.json/);
    assert.equal(view.domains.length, 0);
  });

  test('handoff 没有域时提示为空', async () => {
    const io = memoryIo({ [HANDOFF]: handoffOf([]) });
    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, false);
    assert.match(view.message ?? '', /未登记任何主题域/);
  });

  test('版本过旧时拒绝解析并说明原因', async () => {
    const io = memoryIo({ [HANDOFF]: handoffOf([{ name: '销售渠道' }], 1) });
    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, false);
    assert.match(view.message ?? '', /handoff\.json v2/);
  });

  test('映射文件缺失与空指标分别给出域级提示', async () => {
    const io = memoryIo({
      [HANDOFF]: handoffOf([
        { name: '销售渠道', code: 'domain1', deliveryPath: `${RUN}/missing.json` },
        { name: '客户与会员', code: 'domain2', deliveryPath: `${RUN}/empty.json` }
      ]),
      [`${RUN}/empty.json`]: mapOf([])
    });
    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, false);
    assert.equal(view.domains[0].status, 'missing');
    assert.match(view.domains[0].message ?? '', /交付映射文件缺失/);
    assert.equal(view.domains[1].status, 'empty');
    assert.match(view.domains[1].message ?? '', /没有指标口径/);
  });

  test('目录名带哈希后缀时按 index.json 的 projectRoot 定位', async () => {
    const hashed = `${PROCS}/test_project-ab12cd`;
    const files: Record<string, string> = {
      [`${PROCS}/test_project/index.json`]: JSON.stringify({ projectRoot: '/Users/tester/other/test_project' }),
      [`${hashed}/index.json`]: JSON.stringify({ projectRoot: PROJECT_ROOT }),
      [`${hashed}/req-doc/handoff.json`]: handoffOf([
        {
          name: '销售渠道',
          code: 'domain1',
          deliveryPath: `${hashed}/runs/r1/delivery-map.json`
        }
      ]),
      [`${hashed}/runs/r1/delivery-map.json`]: mapOf([
        { name: '渠道销售额', shortName: 'sales_amt', domainCode: 'sales', formula: '合计', unit: '元', timeField: '日期' }
      ])
    };
    const io = memoryIo(files);
    assert.equal(await resolveProcsDir(PROJECT_ROOT, 'test_project', io), hashed);

    const view = await loadDeliveryMapView({ projectRoot: PROJECT_ROOT, projectCode: 'test_project', io });
    assert.equal(view.ok, true);
    assert.equal(view.domains[0].metrics[0].shortName, 'sales_amt');
  });
});
