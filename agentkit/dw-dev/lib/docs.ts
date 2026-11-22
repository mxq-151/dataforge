/**
 * 设计文档渲染（设计文档 3.4A / 5.4 / G7）。
 *
 * doc-writer 只做“填充 + 追溯”，不自由发挥：所有表/字段一律 FQN，缺失项显式写
 * “缺失”，不编造。文档由契约、metrics.yaml、req_spec.yaml、调度与 lint 报告渲染。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { nowIso } from "../../shared/lib/io"
import { DESIGN_DOC_FILES, DOCS_DIR, REPORTS_DIR, contractPath, metricsPath, reqSpecPath, runDir } from "./constants"
import {
  codePathOf,
  ddlPathOf,
  dqcPathOf,
  loadContract,
  readMetricsFile,
  readReqSpec,
  schedulePathOf,
  tableShortName,
  targetEngines,
  type Contract,
} from "./contract"
import type { ContractTable, Finding, LintReport, MetricsFile, ReqSpec } from "./schema"
import { checkDependencies } from "./deps"
import { getRun } from "./state"
import { readSchedule } from "./deps"
import {
  buildChapterIndex,
  readChapterIndex,
  writeChapterIndex,
  type ChapterIndex,
} from "./docs-review"

function esc(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\n/g, " ")
}

function tableRow(cells: string[]): string {
  return `| ${cells.map((cell) => esc(cell)).join(" | ")} |`
}

function exists(root: string, relative: string): boolean {
  return fs.existsSync(path.join(root, relative))
}

function docHeader(title: string, runId: string): string {
  return `# ${title}\n\n> run_id：${runId}；本文件由 dw_docs 按契约/注册表/报告渲染，禁止手写。\n`
}

export type DocsInput = {
  root: string
  runId: string
  contract: Contract
  metrics: MetricsFile | null
  reqSpec: ReqSpec | null
  lintReports: LintReport[]
  testReport: Record<string, unknown> | null
  ddlReports: Array<{ file: string; passed: boolean; issues?: unknown[] }>
}

function metricRows(input: DocsInput): string[] {
  const { contract, metrics, reqSpec, root } = input
  const state = getRun(root, input.runId)
  const rows: string[] = []
  const assigned = new Set<string>()

  const metricCodes = metrics?.metrics.map((metric) => metric.metric_code) ?? (contract.metrics ?? []).map((metric) => metric.metric_code)
  for (const requirement of reqSpec?.requirements ?? []) {
    const candidates: string[] = []
    for (const item of requirement.metrics) {
      const tableFqn = item.fqn?.split(".").slice(0, 3).join(".")
      const byOutput = metricCodes.filter((code) => {
        const binding = (contract.metrics ?? []).find((metric) => metric.metric_code === code)
        return binding ? binding.output_table === tableFqn : false
      })
      if (byOutput.length > 0) candidates.push(...byOutput)
    }
    const codes = candidates.length > 0 ? [...new Set(candidates)] : [""]
    for (const code of codes) {
      const binding = (contract.metrics ?? []).find((metric) => metric.metric_code === code)
      const table = binding ? contract.tables.find((item) => item.fqn === binding.output_table) : null
      const codeFile = table ? codePathOf(table) : ""
      const ddls = table ? targetEngines(table).map((engine) => ddlPathOf(table, engine)) : []
      const dqc = table ? dqcPathOf(table) : ""
      const schedule = table ? schedulePathOf(tableShortName(table)) : ""
      const trial = input.testReport ? "OK" : ""
      const attempt = state
        ? Math.max(0, ...Object.values(state.attempts).filter((item) => item.path === codeFile || item.path === ddls[0]).map((item) => item.count))
        : 0
      rows.push(
        tableRow([
          requirement.id,
          code || "缺失",
          table?.fqn ?? "缺失",
          codeFile && exists(root, codeFile) ? codeFile : "缺失",
          ddls.length > 0 && ddls.every((file) => exists(root, file)) ? ddls.join("<br>") : "缺失",
          schedule && exists(root, schedule) ? "OK" : "缺失",
          dqc && exists(root, dqc) ? "OK" : "缺失",
          trial,
          String(attempt),
        ]),
      )
      assigned.add(code)
    }
  }

  // metrics.yaml 中有、但需求没有映射到的指标也要列出，避免 G7 漏项
  for (const code of metricCodes) {
    if (assigned.has(code)) continue
    const binding = (contract.metrics ?? []).find((metric) => metric.metric_code === code)
    const table = binding ? contract.tables.find((item) => item.fqn === binding.output_table) : null
    const codeFile = table ? codePathOf(table) : ""
    const ddls = table ? targetEngines(table).map((engine) => ddlPathOf(table, engine)) : []
    rows.push(
      tableRow([
        "未映射",
        code,
        table?.fqn ?? "缺失",
        codeFile && exists(root, codeFile) ? codeFile : "缺失",
        ddls.length > 0 && ddls.every((file) => exists(root, file)) ? ddls.join("<br>") : "缺失",
        table && exists(root, schedulePathOf(tableShortName(table))) ? "OK" : "缺失",
        table && exists(root, dqcPathOf(table)) ? "OK" : "缺失",
        input.testReport ? "OK" : "",
        "0",
      ]),
    )
  }
  return rows
}

function doc00(input: DocsInput): string {
  return [
    docHeader("需求追溯矩阵", input.runId),
    "| 需求ID | 指标编码 | 产出表(FQN) | 代码文件 | DDL 文件 | 调度 | DQC | 试跑 | attempt |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...metricRows(input),
    "",
    "任一格为空 -> G7 不通过（设计文档 5.4）。",
    "",
  ].join("\n")
}

function doc01(input: DocsInput): string {
  const { contract } = input
  const lines = [docHeader("数仓设计说明书", input.runId), "## 表清单", ""]
  lines.push("| 表 FQN | 中文名 | 分层 | 域 | 粒度 | 主引擎 | 副本 | 来源 | 产出任务 |")
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
  for (const table of contract.tables) {
    lines.push(
      tableRow([
        table.fqn,
        table.cn_name ?? "",
        table.layer,
        table.domain,
        table.grain.join(","),
        table.physical_engine,
        table.replicas.join(","),
        table.sources.join(",") || (table.external ? "外部同步" : ""),
        table.produced_by ?? (table.external ? table.sync_task ?? "" : ""),
      ]),
    )
  }
  lines.push("", "## 加工链路", "")
  for (const table of contract.tables) {
    lines.push(`- ${table.fqn} <- ${table.sources.join(", ") || "无"}`)
  }
  lines.push("", "## 分层说明", "")
  lines.push("- ODS：源系统镜像（external=true），不做清洗转换。")
  lines.push("- DWD：业务过程明细宽表；DWS：按 grain 轻度汇总；ADS：应用结果表（Doris）。")
  lines.push("- DIM：一致性维度；拉链表必须含 start_dt/end_dt。")
  return `${lines.join("\n")}\n`
}

function doc02(input: DocsInput): string {
  const lines = [docHeader("指标字典", input.runId), "| 指标名称(编码) | 域 | 口径 | 公式 | 粒度 | 输出表 | 输出列 | 空值处理 | SLA | 负责人 |"]
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
  const metrics = input.metrics?.metrics ?? []
  if (metrics.length === 0) lines.push(tableRow(["缺失", "", "", "", "", "", "", "", "", ""]))
  for (const metric of metrics) {
    lines.push(
      tableRow([
        `${metric.metric_name}(${metric.metric_code})`,
        metric.domain,
        metric.caliber,
        metric.formula,
        String(metric.grain ?? ""),
        metric.output_table ?? "缺失",
        metric.output_columns.join(",") || "缺失",
        metric.null_handling ?? "",
        metric.sla ?? "",
        metric.owner ?? "",
      ]),
    )
  }
  return `${lines.join("\n")}\n`
}

function doc03(input: DocsInput): string {
  const lines = [docHeader("数据字典", input.runId)]
  for (const table of input.contract.tables) {
    lines.push(`## ${table.fqn}`, "")
    lines.push("| 字段 FQN | 类型 | 分区 | 绑定 | 指标编码 | 中文名 | 定义/来源 |")
    lines.push("| --- | --- | --- | --- | --- | --- | --- |")
    for (const column of table.columns) {
      lines.push(
        tableRow([
          column.fqn,
          column.type,
          column.partition ? "是" : "",
          column.binding ?? "",
          (column.metric_codes ?? []).join(","),
          column.cn_name ?? "",
          column.comment ?? column.source_fqn ?? "",
        ]),
      )
    }
    lines.push("")
  }
  return `${lines.join("\n")}\n`
}

function doc04(input: DocsInput): string {
  const dag = checkDependencies(input.root)
  const lines = [docHeader("任务依赖与调度", input.runId), "## DAG", ""]
  for (const node of dag.nodes) {
    lines.push(`- ${node.project}.${node.taskName} <- ${node.deps.map((dep) => `${dep.project}.${dep.task}`).join(", ") || "无"}`)
  }
  lines.push("", "## 调度配置", "")
  lines.push("| 任务 | cron | 超时(min) | 重试 | 告警组 | 队列 | depends_on |")
  lines.push("| --- | --- | --- | --- | --- | --- | --- |")
  for (const node of dag.nodes) {
    const { schedule } = readSchedule(input.root, node.taskName)
    if (!schedule) {
      lines.push(tableRow([`${node.project}.${node.taskName}`, "缺失", "", "", "", "", ""]))
      continue
    }
    lines.push(
      tableRow([
        `${schedule.project}.${schedule.task_name}`,
        schedule.cron,
        String(schedule.timeout_min),
        `${schedule.retry.times}/${schedule.retry.interval_min}`,
        schedule.alarm_group,
        schedule.queue,
        schedule.depends_on.join(",") || "无",
      ]),
    )
  }
  return `${lines.join("\n")}\n`
}

function doc05(input: DocsInput): string {
  const lines = [docHeader("代码头规范符合性报告", input.runId), "| 文件 | 通过 | @引擎 | 问题数 | 主要问题 |"]
  lines.push("| --- | --- | --- | --- | --- |")
  for (const report of input.lintReports) {
    lines.push(
      tableRow([
        report.file,
        report.passed ? "是" : "否",
        report.engine ?? "",
        String(report.issues.length),
        report.issues.slice(0, 3).map((issue) => `L${issue.line} ${issue.rule}`).join("; "),
      ]),
    )
  }
  for (const report of input.ddlReports) {
    lines.push(tableRow([report.file, report.passed ? "是" : "否", "", String(report.issues?.length ?? 0), ""]))
  }
  if (input.lintReports.length === 0 && input.ddlReports.length === 0) {
    lines.push(tableRow(["缺失", "否", "", "0", "没有 lint 报告"]))
  }
  return `${lines.join("\n")}\n`
}

export const DOCS_RENDER_FILE = "docs_render.json"
export const DOCS_REPORT_FILE = "docs_report.json"

export type DocsSourceShas = {
  contract: string | null
  metrics: string | null
  req_spec: string | null
}

/** 渲染清单：只做版本锚点，不存正文。 */
export type DocsRenderManifest = {
  schemaVersion: 1
  runId: string
  renderedAt: string
  contractSha256: string | null
  metricsSha256: string | null
  reqSpecSha256: string | null
  files: Record<string, string>
}

