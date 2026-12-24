/**
 * 表名规范解析（tableConvention）单测。
 *
 * 口径必须与后端 com.bigdata.common.metadata.TableNameConventionParser 完全一致
 * （资产管理三类语义规约资产页签的「按域划分」与资产概况 byDomain 共用这一域来源）：
 * - 表名 `{分层}_{业务域}_{维度}_{指标主题}_{周期}`；
 * - 分层集合 {ods,dwd,dws,ads,dim,dqc,tmp}，周期集合 {d,h,w,m,y,r,f}；
 * - 域正则 ^[a-z][a-z0-9]{1,31}$；
 * - 分组场景只看 domainCode 非空（parsed 与否不影响归属域）。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  layerLabel,
  parseTableName,
  refreshCycleLabel,
  unparsedTableName
} from '../src/browser/dataforge/utils/tableConvention';

describe('表名规范解析', () => {
  test('标准规范名：分层_域_实体_周期', () => {
    const parsed = parseTableName('dwd_sales_order_d');
    assert.deepEqual(parsed, {
      layerCode: 'dwd',
      domainCode: 'sales',
      entityDesc: 'order',
      refreshCycle: 'd',
      parsed: true
    });
  });

  test('多段实体描述保留下划线', () => {
    const parsed = parseTableName('dws_payment_refund_rate_d');
    assert.equal(parsed.layerCode, 'dws');
    assert.equal(parsed.domainCode, 'payment');
    assert.equal(parsed.entityDesc, 'refund_rate');
    assert.equal(parsed.refreshCycle, 'd');
    assert.equal(parsed.parsed, true);
  });

  test('维度段与指标主题段：dws_olist_cust_region_order_delivery_review_d', () => {
    const parsed = parseTableName('dws_olist_cust_region_order_delivery_review_d');
    assert.equal(parsed.layerCode, 'dws');
    assert.equal(parsed.domainCode, 'olist');
    assert.equal(parsed.entityDesc, 'cust_region_order_delivery_review');
    assert.equal(parsed.refreshCycle, 'd');
    assert.equal(parsed.parsed, true);
  });

  test('大小写与首尾空白归一', () => {
    const parsed = parseTableName('  ODS_Order_Trade_D ');
    assert.equal(parsed.layerCode, 'ods');
    assert.equal(parsed.domainCode, 'order');
    assert.equal(parsed.refreshCycle, 'd');
  });

  test('无周期后缀也归域（分组口径不看 parsed）', () => {
    const parsed = parseTableName('dwd_sales_order');
    assert.equal(parsed.domainCode, 'sales');
    assert.equal(parsed.refreshCycle, null);
    assert.equal(parsed.parsed, false);
  });

  test('周期后缀误判保护：末段不是周期集合成员时不剥离', () => {
    // 「detail」不是周期码，不能被误剥，域是 sales 而非 tail。
    const parsed = parseTableName('dwd_sales_detail');
    assert.equal(parsed.domainCode, 'sales');
    assert.equal(parsed.entityDesc, 'detail');
    assert.equal(parsed.refreshCycle, null);
  });

  test('第 2 段不满足域正则时整体视为实体描述', () => {
    // 「2c」以数字开头，域正则不命中 → 不造域，防伪域兜底。
    const parsed = parseTableName('dwd_2c_user_d');
    assert.equal(parsed.domainCode, null);
    assert.equal(parsed.entityDesc, '2c_user');
    assert.equal(parsed.parsed, false);
  });

  test('首段非规范分层：域仍按第 2 段识别', () => {
    // 与后端一致：layer 不命中只影响 layerCode，第 2 段命中域正则仍算业务域。
    const parsed = parseTableName('mid_trade_pay_d');
    assert.equal(parsed.layerCode, null);
    assert.equal(parsed.domainCode, 'trade');
  });

  test('只有两段：只有实体描述，无域', () => {
    const parsed = parseTableName('dim_date');
    assert.equal(parsed.layerCode, 'dim');
    assert.equal(parsed.domainCode, null);
    assert.equal(parsed.entityDesc, 'date');
  });

  test('单段名：全空', () => {
    assert.deepEqual(parseTableName('orders'), unparsedTableName());
  });

  test('db.table 形态取表名段', () => {
    const parsed = parseTableName('dw.dwd_sales_order_d');
    assert.equal(parsed.domainCode, 'sales');
    assert.equal(parsed.layerCode, 'dwd');
  });

  test('表资产 id 形态取末段', () => {
    const parsed = parseTableName('table:cluster/catalog/dw/dwd_sales_order_d');
    assert.equal(parsed.domainCode, 'sales');
    assert.equal(parsed.entityDesc, 'order');
    assert.equal(parsed.refreshCycle, 'd');
  });

  test('空入参', () => {
    assert.deepEqual(parseTableName(null), unparsedTableName());
    assert.deepEqual(parseTableName(''), unparsedTableName());
    assert.deepEqual(parseTableName('   '), unparsedTableName());
  });

  test('分层与周期中文标签', () => {
    assert.equal(layerLabel('ods'), '贴源层');
    assert.equal(layerLabel('dwd'), '明细层');
    assert.equal(layerLabel('tmp'), '临时层');
    assert.equal(layerLabel('unknown'), 'unknown');
    assert.equal(layerLabel(null), '');
    assert.equal(refreshCycleLabel('d'), '日');
    assert.equal(refreshCycleLabel('r'), '实时');
    assert.equal(refreshCycleLabel('f'), '全量');
    assert.equal(refreshCycleLabel('x'), 'x');
    assert.equal(refreshCycleLabel(null), '');
  });
});
