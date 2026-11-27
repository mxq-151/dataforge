/**
 * 业务过程编辑弹窗「术语锚点 / 参与域 / 产出指标」下拉多选的纯逻辑单测。
 *
 * 覆盖：术语锚点候选映射（retired 过滤 + label 形态）、参与域候选映射（label 含名称与编码）、
 * 产出指标候选映射（entityId + 显示名/表名组合）、下拉候选排除已选值、已选标签不在候选中时回退原始码。
 * 组件文件经业务 api 间接依赖 window.localStorage / fetch，导入前先打桩（与 business-model-api.test.ts 同款）。
 */
import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

const HOST = 'http://localhost:9393';
const PROBE_PATH = '/api/system/auth/info';

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, String(value));
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => storage.clear(),
  key: (index: number) => Array.from(storage.keys())[index] ?? null,
  get length() {
    return storage.size;
  }
};

let toAnchorOptions: (terms: { termCode: string; canonicalName: string; status: string }[]) => { value: string; label: string }[];
let toParticipatesDomainOptions: (domains: { domainCode: string; name: string; status: string }[]) => { value: string; label: string }[];
let toMetricOptions: (
  targets: { entityId: string; displayName: string; tableName?: string | null }[]
) => { value: string; label: string }[];
let availableDropdownOptions: (options: { value: string; label: string }[], selected: string[]) => { value: string; label: string }[];
let dropdownChipLabel: (options: { value: string; label: string }[], value: string) => string;

describe('业务过程编辑弹窗 · 术语锚点/参与域下拉', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(async () => {
    storage.set('dataforge_api_host', HOST);
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.endsWith(PROBE_PATH)) {
        return new Response(null, { status: 401, statusText: 'Unauthorized' });
      }
      return new Response(JSON.stringify({ code: 200, message: 'ok', data: null }), { status: 200, statusText: 'OK' });
    }) as typeof fetch;
    (globalThis as Record<string, unknown>).window = {
      localStorage: localStorageStub,
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      location: { search: '' }
    };

    const panel = await import('../src/browser/dataforge/views/knowledge-base/BusinessModelPanel');
    toAnchorOptions = panel.toAnchorOptions;
    toParticipatesDomainOptions = panel.toParticipatesDomainOptions;
    toMetricOptions = panel.toMetricOptions;
    availableDropdownOptions = panel.availableDropdownOptions;
    dropdownChipLabel = panel.dropdownChipLabel;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  describe('toAnchorOptions（术语锚点候选）', () => {
    test('value 取 termCode，label 为「规范名称（编码）」', () => {
      const options = toAnchorOptions([{ termCode: 'high_credit_customer', canonicalName: '高信用客户', status: 'active' }]);
      assert.deepEqual(options, [{ value: 'high_credit_customer', label: '高信用客户（high_credit_customer）' }]);
    });

    test('retired 术语不进候选，其余状态照常保留', () => {
      const options = toAnchorOptions([
        { termCode: 't_active', canonicalName: '生效术语', status: 'active' },
        { termCode: 't_retired', canonicalName: '退役术语', status: 'retired' },
        { termCode: 't_draft', canonicalName: '草稿术语', status: 'draft' }
      ]);
      assert.deepEqual(
        options.map(option => option.value),
        ['t_active', 't_draft']
      );
    });

    test('空术语列表返回空候选', () => {
      assert.deepEqual(toAnchorOptions([]), []);
    });
  });

  describe('toParticipatesDomainOptions（参与域候选）', () => {
    test('value 取 domainCode，label 为「名称（编码）」', () => {
      const options = toParticipatesDomainOptions([{ domainCode: 'customer', name: '客户域', status: 'active' }]);
      assert.deepEqual(options, [{ value: 'customer', label: '客户域（customer）' }]);
    });

    test('名称为空时 label 回退为编码本身', () => {
      const options = toParticipatesDomainOptions([{ domainCode: 'risk', name: '', status: 'draft' }]);
      assert.deepEqual(options, [{ value: 'risk', label: 'risk' }]);
    });
  });

  describe('toMetricOptions（产出指标候选）', () => {
    test('value 取 entityId，有表名时 label 为「显示名 · 表名」', () => {
      const options = toMetricOptions([{ entityId: 'metric:ad_ctr', displayName: '广告点击率', tableName: 'ad_events' }]);
      assert.deepEqual(options, [{ value: 'metric:ad_ctr', label: '广告点击率 · ad_events' }]);
    });

    test('无表名时 label 为显示名本身', () => {
      const options = toMetricOptions([{ entityId: 'metric:x', displayName: '某指标', tableName: null }]);
      assert.deepEqual(options, [{ value: 'metric:x', label: '某指标' }]);
    });

    test('显示名为空时 label 回退 entityId', () => {
      const options = toMetricOptions([{ entityId: 'metric:raw', displayName: '', tableName: undefined }]);
      assert.deepEqual(options, [{ value: 'metric:raw', label: 'metric:raw' }]);
    });

    test('空目标列表返回空候选', () => {
      assert.deepEqual(toMetricOptions([]), []);
    });
  });

  describe('availableDropdownOptions（下拉候选排除已选）', () => {
    const options = [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
      { value: 'c', label: 'C' }
    ];

    test('已选值不再出现在下拉候选中，顺序保持', () => {
      assert.deepEqual(availableDropdownOptions(options, ['b']), [
        { value: 'a', label: 'A' },
        { value: 'c', label: 'C' }
      ]);
    });

    test('全部选完返回空候选（下拉禁用态）', () => {
      assert.deepEqual(availableDropdownOptions(options, ['a', 'b', 'c']), []);
    });

    test('未选任何值时候选原样返回', () => {
      assert.deepEqual(availableDropdownOptions(options, []), options);
    });

    test('候选里不存在的已选值不影响其余候选', () => {
      assert.deepEqual(availableDropdownOptions(options, ['ghost']), options);
    });
  });

  describe('dropdownChipLabel（已选标签回退）', () => {
    const options = [{ value: 'a', label: '甲（a）' }];

    test('候选能匹配到就用候选标签', () => {
      assert.equal(dropdownChipLabel(options, 'a'), '甲（a）');
    });

    test('存量值不在候选中时回退原始码', () => {
      assert.equal(dropdownChipLabel(options, 'legacy_code'), 'legacy_code');
    });
  });
});
