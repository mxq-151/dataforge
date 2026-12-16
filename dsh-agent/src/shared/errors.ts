/** 平台错误码（00 文档 §5.3/§6.7 + 01/02 文档失败模式）。 */

export const ErrCodes = {
  // ── vds ──────────────────────────────────────────────────────
  /** 行锚定失配：区间首行指纹或上下文行不一致，返回当前实际内容供重对齐。 */
  VDS_ANCHOR_MISMATCH: "VDS_ANCHOR_MISMATCH",
  /** 试图覆盖 provenance=user 且未放行的行。 */
  VDS_USER_LINE_PROTECTED: "VDS_USER_LINE_PROTECTED",
  /** artifact / blockId / 段不存在。 */
  VDS_NOT_FOUND: "VDS_NOT_FOUND",
  /** patch 区间非法（行号倒挂、越界等）。 */
  VDS_BAD_RANGE: "VDS_BAD_RANGE",
  /** watcher 正在处理该文件的外部编辑，patch 暂存区冻结。 */
  VDS_ARTIFACT_FROZEN: "VDS_ARTIFACT_FROZEN",
  /** op 将覆盖 user 行，但调用方未给出显式理由。 */
  VDS_OVERRIDE_NEEDS_REASON: "VDS_OVERRIDE_NEEDS_REASON",
  /** 代码文件段结构破坏（锚定注释缺失）。 */
  VDS_SEGMENT_BROKEN: "VDS_SEGMENT_BROKEN",

  // ── ontology gateway ─────────────────────────────────────────
  /** 校验违规清单非空。 */
  ONT_400_VALIDATION: "ONT_400_VALIDATION",
  /** 草稿 expectedContentHash 失配。 */
  ONT_409_HASH: "ONT_409_HASH",
  /** 服务账号角色不足。 */
  ONT_403_ROLE: "ONT_403_ROLE",
  /** 文档块 schemaVersion ≠ 当前 release。 */
  ONT_SCHEMA_DRIFT: "ONT_SCHEMA_DRIFT",
  /** 前置条件不满足（如 validate 存在 error 时拒绝建草稿）。 */
  ONT_PRECONDITION: "ONT_PRECONDITION",
  /** code 任务包内存在 stale 实体。 */
  ONT_ENTITY_STALE: "ONT_ENTITY_STALE",
  /** 远端请求失败（网络/非预期状态码）。 */
  ONT_BACKEND_ERROR: "ONT_BACKEND_ERROR",
  /** SPARQL 白名单拦截（非 SELECT/ASK 或非法图名）。 */
  ONT_SPARQL_FORBIDDEN: "ONT_SPARQL_FORBIDDEN",
  /** SQL 本体守卫拒绝执行（409 通道，issues 与 validate 同构）。 */
  E_SQL_ONTOLOGY_BLOCKED: "E_SQL_ONTOLOGY_BLOCKED",
  /** 同一会话连续自动修复/流程轮次达到上限，交还用户（§8.4）。 */
  E_REPAIR_LIMIT: "E_REPAIR_LIMIT",
  /** 当前轮指标/清洗规则解析次数达到上限。 */
  E_METRIC_RESOLVE_LIMIT: "E_METRIC_RESOLVE_LIMIT",
  /** 执行 SQL 前尚未通过当前 SQL 的 /sql/validate 校验。 */
  E_SQL_VALIDATION_REQUIRED: "E_SQL_VALIDATION_REQUIRED",
  /** /sql/validate 校验未通过（verdict 非 PASS/PASS_WITH_WARNINGS）。 */
  E_SQL_VALIDATION_FAILED: "E_SQL_VALIDATION_FAILED",
  /** 校验服务不可用。 */
  E_SQL_GUARD_UNAVAILABLE: "E_SQL_GUARD_UNAVAILABLE",

  // ── protocol compiler ────────────────────────────────────────
  /** 抽取产物 schema 校验失败（带块内行号定位）。 */
  PC_SCHEMA_INVALID: "PC_SCHEMA_INVALID",
  /** 本地语义校验失败（formula / 引用完整性）。 */
  PC_SEMANTIC_INVALID: "PC_SEMANTIC_INVALID",
  /** 引用了不存在的实体（幻觉实体）。 */
  PC_ENTITY_MISSING: "PC_ENTITY_MISSING",
  /** 层码闭合预检失败（v1.23 R-L3 前置）。 */
  PC_LAYER_NOT_CLOSED: "PC_LAYER_NOT_CLOSED",
  /** 围栏结构破坏（info 行非法 / 围栏未闭合）。 */
  PC_FENCE_BROKEN: "PC_FENCE_BROKEN",
  /** 生成 DDL 前业务域清单缺失（本体无注册域 / 表未声明域）。 */
  PC_BUSINESS_DOMAIN_MISSING: "PC_BUSINESS_DOMAIN_MISSING",
  /** 使用了未在本体注册的 domainCode（禁止编造业务域）。 */
  PC_BUSINESS_DOMAIN_UNREGISTERED: "PC_BUSINESS_DOMAIN_UNREGISTERED",

  // ── sandbox ──────────────────────────────────────────────────
  /** dry-run 编译错误（带行号）。 */
  SB_COMPILE_ERROR: "SB_COMPILE_ERROR",
  /** 样例执行失败。 */
  SB_RUN_ERROR: "SB_RUN_ERROR",
  /** 沙箱环境不可用（降级静态 lint 时附 warning）。 */
  SB_UNAVAILABLE: "SB_UNAVAILABLE",

  // ── 通用 ─────────────────────────────────────────────────────
  /** 参数不合法。 */
  E_ARGS: "E_ARGS",
  /** 工具/服务内部错误。 */
  E_INTERNAL: "E_INTERNAL",
  /** 当前模式无权调用该工具（白名单拦截）。 */
  E_TOOL_FORBIDDEN: "E_TOOL_FORBIDDEN",
  /** 路径或内部目录通过符号链接/父组件越出工作区。 */
  E_PATH_ESCAPE: "E_PATH_ESCAPE",
  /** 路径形态或内部文件名不合法。 */
  E_PATH_INVALID: "E_PATH_INVALID",
} as const

