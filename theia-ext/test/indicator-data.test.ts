/**
 * 指标模块数据获取/转换单测。
 *
 * 覆盖：
 * - 列表请求参数拼装（只带有效筛选值）
 * - 分页响应归一化（后端返回 null/空集合时不填充示例数据）
 * - 主题域提取（去重、排序、忽略空值）
 * - 刷新策略文案（无配置显示 '-'）
 * - 回归：mock-data 不再导出示例项目/目录树
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    buildIndicatorListQuery,
    extractTopics,
    formatRefreshText,
    normalizeIndicatorPage
} from '../src/browser/dataforge/utils/indicatorData';
import type { IndicatorVO } from '../src/browser/dataforge/api/indicator';
import * as mockData from '../src/browser/mock-data';

function indicator(patch: Partial<IndicatorVO> = {}): IndicatorVO {
    return {
        id: 1,
        projectCode: 'test_project',
        topic: '交易域',
        name: 'GMV',
        code: 'gmv_total',
        businessDefinition: '',
        calcExpr: '',
        defaultFilter: '',
        alertConfig: '',
        businessOwner: '',
        techOwner: '',
        refreshInterval: 1,
        refreshUnit: 'day',
        refreshDesc: 'T+1',
        visibility: 'public',
        createdAt: '2026-11-17T00:00:00',
        updatedAt: '2026-11-17T00:00:00',
        ...patch
    };
}

describe('buildIndicatorListQuery', () => {
    test('分页参数转字符串且只带有效筛选值', () => {
        assert.deepEqual(
            buildIndicatorListQuery({ current: 2, size: 15, projectCode: '', topic: '', keyword: '' }),
            { current: '2', size: '15' }
        );
    });

    test('全部筛选值都设置时原样带上', () => {
        assert.deepEqual(
            buildIndicatorListQuery({ current: 1, size: 15, projectCode: 'test_project', topic: '交易域', keyword: 'gmv' }),
            { current: '1', size: '15', projectCode: 'test_project', topic: '交易域', keyword: 'gmv' }
        );
    });
});

describe('normalizeIndicatorPage', () => {
    test('后端 data 为 null 时按空数据返回，不构造示例记录', () => {
        assert.deepEqual(normalizeIndicatorPage(null), { records: [], total: 0 });
        assert.deepEqual(normalizeIndicatorPage(undefined), { records: [], total: 0 });
    });

    test('后端返回空集合时保持为空', () => {
        const page = normalizeIndicatorPage({ records: [], total: 0, size: 15, current: 1, pages: 0 });
        assert.deepEqual(page, { records: [], total: 0 });
    });

    test('缺少 total 时以记录条数作为总量（仅归一，不填充数据）', () => {
        const records = [indicator(), indicator({ id: 2, name: '退货单量' })];
        const page = normalizeIndicatorPage({ records } as never);
        assert.equal(page.total, 2);
        assert.equal(page.records.length, 2);
        assert.equal(page.records[1].name, '退货单量');
    });

    test('records 非数组时按空数组处理', () => {
        const page = normalizeIndicatorPage({ records: null, total: 5 } as never);
        assert.deepEqual(page.records, []);
        assert.equal(page.total, 5);
    });
});

describe('extractTopics', () => {
    test('去重并排序，忽略空主题域', () => {
        const topics = extractTopics([
            indicator({ topic: '用户域' }),
            indicator({ topic: '交易域' }),
            indicator({ topic: '用户域' }),
            indicator({ topic: '' })
        ]);
        assert.deepEqual(topics, ['交易域', '用户域']);
    });

    test('空集合返回空数组', () => {
        assert.deepEqual(extractTopics([]), []);
        assert.deepEqual(extractTopics(null), []);
    });
});

describe('formatRefreshText', () => {
    test('间隔 + 单位 + 描述', () => {
        assert.equal(formatRefreshText({ refreshInterval: 1, refreshUnit: 'day', refreshDesc: 'T+1' }), '1 day (T+1)');
    });

    test('无间隔按无配置显示，不编造默认周期', () => {
        assert.equal(formatRefreshText({ refreshInterval: 0, refreshUnit: 'day', refreshDesc: '' }), '-');
        assert.equal(formatRefreshText({ refreshInterval: null, refreshUnit: '', refreshDesc: '' }), '-');
    });
});

describe('mock 清理回归', () => {
    test('mock-data 不再导出示例项目与模拟目录树', () => {
        assert.equal('PROJECTS' in mockData, false);
        assert.equal('buildFileTree' in mockData, false);
        assert.equal('MockFileNode' in mockData, false);
    });
});