function sha256File(file: string): string | null {
  if (!fs.existsSync(file)) return null
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex")
}

function docsReportsDir(root: string, runId: string): string {
  return path.join(runDir(root, runId), REPORTS_DIR)
}

export function docsRenderPath(root: string, runId: string): string {
  return path.join(docsReportsDir(root, runId), DOCS_RENDER_FILE)
}

export function docsReportPath(root: string, runId: string): string {
  return path.join(docsReportsDir(root, runId), DOCS_REPORT_FILE)
}

export function currentSourceShas(root: string, runId: string): DocsSourceShas {
  return {
    contract: sha256File(contractPath(root, runId)),
    metrics: sha256File(metricsPath(root, runId)),
    req_spec: sha256File(reqSpecPath(root, runId)),
  }
}

export function buildRenderManifest(
  root: string,
  runId: string,
  files: Record<string, string>,
): DocsRenderManifest {
  const sources = currentSourceShas(root, runId)
  return {
    schemaVersion: 1,
    runId,
    renderedAt: nowIso(),
    contractSha256: sources.contract,
    metricsSha256: sources.metrics,
    reqSpecSha256: sources.req_spec,
    files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, sha256Text(content)])),
  }
}

export function writeRenderManifest(root: string, manifest: DocsRenderManifest): string {
  const file = docsRenderPath(root, manifest.runId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  return file
}

export function readRenderManifest(root: string, runId: string): DocsRenderManifest | null {
  return readJsonReport<DocsRenderManifest>(root, runId, DOCS_RENDER_FILE)
}

/** 陈旧度：清单缺失或任一源文件 sha 与当前不一致 => blocker。 */
export function freshnessFindings(root: string, runId: string, manifest: DocsRenderManifest | null): Finding[] {
  if (!manifest) {
    return [
      {
        level: "blocker",
        code: "G01_GATE_EXPECTED",
        rule: "文档陈旧度",
        msg: "缺少文档渲染清单 docs_render.json，无法确认文档由当前契约/规格渲染",
      },
    ]
  }
  const sources = currentSourceShas(root, runId)
  const stale: string[] = []
  if (manifest.contractSha256 !== sources.contract) stale.push("contract")
  if (manifest.metricsSha256 !== sources.metrics) stale.push("metrics")
  if (manifest.reqSpecSha256 !== sources.req_spec) stale.push("req_spec")
  if (manifest.runId !== runId) stale.push("runId")
  if (stale.length === 0) return []
  return [
    {
      level: "blocker",
      code: "G01_GATE_EXPECTED",
      rule: "文档陈旧度",
      msg: `文档落后于契约/规格，需重渲染（差异：${stale.join(",")}）`,
    },
  ]
}

export function writeDocsReport(root: string, runId: string, report: Record<string, unknown>): string {
  const file = docsReportPath(root, runId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  return file
}

export function buildDocs(input: DocsInput): { files: Record<string, string>; findings: Finding[] } {
  const files: Record<string, string> = {
    [DESIGN_DOC_FILES[0]]: doc00(input),
    [DESIGN_DOC_FILES[1]]: doc01(input),
    [DESIGN_DOC_FILES[2]]: doc02(input),
    [DESIGN_DOC_FILES[3]]: doc03(input),
    [DESIGN_DOC_FILES[4]]: doc04(input),
    [DESIGN_DOC_FILES[5]]: doc05(input),
  }
  const findings: Finding[] = []
  for (const file of DESIGN_DOC_FILES) {
    if (!files[file]) {
      findings.push({ level: "blocker", code: "G01_GATE_EXPECTED", rule: "文档", msg: `缺少文档 ${file}` })
    }
  }
  return { files, findings }
}

export function writeDocs(root: string, files: Record<string, string>): string[] {
  const dir = path.join(root, DOCS_DIR)
  fs.mkdirSync(dir, { recursive: true })
  const written: string[] = []
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name)
    fs.writeFileSync(file, content, "utf8")
    written.push(`${DOCS_DIR}/${name}`)
  }
  return written
}

