/**
 * 设计文档前端本地 issue code ↔ 后端诊断码统一双向映射。
 *
 * 约定：
 * - `LOCAL_TO_BACKEND_CODE`：本地规范 issue code → 后端主诊断码；
 * - `BACKEND_TO_LOCAL_CODE`：后端诊断码 → 本地主规范 issue code（一对多取主映射）；
 * - 一对多时其余候选放在 `LOCAL_TO_BACKEND_CODE_ALIASES` / `BACKEND_TO_LOCAL_CODE_ALIASES`，用于解释/展示；
 * - 未收录的后端码由 `resolveLocalIssueCode` 返回 undefined，消费方保留原 code（见 mapBackendDiagnosticsToLocalIssues）；
 * - 未收录的本地码由 `backendCodeForLocalIssue` 返回 undefined，issue 上不填充 backendCode。
 *
 * 映射依据（只读核对 dataforge-server 现有诊断码）：
 * - DefaultDesignDocParser / MetricSourceSpecParser / MetricWindowSpecParser；
 * - DefaultCrossArtifactValidator / DefaultMetricDefinitionExtractor。
 */
export const LOCAL_TO_BACKEND_CODE: Record<string, string> = {
  // ── 2.2 指标定义基础列 ──────────────────────────────────────────
  'design-column-mismatch': 'DESIGN_COLUMN_MISMATCH',
  'legacy-metric-field': 'DESIGN_LEGACY_COLUMN',
  'legacy-metric-anchor': 'DESIGN_LEGACY_COLUMN',
  'metric-code-invalid': 'DESIGN_CODE_INVALID',
  'metric-definition-missing': 'DESIGN_METRIC_MISSING',
  'metric-unit-missing': 'DESIGN_METRIC_MISSING',
  'metric-unit-invalid': 'DESIGN_METRIC_MISSING',
  'metric-grain-missing': 'DESIGN_METRIC_MISSING',
  'metric-grain-invalid': 'DESIGN_METRIC_MISSING',
  'metric-additivity-missing': 'DESIGN_METRIC_MISSING',
  'metric-additivity-invalid': 'DESIGN_METRIC_MISSING',
  'metric-direction-invalid': 'DESIGN_METRIC_MISSING',
  'metric-rounding-invalid': 'DESIGN_METRIC_MISSING',
  'metric-drill-paths-invalid': 'DESIGN_METRIC_MISSING',
  'metric-source-table-missing': 'DESIGN_METRIC_MISSING',
  'metric-source-table-invalid': 'DESIGN_METRIC_MISSING',
  'metric-source-spec-invalid': 'METRIC_SOURCE_SPEC_INVALID',
  'metric-window-spec-invalid': 'DESIGN_WINDOW_SPEC_INVALID',
  'metric-derivation-invalid': 'DESIGN_WINDOW_SPEC_INVALID',
  'metric-drill-missing': 'METRIC_DRILLABLE_MISSING',
  'invalid-source-field-ref': 'DESIGN_FIELD_REF_INVALID',
  'METRIC_TARGET_TABLE_REQUIRED': 'METRIC_TARGET_TABLE_REQUIRED',
  'METRIC_TARGET_LAYER_INVALID': 'METRIC_TARGET_LAYER_INVALID',
  'METRIC_TARGET_NOT_MAPPED': 'METRIC_TARGET_NOT_MAPPED',
  'missing-remark': 'DESIGN_REMARK_REQUIRED',
  'item-name-mismatch': 'METRIC_METADATA_CONFLICT',
  // ── 2.2 时间绑定 ────────────────────────────────────────────────
  'metric-time-binding-missing': 'METRIC_TIME_MISSING',
  'metric-time-binding-invalid': 'METRIC_TIME_MISSING',
  'metric-time-field-not-canonical': 'METRIC_TIME_FIELD_NOT_FOUND',
  'metric-time-field-table-mismatch': 'METRIC_TIME_FIELD_NOT_FOUND',
  'metric-time-grain-invalid': 'METRIC_TIME_MISSING',
  'metric-time-field-source-invalid': 'METRIC_TIME_MISSING',
  'metric-time-role-invalid': 'METRIC_TIME_MISSING',
  'metric-time-alignment-invalid': 'METRIC_TIME_MISSING',
  'metric-time-timezone-invalid': 'METRIC_TIME_MISSING',
  'metric-time-required-filter-invalid': 'METRIC_TIME_REQUIRED_FILTER_UNSATISFIED',
  // ── preflight 引用真实性 ────────────────────────────────────────
  'unresolved-source-table': 'DEPENDENCY_MISSING_DDL',
  'unresolved-mapping-source': 'DEPENDENCY_MISSING_DDL',
  'unresolved-cleaning-source': 'DEPENDENCY_MISSING_DDL',
  'unresolved-cleaning-target': 'CLEANING_TARGET_NOT_FOUND',
  'unresolved-quality-target': 'QUALITY_TARGET_NOT_FOUND',
  'unresolved-time-event-field': 'METRIC_TIME_FIELD_NOT_FOUND',
  'unresolved-time-reference': 'METRIC_TIME_FIELD_IS_PARTITION',
  'unresolved-window-field': 'DESIGN_FIELD_NOT_FOUND',
  'unresolved-drill-reference': 'DESIGN_FIELD_NOT_FOUND',
  'unresolved-drill-field': 'DESIGN_FIELD_NOT_FOUND',
  'non-canonical-sliceable-by': 'DESIGN_FIELD_NOT_FOUND',
  'unresolved-field-hierarchy': 'DESIGN_FIELD_NOT_FOUND',
  'unresolved-field-alias': 'DESIGN_FIELD_NOT_FOUND',
  'unresolved-value-domain-field': 'DESIGN_FIELD_NOT_FOUND',
  'unknown-target-field': 'QUALITY_FIELD_NOT_FOUND',
  // ── 2.3 清洗 ────────────────────────────────────────────────────
  'cleaning-code-invalid': 'DESIGN_CODE_INVALID',
  'cleaning-name-missing': 'DESIGN_CLEANING_MISSING',
  'cleaning-meaning-missing': 'DESIGN_CLEANING_MISSING',
  'invalid-cleaning-action': 'CLEANING_ACTION_UNKNOWN',
  'unknown-cleaning-rule': 'CLEANING_CODE_UNKNOWN',
  // ── 2.4 质检 ────────────────────────────────────────────────────
  'quality-code-invalid': 'DESIGN_CODE_INVALID',
  'quality-name-missing': 'DESIGN_QUALITY_MISSING',
  'quality-meaning-missing': 'DESIGN_QUALITY_MISSING',
  'quality-acceptance-missing': 'DESIGN_ACCEPTANCE_INVALID',
  'quality-acceptance-invalid': 'DESIGN_ACCEPTANCE_INVALID',
  'quality-metric-ref-missing': 'QUALITY_METRIC_REF_MISSING',
  'quality-metric-ref-invalid': 'QUALITY_METRIC_REF_UNKNOWN',
  'quality-metric-ref-unknown': 'QUALITY_METRIC_REF_UNKNOWN',
  'quality-metric-ref-not-allowed': 'QUALITY_METRIC_REF_NOT_ALLOWED',
  'invalid-quality-rule-type': 'QUALITY_TYPE_UNSUPPORTED',
  'invalid-quality-severity': 'DESIGN_QUALITY_MISSING',
  'invalid-quality-handling': 'DESIGN_QUALITY_MISSING',
  'invalid-quality-trigger': 'DESIGN_QUALITY_MISSING',
  'quality-target-field-missing': 'QUALITY_TARGET_FIELDS_MISSING',
  'quality-target-missing': 'QUALITY_TARGET_NOT_FOUND',
  'unknown-quality-rule': 'QUALITY_CODE_UNKNOWN',
  // ── 2.5 值域 ────────────────────────────────────────────────────
  'invalid-value-domain-name': 'VALUE_DOMAIN_INVALID',
  'duplicate-value-domain-name': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-label': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-type': 'VALUE_DOMAIN_INVALID',
  'value-domain-source-missing': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-source': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-reference-table': 'VALUE_DOMAIN_INVALID',
  'value-domain-reference-values-not-empty': 'VALUE_DOMAIN_INVALID',
  'empty-value-domain-values': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-code': 'VALUE_DOMAIN_INVALID',
  'duplicate-value-domain-code': 'VALUE_DOMAIN_INVALID',
  'value-domain-code-type-mismatch': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-value-label': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-value-description': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-value-ordinal': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-value-aliases': 'VALUE_DOMAIN_INVALID',
  'invalid-value-domain-parent': 'VALUE_DOMAIN_INVALID',
  'value-domain-term-conflict': 'VALUE_DOMAIN_INVALID',
  'value-domain-parent-self': 'VALUE_DOMAIN_INVALID',
  'value-domain-parent-missing': 'VALUE_DOMAIN_INVALID',
  'value-domain-parent-cycle': 'VALUE_DOMAIN_INVALID',
  'value-domain-unused': 'VALUE_DOMAIN_INVALID',
  'value-domain-parent-column-missing': 'VALUE_DOMAIN_INVALID',
  'duplicate-source-field-ref': 'VALUE_DOMAIN_INVALID',
  'VALUE_DOMAIN_INLINE_TOO_MANY': 'VALUE_DOMAIN_INLINE_TOO_MANY',
  'VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE': 'VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE',
  'value-domain-reference-table-missing': 'VALUE_DOMAIN_REFERENCE_TABLE_NOT_FOUND',
  'value-domain-reference-column-missing': 'VALUE_DOMAIN_REFERENCE_COLUMN_NOT_FOUND',
  'value-domain-type-incompatible': 'VALUE_DOMAIN_INVALID',
  'value-domain-constraint-incompatible': 'VALUE_DOMAIN_INVALID',
  // ── 2.6 字段层级 ────────────────────────────────────────────────
  'field-hierarchy-self': 'DESIGN_HIERARCHY_CYCLE',
  'field-hierarchy-cycle': 'DESIGN_HIERARCHY_CYCLE',
  'field-hierarchy-multiple-parent': 'DESIGN_HIERARCHY_MULTIPLE_PARENT',
  // ── 2.7 字段别名 ────────────────────────────────────────────────
  'field-alias-ref-invalid': 'DESIGN_FIELD_REF_INVALID',
  'field-alias-invalid': 'DESIGN_ALIAS_INVALID',
  'field-alias-conflict': 'DESIGN_ALIAS_CONFLICT',
  // ── 2.2 指标别名 ────────────────────────────────────────────────
  'metric-alias-invalid': 'DESIGN_ALIAS_INVALID',
  'metric-alias-duplicate': 'DESIGN_ALIAS_CONFLICT',
  'metric-alias-name-conflict': 'DESIGN_ALIAS_CONFLICT',
  'metric-alias-cross-conflict': 'DESIGN_ALIAS_CONFLICT',
  // ── 语料解析 / SQL 语义（L2 dry-run 诊断；供 docs finalize 回填 2.2~2.4）──
  'metric-expr-unsupported': 'METRIC_EXPR_UNSUPPORTED',
  'metric-component-not-found': 'METRIC_COMPONENT_NOT_FOUND',
  'metric-component-not-additive': 'METRIC_COMPONENT_NOT_ADDITIVE',
  'metric-union-non-additive': 'METRIC_UNION_NON_ADDITIVE',
  'metric-percent-scale-missing': 'METRIC_PERCENT_SCALE_MISSING',
  'metric-rounding-mismatch': 'METRIC_ROUNDING_MISMATCH',
  'metric-ratio-split-unresolved': 'METRIC_RATIO_SPLIT_UNRESOLVED',
  'metric-use-equivalence-unproven': 'METRIC_USE_EQUIVALENCE_UNPROVEN',
  'metric-use-column-not-found': 'METRIC_USE_COLUMN_NOT_FOUND',
  'metric-use-column-duplicate': 'METRIC_USE_COLUMN_DUPLICATE',
  'metric-use-unknown-code': 'METRIC_USE_UNKNOWN_CODE',
  'metric-use-no-definition': 'METRIC_USE_NO_DEFINITION',
  'metric-definition-duplicate': 'METRIC_DEFINITION_DUPLICATE',
  'metric-anchor-missing': 'METRIC_ANCHOR_MISSING',
  'metric-code-unknown': 'METRIC_CODE_UNKNOWN',
  'union-column-mismatch': 'UNION_COLUMN_MISMATCH',
  'cleaning-on-aggregate-column': 'CLEANING_ON_AGGREGATE_COLUMN',
  'cleaning-on-window-column': 'CLEANING_ON_WINDOW_COLUMN',
  'cleaning-on-multi-source-column': 'CLEANING_ON_MULTI_SOURCE_COLUMN',
  'cleaning-version-missing': 'CLEANING_VERSION_MISSING',
  'cleaning-version-invalid': 'CLEANING_VERSION_INVALID',
  'cleaning-params-invalid': 'CLEANING_PARAMS_INVALID',
  'quality-acceptance-mismatch': 'QUALITY_ACCEPTANCE_MISMATCH',
  'quality-output-alias-invalid': 'QUALITY_OUTPUT_ALIAS_INVALID',
  'quality-window-output-unsupported': 'QUALITY_WINDOW_OUTPUT_UNSUPPORTED',
  'quality-multi-source-output-unsupported': 'QUALITY_MULTI_SOURCE_OUTPUT_UNSUPPORTED',
  'quality-metric-ref-conflict': 'QUALITY_METRIC_REF_CONFLICT',
  'sql-unsupported-construct': 'SQL_UNSUPPORTED_CONSTRUCT',
  'sql-read-only-violation': 'SQL_READ_ONLY_VIOLATION',
  'sql-dt-filter-missing': 'SQL_DT_FILTER_MISSING',
  'sql-output-column-mismatch': 'SQL_OUTPUT_COLUMN_MISMATCH',
  'sql-syntax-error': 'SQL_SYNTAX_ERROR',
  'sql-resource-limit': 'SQL_RESOURCE_LIMIT',
  'sql-layer-mismatch': 'SQL_LAYER_MISMATCH',
  'sql-path-mismatch': 'SQL_PATH_MISMATCH',
  'anchor-format-invalid': 'ANCHOR_FORMAT_INVALID',
  'anchor-placement-invalid': 'ANCHOR_PLACEMENT_INVALID',
  'anchor-unknown-key': 'ANCHOR_UNKNOWN_KEY',
  'anchor-duplicate': 'ANCHOR_DUPLICATE',
  'anchor-context-forbidden': 'ANCHOR_CONTEXT_FORBIDDEN',
  'anchor-required-missing': 'ANCHOR_REQUIRED_MISSING',
  'etl-entity-target-mismatch': 'ETL_ENTITY_TARGET_MISMATCH',
  'dependency-multiple-producers': 'DEPENDENCY_MULTIPLE_PRODUCERS',
};

