/**
 * 第 5～8 章字段字典的唯一来源。
 *
 * 别名顺序按“精确语义优先、兼容旧名其次”排列；调用方不得再各自维护一份。
 * 后端 ModelSpec 的实体/关系字段不属于这里。
 */
import type { FieldDefinition, DocItemKind } from './types';

export interface DocFieldDefinition extends FieldDefinition {
  kind: DocItemKind;
}

const field = (
  kind: DocItemKind,
  key: string,
  label: string,
  aliases: string[],
  role: FieldDefinition['role'] = 'other',
  requiredInDefinition = false,
): DocFieldDefinition => ({
  kind,
  key,
  label,
  aliases,
  role,
  requiredInDefinition,
});

const METRIC = 'metric' as const;
const CLEANING = 'cleaning' as const;
const QUALITY = 'quality' as const;
const DESIGN = 'design' as const;

export const DOC_FIELDS: DocFieldDefinition[] = [
  // 第 5 章：13 项定义字段。
  field(METRIC, 'code', '指标编码', ['指标编码', '编码'], 'code', true),
  field(METRIC, 'name', '指标名称', ['指标名称', '名称'], 'name', true),
  field(METRIC, 'meaning', '业务含义', ['业务含义', '业务定义'], 'other', true),
  field(METRIC, 'domain', '所属业务域', ['所属业务域', '业务域'], 'other', true),
  field(METRIC, 'caliber', '计算口径', ['计算口径', '业务口径', '口径'], 'expression', true),
  field(METRIC, 'expression', '计算表达式', ['计算方式', '聚合方式', 'expression'], 'expression'),
  field(METRIC, 'grain', '统计粒度', ['统计粒度', '粒度'], 'other', true),
  field(METRIC, 'time', '时间维度', ['时间维度', '时间字段', '时间口径'], 'other', true),
  field(METRIC, 'drill', '可下钻维度', ['可下钻维度', '下钻维度', '分析维度'], 'other', true),
  field(METRIC, 'filter', '过滤条件', ['过滤条件', '过滤'], 'expression', true),
  field(METRIC, 'source', '数据来源', ['数据来源', '来源表', '来源', '数据来源与更新'], 'sourceTable', true),
  field(METRIC, 'unit', '单位', ['单位'], 'other', true),
  field(METRIC, 'precision', '精度', ['精度/格式', '精度', '格式'], 'other', true),
  field(METRIC, 'owner', '负责人', ['负责人'], 'other', true),
  field(METRIC, 'assetId', '资产 ID', ['资产/提议 ID', '资产/提议ID', '资产 ID', '资产ID', 'assetId'], 'other'),
  field(METRIC, 'proposedId', 'proposedId', ['proposedId', '提议 ID', '提议ID'], 'other'),
  field(METRIC, 'status', '状态', ['状态', '条目状态', '处理状态'], 'other'),
  field(METRIC, 'sourceAssetId', '来源资产 ID', ['来源资产 ID', '来源资产ID', 'sourceAssetId', 'sourceAssetIds'], 'other'),
  field(METRIC, 'refresh', '更新频率', ['更新频率', '刷新频率', 'refresh'], 'other'),
  field(METRIC, 'additivity', '可加性', ['可加性', '加法性', 'additivity'], 'other'),

  // 第 6 章：目标是规则作用对象；来源表与目标表必须分开。
  field(CLEANING, 'code', '规则编码', ['清洗规则编码', '规则编码', '编码'], 'code', true),
  field(CLEANING, 'name', '规则名称', ['规则名称', '名称'], 'name'),
  field(CLEANING, 'meaning', '业务含义', ['业务含义', '业务定义', '业务说明', '说明', '描述'], 'other'),
  field(CLEANING, 'phase', '阶段', ['阶段', '执行时机'], 'other', true),
  field(CLEANING, 'action', '动作', ['动作'], 'other', true),
  field(CLEANING, 'sourceTable', '来源表', ['来源表', '数据来源表', '数据来源', '来源', '源表', 'sourceTable', 'source'], 'sourceTable'),
  field(CLEANING, 'targetTable', '目标表', ['目标表', '输出表', 'targetTable'], 'targetTable'),
  field(CLEANING, 'sourceFields', '来源字段', ['来源字段', '源字段', 'sourceFields'], 'sourceField'),
  field(CLEANING, 'targetFields', '目标字段', ['目标字段', '落库字段', 'targetFields'], 'targetField'),
  field(CLEANING, 'target', '目标', ['目标', '作用目标', '检查对象', '清洗对象'], 'target', true),
  field(CLEANING, 'expression', '规则表达式', ['规则表达式', '清洗逻辑', '表达式', '清洗规则说明'], 'expression', true),
  field(CLEANING, 'exception', '异常处理', ['异常处理', '异常策略', '失败处置'], 'other', true),
  field(CLEANING, 'priority', '优先级', ['优先级'], 'other', true),
  field(CLEANING, 'version', '生效版本', ['生效版本', '规则版本', '版本'], 'other', true),
  field(CLEANING, 'rulesetCode', 'rulesetCode', ['rulesetCode', '规则集编码', '规则集'], 'other'),
  field(CLEANING, 'cleaningVersion', 'cleaningVersion', ['cleaningVersion', '清洗版本'], 'other'),
  field(CLEANING, 'assetId', '资产 ID', ['资产/提议 ID', '资产/提议ID', '资产 ID', '资产ID', 'assetId'], 'other'),
  field(CLEANING, 'proposedId', 'proposedId', ['proposedId', '提议 ID', '提议ID'], 'other'),
  field(CLEANING, 'status', '状态', ['状态', '条目状态', '处理状态'], 'other'),
  field(CLEANING, 'targetLevel', '目标层级', ['目标层级', '目标级别', 'targetLevel'], 'other'),
  field(CLEANING, 'params', 'params', ['参数', 'params'], 'other'),
  field(CLEANING, 'scope', '范围', ['范围', '作用范围', 'scope'], 'other'),
  field(CLEANING, 'idempotency', '幂等性', ['幂等性', '幂等', 'idempotency'], 'other'),
  field(CLEANING, 'materialization', '物化方式', ['物化方式', '物化', 'materialization'], 'other'),
  field(CLEANING, 'targetAssetId', '目标资产 ID', ['目标资产 ID', '目标资产ID', 'targetAssetId', 'targetAssetIds'], 'other'),

  // 第 7 章：核心字段必填，处理方式/负责人保留建议项语义。
  field(QUALITY, 'code', '规则编码', ['质检规则编码', '质量规则编码', '规则编码', '编码'], 'code', true),
  field(QUALITY, 'name', '规则名称', ['规则名称', '名称'], 'name'),
  field(QUALITY, 'meaning', '业务含义', ['业务含义', '业务定义', '检查目的', '说明', '描述'], 'other'),
  field(QUALITY, 'type', '规则类型', ['规则类型', '类型', '检查方式'], 'other', true),
  field(QUALITY, 'target', '目标', ['目标', '质检目标', '作用目标', '检查对象', '质检对象'], 'target', true),
  field(QUALITY, 'severity', '严重级别', ['严重级别', '级别'], 'other', true),
  field(QUALITY, 'expression', '规则表达式', ['规则表达式', '检查规则', '表达式', '检查说明'], 'expression', true),
  field(QUALITY, 'handling', '处理方式', ['处理方式', '处置方式'], 'other'),
  field(QUALITY, 'owner', '负责人', ['负责人'], 'other'),
  field(QUALITY, 'assetId', '资产 ID', ['资产/提议 ID', '资产/提议ID', '资产 ID', '资产ID', 'assetId'], 'other'),
  field(QUALITY, 'proposedId', 'proposedId', ['proposedId', '提议 ID', '提议ID'], 'other'),
  field(QUALITY, 'status', '状态', ['状态', '条目状态', '处理状态'], 'other'),
  field(QUALITY, 'trigger', '触发方式', ['触发方式', 'trigger'], 'other'),
  field(QUALITY, 'targetKind', '目标类型', ['目标类型', 'targetKind'], 'other'),
  field(QUALITY, 'targetAssetId', '目标资产 ID', ['目标资产 ID', '目标资产ID', 'targetAssetId', 'targetAssetIds'], 'other'),
  field(QUALITY, 'threshold', '阈值', ['阈值'], 'other'),

  // 第 8 章：设计项没有强制设计编码；目标表/名称/字段映射是自然键来源。
  field(DESIGN, 'code', '设计编码', ['设计编码', '实体编码', '模型编码', '编码'], 'code'),
  field(DESIGN, 'name', '设计项', ['设计项', '实体名称', '模型名称', '名称'], 'name'),
  field(DESIGN, 'table', '目标表', ['目标表', '目标表名', '物理表名', '结果表', '输出表', '表名', '表设计', 'table', 'tableName'], 'targetTable'),
  field(DESIGN, 'sourceTable', '来源表', ['来源表', '数据来源表', '数据来源', '来源', 'sourceTable'], 'sourceTable'),
  field(DESIGN, 'sourceField', '来源字段', ['来源字段', '源字段', 'sourceField', 'sourceColumn'], 'sourceField'),
  field(DESIGN, 'targetField', '目标字段', ['目标字段', '落库字段', 'targetField', 'targetColumn'], 'targetField'),
  field(DESIGN, 'fieldMapping', '字段映射', ['字段映射', '映射关系', '字段来源映射', 'fieldMapping', 'mapping'], 'expression'),
  field(DESIGN, 'layer', '分层', ['分层', '数仓分层', 'layer'], 'other'),
  field(DESIGN, 'target', '目标', ['目标', 'target'], 'target'),
  field(DESIGN, 'grain', '粒度', ['统计粒度', '粒度', 'grain'], 'other'),
  field(DESIGN, 'partition', '分区', ['分区', '分区方式', 'partition'], 'other'),
  field(DESIGN, 'path', 'DDL', ['DDL', 'DDL路径', '交付路径', '代码路径', 'path'], 'other'),
  field(DESIGN, 'schedule', '调度依赖', ['调度', '调度依赖', '依赖'], 'other'),
  field(DESIGN, 'landing', '落位', ['指标落位', '规则落位', '落点', '落位'], 'other'),
];

export const REFERENCE_COLUMN_ALIASES = [
  '核验方式', '核验结果', '审查结果', '说明', '备注', '状态', '变更状态',
  '指标状态', '规则状态', '是否删除', '影响', '问题编号', '验收方式',
];

export const LANDING_COLUMN_ALIASES = [
  '落位', '实现文件', '代码文件', '承载文件', '交付路径', 'DDL路径',
  '调度依赖', '指标落位', '规则落位', '验收项', '验收标准',
];

export function fieldsForKind(kind: DocItemKind): DocFieldDefinition[] {
  return DOC_FIELDS.filter(item => item.kind === kind);
}

export function kindForChapter(chapter: number): DocItemKind | undefined {
  if (chapter === 5) return METRIC;
  if (chapter === 6) return CLEANING;
  if (chapter === 7) return QUALITY;
  if (chapter === 8) return DESIGN;
  return undefined;
}