export function readLintReports(root: string, runId: string): LintReport[] {
  const file = path.join(docsReportsDir(root, runId), "lint_report.json")
  if (!fs.existsSync(file)) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
    if (Array.isArray(parsed)) return parsed as LintReport[]
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { reports?: unknown }).reports)) {
      return (parsed as { reports: LintReport[] }).reports
    }
    return []
  } catch {
    return []
  }
}

export function readJsonReport<T>(root: string, runId: string, name: string): T | null {
  const file = path.join(docsReportsDir(root, runId), name)
  if (!fs.existsSync(file)) return null
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T
  } catch {
    return null
  }
}

function resolveArtifact(root: string, relative: string): string {
  const trimmed = relative.replace(/^\.\//, "")
  return exists(root, trimmed) ? trimmed : `${trimmed}（缺失）`
}

/** G7：文档字段 100% 在契约；覆盖率检查用。 */
export function contractColumnCoverage(contract: Contract, text: string): { missing: string[] } {
  const missing: string[] = []
  for (const table of contract.tables) {
    if (!text.includes(table.fqn)) missing.push(table.fqn)
    for (const column of table.columns) {
      if (!text.includes(column.fqn)) missing.push(column.fqn)
    }
  }
  return { missing }
}

/** 追溯矩阵任一单元格为空 -> G7 不通过（5.4）。返回缺项行的人类可读描述。 */
export function matrixGaps(text: string): string[] {
  const gaps: string[] = []
  for (const line of text.split("\n")) {
    if (!line.trim().startsWith("|")) continue
    if (line.includes("---") || line.includes("需求ID")) continue
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim())
    if (cells.length === 0) continue
    const emptyIndexes = cells.map((cell, index) => (cell === "" ? index : -1)).filter((index) => index >= 0)
    if (emptyIndexes.length > 0) {
      gaps.push(`需求 ${cells[0] || "(空)"} 的列 ${emptyIndexes.map((index) => index + 1).join(",")} 为空`)
    }
  }
  return gaps
}