/** 本地 issue code 一对多时其它可接受的后端别名（解释/展示用，不用于主映射）。 */
export const LOCAL_TO_BACKEND_CODE_ALIASES: Record<string, readonly string[]> = {
  'unresolved-source-table': [
    'DEPENDENCY_MISSING_DDL', 'METRIC_SOURCE_TABLE_UNDETERMINED',
    'METRIC_SOURCE_TABLE_MISMATCH', 'METRIC_SOURCE_SPEC_INVALID',
  ],
  'unresolved-time-event-field': ['METRIC_TIME_FIELD_NOT_FOUND', 'METRIC_TIME_FIELD_IS_PARTITION'],
  'unresolved-time-reference': ['METRIC_TIME_FIELD_IS_PARTITION', 'METRIC_TIME_FIELD_NOT_FOUND'],
  'metric-source-spec-invalid': ['METRIC_SOURCE_SPEC_INVALID', 'DESIGN_METRIC_MISSING'],
  'metric-source-table-invalid': ['DESIGN_METRIC_MISSING', 'METRIC_SOURCE_TABLE_MISMATCH', 'METRIC_SOURCE_SPEC_INVALID'],
  'metric-window-spec-invalid': ['DESIGN_WINDOW_SPEC_INVALID'],
  'metric-derivation-invalid': ['DESIGN_WINDOW_SPEC_INVALID'],
  'design-column-mismatch': ['DESIGN_COLUMN_MISMATCH'],
};