export type ErrCode = (typeof ErrCodes)[keyof typeof ErrCodes]

/** 统一工具/服务返回结构（01 §3 / 02 §3 约定）。 */
export interface ToolError {
  code: ErrCode | string
  message: string
  /** 文档/代码绝对行号（行级可寻址）。 */
  docLine?: number
  /** 校验违规清单、重对齐内容等附带上文。 */
  details?: unknown
}

export interface ToolResult<T = unknown> {
  ok: boolean
  data?: T
  error?: ToolError
}

export function ok<T>(data: T): ToolResult<T> {
  return { ok: true, data }
}

export function fail(code: ErrCode | string, message: string, extra?: Omit<ToolError, "code" | "message">): ToolResult<never> {
  return { ok: false, error: { code, message, ...extra } }
}

/** 工具 execute 内抛错的统一归一化（插件壳层捕获）。 */
export function toToolResult(error: unknown): ToolResult<never> {
  const err = error as { code?: string; message?: string; docLine?: number; details?: unknown }
  if (err && typeof err === "object" && err.code && err.message) {
    return { ok: false, error: { code: err.code, message: err.message, docLine: err.docLine, details: err.details } }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, error: { code: ErrCodes.E_INTERNAL, message } }
}

/** 可抛出的业务错误（插件壳层经 toToolResult 归一化）。 */
export class ToolFailure extends Error {
  readonly code: string
  readonly docLine?: number
  readonly details?: unknown
  constructor(code: string, message: string, extra?: { docLine?: number; details?: unknown }) {
    super(message)
    this.code = code
    this.docLine = extra?.docLine
    this.details = extra?.details
  }
}