export function docsCoverage(input: DocsInput): { files: Record<string, string>; missingInContracts: string[] } {
  const files = buildDocs(input).files
  return { files, missingInContracts: contractColumnCoverage(input.contract, Object.values(files).join("\n")).missing }
}

export type DocsRenderResult = {
  files: Record<string, string>
  written: string[]
  findings: Finding[]
  manifest: DocsRenderManifest | null
  chapters: ChapterIndex | null
}

/**
 * 组装输入 -> 渲染 -> 写盘 -> 写渲染清单 -> 更新章节索引。
 * G3 契约提交后立即调用一次（设计评审版），G7 再调用一次（最终版）。
 * 章节批准记录按锚定哈希保留：契约结构性变化只会让覆盖该部分的章变 stale。
 */
export function renderDocsForRun(root: string, runId: string, options: { write?: boolean } = {}): DocsRenderResult {
  const { contract, findings: contractFindings } = loadContract(root, runId)
  if (!contract) {
    return { files: {}, written: [], findings: contractFindings, manifest: null, chapters: null }
  }
  const metricsRead = readMetricsFile(metricsPath(root, runId))
  const reqRead = readReqSpec(reqSpecPath(root, runId))
  const input: DocsInput = {
    root,
    runId,
    contract,
    metrics: metricsRead.metrics,
    reqSpec: reqRead.reqSpec,
    lintReports: readLintReports(root, runId),
    testReport: readJsonReport<Record<string, unknown>>(root, runId, "test_report.json"),
    ddlReports:
      readJsonReport<{ reports?: Array<{ file: string; passed: boolean; issues?: unknown[] }> }>(root, runId, "ddl_report.json")
        ?.reports ?? [],
  }
  const { files, findings } = buildDocs(input)
  const write = options.write !== false
  const written = write ? writeDocs(root, files) : []
  const manifest = written.length > 0 ? writeRenderManifest(root, buildRenderManifest(root, runId, files)) : null
  const chapters = buildChapterIndex(runId, contract, files, readChapterIndex(root, runId), sha256File(contractPath(root, runId)))
  if (write) writeChapterIndex(root, chapters)
  return {
    files,
    written,
    findings: [...contractFindings, ...metricsRead.findings, ...reqRead.findings, ...findings],
    manifest,
    chapters,
  }
}