/** 后端诊断码 → 本地主规范 issue code；一对多取主映射。未知后端码不在此表中。 */
export const BACKEND_TO_LOCAL_CODE: Record<string, string> = {
  DESIGN_COLUMN_MISMATCH: 'design-column-mismatch',
  DESIGN_LEGACY_COLUMN: 'legacy-metric-field',
  DESIGN_CODE_INVALID: 'metric-code-invalid',
  DESIGN_METRIC_MISSING: 'metric-source-table-invalid',
  DESIGN_CLEANING_MISSING: 'cleaning-meaning-missing',
  DESIGN_QUALITY_MISSING: 'quality-meaning-missing',
  DESIGN_REMARK_REQUIRED: 'missing-remark',
  DESIGN_ACCEPTANCE_INVALID: 'quality-acceptance-invalid',
  DESIGN_WINDOW_SPEC_INVALID: 'metric-window-spec-invalid',
  DESIGN_FIELD_NOT_FOUND: 'unresolved-drill-field',
  DESIGN_FIELD_REF_INVALID: 'invalid-source-field-ref',
  DESIGN_HIERARCHY_CYCLE: 'field-hierarchy-cycle',
  DESIGN_HIERARCHY_MULTIPLE_PARENT: 'field-hierarchy-multiple-parent',
  DESIGN_ALIAS_INVALID: 'metric-alias-invalid',
  DESIGN_ALIAS_CONFLICT: 'metric-alias-name-conflict',
  METRIC_SOURCE_SPEC_INVALID: 'metric-source-spec-invalid',
  METRIC_SOURCE_TABLE_MISMATCH: 'metric-source-table-invalid',
  METRIC_SOURCE_TABLE_UNDETERMINED: 'unresolved-source-table',
  METRIC_TIME_FIELD_NOT_FOUND: 'unresolved-time-event-field',
  METRIC_TIME_FIELD_IS_PARTITION: 'unresolved-time-reference',
  METRIC_TIME_FIELD_IS_MULTI_SOURCE_KEY: 'metric-time-field-not-canonical',
  METRIC_TIME_MISSING: 'metric-time-binding-missing',
  METRIC_TIME_REQUIRED_FILTER_UNSATISFIED: 'metric-time-required-filter-invalid',
  METRIC_DRILLABLE_MISSING: 'metric-drill-missing',
  METRIC_TARGET_TABLE_REQUIRED: 'METRIC_TARGET_TABLE_REQUIRED',
  METRIC_TARGET_LAYER_INVALID: 'METRIC_TARGET_LAYER_INVALID',
  METRIC_TARGET_NOT_MAPPED: 'METRIC_TARGET_NOT_MAPPED',
  METRIC_METADATA_CONFLICT: 'item-name-mismatch',
  DEPENDENCY_MISSING_DDL: 'unresolved-source-table',
  CLEANING_ACTION_UNKNOWN: 'invalid-cleaning-action',
  CLEANING_CODE_UNKNOWN: 'unknown-cleaning-rule',
  CLEANING_TARGET_NOT_FOUND: 'unresolved-cleaning-target',
  QUALITY_TYPE_UNSUPPORTED: 'invalid-quality-rule-type',
  QUALITY_FIELD_NOT_FOUND: 'unknown-target-field',
  QUALITY_METRIC_REF_UNKNOWN: 'quality-metric-ref-unknown',
  QUALITY_METRIC_REF_MISSING: 'quality-metric-ref-missing',
  QUALITY_METRIC_REF_NOT_ALLOWED: 'quality-metric-ref-not-allowed',
  QUALITY_TARGET_FIELDS_MISSING: 'quality-target-field-missing',
  QUALITY_TARGET_NOT_FOUND: 'unresolved-quality-target',
  QUALITY_CODE_UNKNOWN: 'unknown-quality-rule',
  VALUE_DOMAIN_INVALID: 'invalid-value-domain-name',
  VALUE_DOMAIN_INLINE_TOO_MANY: 'VALUE_DOMAIN_INLINE_TOO_MANY',
  VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE: 'VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE',
  VALUE_DOMAIN_REFERENCE_TABLE_NOT_FOUND: 'value-domain-reference-table-missing',
  VALUE_DOMAIN_REFERENCE_COLUMN_NOT_FOUND: 'value-domain-reference-column-missing',
  // ── 语料解析 / SQL 语义（L2 dry-run）──────────────────────────────
  METRIC_EXPR_UNSUPPORTED: 'metric-expr-unsupported',
  METRIC_COMPONENT_NOT_FOUND: 'metric-component-not-found',
  METRIC_COMPONENT_NOT_ADDITIVE: 'metric-component-not-additive',
  METRIC_UNION_NON_ADDITIVE: 'metric-union-non-additive',
  METRIC_PERCENT_SCALE_MISSING: 'metric-percent-scale-missing',
  METRIC_ROUNDING_MISMATCH: 'metric-rounding-mismatch',
  METRIC_RATIO_SPLIT_UNRESOLVED: 'metric-ratio-split-unresolved',
  METRIC_USE_EQUIVALENCE_UNPROVEN: 'metric-use-equivalence-unproven',
  METRIC_USE_COLUMN_NOT_FOUND: 'metric-use-column-not-found',
  METRIC_USE_COLUMN_DUPLICATE: 'metric-use-column-duplicate',
  METRIC_USE_UNKNOWN_CODE: 'metric-use-unknown-code',
  METRIC_USE_NO_DEFINITION: 'metric-use-no-definition',
  METRIC_DEFINITION_DUPLICATE: 'metric-definition-duplicate',
  METRIC_ANCHOR_MISSING: 'metric-anchor-missing',
  METRIC_CODE_UNKNOWN: 'metric-code-unknown',
  UNION_COLUMN_MISMATCH: 'union-column-mismatch',
  CLEANING_ON_AGGREGATE_COLUMN: 'cleaning-on-aggregate-column',
  CLEANING_ON_WINDOW_COLUMN: 'cleaning-on-window-column',
  CLEANING_ON_MULTI_SOURCE_COLUMN: 'cleaning-on-multi-source-column',
  CLEANING_VERSION_MISSING: 'cleaning-version-missing',
  CLEANING_VERSION_INVALID: 'cleaning-version-invalid',
  CLEANING_PARAMS_INVALID: 'cleaning-params-invalid',
  QUALITY_ACCEPTANCE_MISMATCH: 'quality-acceptance-mismatch',
  QUALITY_OUTPUT_ALIAS_INVALID: 'quality-output-alias-invalid',
  QUALITY_WINDOW_OUTPUT_UNSUPPORTED: 'quality-window-output-unsupported',
  QUALITY_MULTI_SOURCE_OUTPUT_UNSUPPORTED: 'quality-multi-source-output-unsupported',
  QUALITY_METRIC_REF_CONFLICT: 'quality-metric-ref-conflict',
  SQL_UNSUPPORTED_CONSTRUCT: 'sql-unsupported-construct',
  SQL_READ_ONLY_VIOLATION: 'sql-read-only-violation',
  SQL_DT_FILTER_MISSING: 'sql-dt-filter-missing',
  SQL_OUTPUT_COLUMN_MISMATCH: 'sql-output-column-mismatch',
  SQL_SYNTAX_ERROR: 'sql-syntax-error',
  SQL_RESOURCE_LIMIT: 'sql-resource-limit',
  SQL_LAYER_MISMATCH: 'sql-layer-mismatch',
  SQL_PATH_MISMATCH: 'sql-path-mismatch',
  ANCHOR_FORMAT_INVALID: 'anchor-format-invalid',
  ANCHOR_PLACEMENT_INVALID: 'anchor-placement-invalid',
  ANCHOR_UNKNOWN_KEY: 'anchor-unknown-key',
  ANCHOR_DUPLICATE: 'anchor-duplicate',
  ANCHOR_CONTEXT_FORBIDDEN: 'anchor-context-forbidden',
  ANCHOR_REQUIRED_MISSING: 'anchor-required-missing',
  ETL_ENTITY_TARGET_MISMATCH: 'etl-entity-target-mismatch',
  DEPENDENCY_MULTIPLE_PRODUCERS: 'dependency-multiple-producers',
};

/** 后端诊断码一对多时其它本地候选（解释/展示用，不用于主映射）。 */
export const BACKEND_TO_LOCAL_CODE_ALIASES: Record<string, readonly string[]> = {
  DESIGN_METRIC_MISSING: [
    'metric-definition-missing', 'metric-unit-missing', 'metric-unit-invalid',
    'metric-grain-missing', 'metric-grain-invalid', 'metric-additivity-missing',
    'metric-additivity-invalid', 'metric-direction-invalid', 'metric-rounding-invalid',
    'metric-drill-paths-invalid', 'metric-source-table-missing', 'metric-source-table-invalid',
  ],
  METRIC_SOURCE_TABLE_MISMATCH: ['unresolved-source-table', 'metric-source-table-invalid'],
  METRIC_SOURCE_TABLE_UNDETERMINED: ['unresolved-source-table', 'unresolved-mapping-source'],
  METRIC_SOURCE_SPEC_INVALID: ['metric-source-spec-invalid', 'metric-source-table-invalid'],
  DEPENDENCY_MISSING_DDL: [
    'unresolved-mapping-source', 'unresolved-cleaning-source', 'unresolved-source-table',
  ],
  DESIGN_FIELD_NOT_FOUND: [
    'unresolved-window-field', 'unresolved-drill-reference', 'unresolved-drill-field',
    'non-canonical-sliceable-by', 'unresolved-field-hierarchy', 'unresolved-field-alias',
    'unresolved-value-domain-field', 'metric-time-field-not-canonical',
  ],
  DESIGN_FIELD_REF_INVALID: ['invalid-source-field-ref', 'field-alias-ref-invalid'],
  DESIGN_ALIAS_CONFLICT: [
    'metric-alias-duplicate', 'metric-alias-name-conflict', 'metric-alias-cross-conflict',
    'field-alias-conflict',
  ],
  VALUE_DOMAIN_INVALID: [
    'invalid-value-domain-name', 'duplicate-value-domain-name', 'invalid-value-domain-label',
    'invalid-value-domain-type', 'value-domain-source-missing', 'invalid-value-domain-source',
    'invalid-value-domain-reference-table', 'value-domain-reference-values-not-empty',
    'empty-value-domain-values', 'invalid-value-domain-code', 'duplicate-value-domain-code',
    'value-domain-code-type-mismatch', 'invalid-value-domain-value-label',
    'invalid-value-domain-value-description', 'invalid-value-domain-value-ordinal',
    'invalid-value-domain-value-aliases', 'invalid-value-domain-parent', 'value-domain-term-conflict',
    'value-domain-parent-self', 'value-domain-parent-missing', 'value-domain-parent-cycle',
    'value-domain-unused', 'value-domain-parent-column-missing', 'duplicate-source-field-ref',
    'value-domain-type-incompatible', 'value-domain-constraint-incompatible',
  ],
  DESIGN_QUALITY_MISSING: [
    'quality-name-missing', 'quality-meaning-missing', 'invalid-quality-severity',
    'invalid-quality-handling', 'invalid-quality-trigger',
  ],
  QUALITY_TARGET_NOT_FOUND: ['unresolved-quality-target', 'quality-target-missing'],
  CLEANING_TARGET_NOT_FOUND: ['unresolved-cleaning-target'],
  METRIC_TIME_FIELD_NOT_FOUND: [
    'unresolved-time-event-field', 'metric-time-field-not-canonical', 'metric-time-field-table-mismatch',
  ],
  METRIC_TIME_FIELD_IS_PARTITION: ['unresolved-time-reference', 'metric-time-field-not-canonical'],
};

/**
 * 本地 issue code → 后端主诊断码。
 * 未映射返回 undefined（调用方不得伪造后端码）。
 */
export function backendCodeForLocalIssue(code: string | undefined | null): string | undefined {
  const key = String(code ?? '').trim();
  if (!key) return undefined;
  return LOCAL_TO_BACKEND_CODE[key];
}

/**
 * 后端诊断码 → 本地主规范 issue code。
 * 未映射返回 undefined；需要保留原码的场景请使用
 * `resolveLocalIssueCode(code) ?? code` 或 `mapBackendDiagnosticsToLocalIssues`。
 */
export function resolveLocalIssueCode(backendCode: string | undefined | null): string | undefined {
  const key = String(backendCode ?? '').trim().toUpperCase();
  if (!key) return undefined;
  return BACKEND_TO_LOCAL_CODE[key];
}

/** 给本地 issue 补齐 backendCode（已有或未映射时保持原对象）。 */
export function withBackendCode<T extends { code: string; backendCode?: string }>(issue: T): T {
  if (issue.backendCode) return issue;
  const backendCode = backendCodeForLocalIssue(issue.code);
  return backendCode ? { ...issue, backendCode } : issue;
}

export interface BackendDiagnosticLike {
  code?: string | null;
  severity?: string | null;
  message?: string | null;
  location?: {
    filePath?: string;
    statementIndex?: number;
    line?: number;
    column?: number;
    start?: number;
    end?: number;
    statementSql?: string;
    startOffset?: number;
    endOffset?: number;
    sqlSnippet?: string;
  } | null;
  relatedCode?: string | null;
  suggestion?: string | null;
}

export interface MappedLocalIssue {
  /** 映射后的本地规范 issue code；未知后端码保留原始 code。 */
  code: string;
  /** 原始后端诊断码（缺失时为空串）。 */
  backendCode: string;
  severity: 'error' | 'warning';
  message: string;
  location?: BackendDiagnosticLike['location'];
  relatedCode?: string | null;
  suggestion?: string | null;
}

function normalizeDiagnosticSeverity(severity: string | null | undefined): 'error' | 'warning' {
  const value = String(severity ?? '').trim().toLowerCase();
  if (!value) return 'error';
  if (value === 'warning' || value === 'warn' || value === 'info' || value === '提示' || value === '警告') return 'warning';
  return 'error';
}

/**
 * 后端诊断（corpus dry-run / SQL parse diagnostics 等）→ 本地 issue 结构。
 * - 已知后端码映射到本地主规范 code（BACKEND_TO_LOCAL_CODE）；
 * - 未知后端码保留原 code（同时保留 backendCode 字段）；
 * - severity 缺失按 error 处理，warning/warn/info 归一为 warning。
 */
export function mapBackendDiagnosticsToLocalIssues(
  diagnostics: readonly BackendDiagnosticLike[] | null | undefined,
): MappedLocalIssue[] {
  if (!diagnostics?.length) return [];
  const out: MappedLocalIssue[] = [];
  for (const diagnostic of diagnostics) {
    if (!diagnostic || typeof diagnostic !== 'object') continue;
    const backendCode = String(diagnostic.code ?? '').trim();
    const localCode = resolveLocalIssueCode(backendCode) ?? (backendCode || 'unknown-backend-diagnostic');
    const message = String(diagnostic.message ?? '').trim() || `后端诊断 ${backendCode || '<无 code>'}`;
    out.push({
      code: localCode,
      backendCode,
      severity: normalizeDiagnosticSeverity(diagnostic.severity),
      message,
      ...(diagnostic.location ? { location: diagnostic.location } : {}),
      ...(diagnostic.relatedCode !== undefined && diagnostic.relatedCode !== null ? { relatedCode: diagnostic.relatedCode } : {}),
      ...(diagnostic.suggestion !== undefined && diagnostic.suggestion !== null ? { suggestion: diagnostic.suggestion } : {}),
    });
  }
  return out;
}

/** 单条后端诊断映射（内部/外部便捷入口）。 */
export function mapBackendDiagnosticToLocalIssue(
  diagnostic: BackendDiagnosticLike,
): MappedLocalIssue | undefined {
  return mapBackendDiagnosticsToLocalIssues([diagnostic])[0];
}
