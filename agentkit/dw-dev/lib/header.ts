/**
 * 代码头解析与强校验（设计文档 3.2 / 第 6 章）。
 *
 * 规则与文档 6 的检查顺序一一对应：块位置、禁用行注释、必填键、@引擎、@依赖、
 * @程序参数、@数据源、@指标编码、@产出表、全文禁止 $[。
 *
 * 与文档偏差：@数据源 的“每个值经 metadata MCP 校验存在”在本机没有元数据服务时
 * 只校验首个值（由 catalog 映射表推导），额外数据源给 warning 而不是 blocker；
 * 判定项返回 unverified 由上层 Gate 处理。
 */
import fs from "node:fs"
import path from "node:path"
import {
  CODE_KIND_ENGINE,
  CODES,
  DEP_RE,
  DDL_DIR,
  ENGINE_ALLOWED_FOR,
  ENGINE_DATASOURCE,
  ENGINES,
  REQUIRED_HEADER_KEYS,
  VAR_RE,
  type Engine,
  type PhysicalEngine,
} from "./constants"
import { assertMetricActive, isKnownTask, taskRecord } from "./registry"
import { codePathOf, dqcPathOf, tableByFqn, tableShortName, type Contract } from "./contract"
import type { ContractTable, Finding, LintIssue, LintReport } from "./schema"

export type ParsedHeader = {
  format: "block" | "python" | "none"
  startLine: number
  endLine: number
  keys: Record<string, string>
  duplicateKeys: string[]
  findings: Finding[]
}

function isPythonPath(file: string): boolean {
  return /\.py$/i.test(file)
}

/**
 * 解析代码头。块必须从第 1~3 行开始；中途出现非 `* @key: value` 行即视为结束。
 */
export function parseHeader(text: string, file = ""): ParsedHeader {
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  const findings: Finding[] = []
  const open = isPythonPath(file) ? '"""' : "/*"
  const close = isPythonPath(file) ? '"""' : "*/"
  const openIndex = lines.slice(0, 3).findIndex((line) => line.includes(open))
  if (openIndex < 0) {
    return {
      format: "none",
      startLine: 0,
      endLine: 0,
      keys: {},
      duplicateKeys: [],
      findings: [
        {
          level: "blocker",
          code: CODES.HEADER_MISSING,
          rule: "代码头位置",
          msg: "文件第 1~3 行内没有块注释代码头（SQL/Scala/Java 用 /*，Python 用 \"\"\"）",
        },
      ],
    }
  }

  const keys: Record<string, string> = {}
  const duplicateKeys: string[] = []
  let endLine = openIndex
  let closed = false
  let currentKey: string | null = null

  for (let index = openIndex; index < lines.length; index += 1) {
    const line = lines[index]
    if (index === openIndex) {
      const after = line.slice(line.indexOf(open) + open.length).trim()
      if (after.includes(close)) {
        endLine = index
        closed = true
        break
      }
      if (!after.startsWith("*")) {
        // 第一行只有 /*，正常
      } else {
        const parsed = parseKeyLine(after)
        if (parsed) {
          assignKey(keys, duplicateKeys, parsed.key, parsed.value)
          currentKey = parsed.key
        }
      }
      continue
    }
    const trimmed = line.trim()
    if (trimmed.startsWith(close) || trimmed.includes(close)) {
      endLine = index
      closed = true
      break
    }
    if (trimmed === "") {
      endLine = index
      continue
    }
    if (/^(?:--|\/\/|#)/.test(trimmed)) {
      findings.push({
        level: "blocker",
        code: CODES.HEADER_FORM,
        rule: "代码头形态",
        msg: `代码头不能使用 --、//、# 行注释（第 ${index + 1} 行）`,
        line: index + 1,
      })
      endLine = index
      break
    }
    const parsed = parseKeyLine(trimmed)
    if (!parsed) {
      // 块注释内的续行（如 @备注 的换行说明）：并入上一个键的值。
      if (trimmed.startsWith("*") && currentKey && keys[currentKey] !== undefined) {
        keys[currentKey] = `${keys[currentKey]} ${trimmed.replace(/^\*\s*/, "")}`.trim()
        endLine = index
        continue
      }
      // 非代码头行：块结束（但要求块必须闭合）
      endLine = index
      break
    }
    assignKey(keys, duplicateKeys, parsed.key, parsed.value)
    currentKey = parsed.key
    endLine = index
  }
  void currentKey

  if (!closed) {
    findings.push({
      level: "blocker",
      code: CODES.HEADER_FORM,
      rule: "代码头闭合",
      msg: `代码头块未闭合（缺少 ${close}）`,
    })
  }

  // 头部之外的 --/@ 不算代码头；这里只检查头部行形态
  for (let index = 0; index < openIndex; index += 1) {
    const trimmed = lines[index].trim()
    if (trimmed !== "" && /^(?:--|\/\/|#)/.test(trimmed)) {
      findings.push({
        level: "blocker",
        code: CODES.HEADER_FORM,
        rule: "代码头形态",
        msg: `块注释之前的第 ${index + 1} 行是行注释，代码头必须从首行块注释开始`,
        line: index + 1,
      })
    }
  }

  return {
    format: isPythonPath(file) ? "python" : "block",
    startLine: openIndex + 1,
    endLine: endLine + 1,
    keys,
    duplicateKeys,
    findings,
  }
}

function parseKeyLine(text: string): { key: string; value: string } | null {
  const match = /^\*?\s*@([^:：\s]+)\s*[:：]\s*(.*)$/.exec(text.trim())
  if (!match) return null
  return { key: match[1], value: match[2].trim() }
}

function assignKey(keys: Record<string, string>, duplicates: string[], key: string, value: string): void {
  if (keys[key] !== undefined) {
    duplicates.push(key)
    keys[key] = `${keys[key]},${value}`
    return
  }
  keys[key] = value
}

export function splitList(value: string | undefined): string[] {
  if (!value) return []
  return value
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

export type LintOptions = {
  root: string
  file: string
  contract?: Contract | null
  /** DDL 目标引擎（从 ddl/{engine}/ 路径取）；代码文件不需要。 */
  ddlEngine?: string
  /** 只校验代码头自身，不查契约/注册表（plugin 写入时使用）。 */
  headerOnly?: boolean
}

function toIssues(findings: Finding[]): LintIssue[] {
  return findings.map((finding) => ({
    line: finding.line ?? 1,
    rule: finding.rule,
    msg: `[${finding.code}] ${finding.msg}`,
    fix: finding.fix,
  }))
}

function relativePath(root: string, file: string): string {
  const absolute = path.isAbsolute(file) ? file : path.resolve(root, file)
  const relative = path.relative(root, absolute)
  return relative.startsWith("..") ? file : relative.split(path.sep).join("/")
}

function pathSegments(relative: string): string[] {
  return relative.split("/")
}

function parseDdlPath(relative: string): { engine: string; dir: string; database: string; table: string } | null {
  const match = /^ddl\/([a-z]+)\/([a-z]+)\/([a-z][a-z0-9]*)\.([a-z][a-z0-9_]*)\.sql$/.exec(relative)
  if (!match) return null
  return { engine: match[1], dir: match[2], database: match[3], table: match[4] }
}

/** 校验单个代码/DDL 文件，返回 lint_report 的 file 级结果。 */
export function lintFile(options: LintOptions): LintReport {
  const { root, file } = options
  const relative = relativePath(root, file)
  const absolute = path.isAbsolute(file) ? file : path.resolve(root, file)
  const text = fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : ""
  const findings: Finding[] = []
  if (!text) {
    findings.push({ level: "blocker", code: CODES.HEADER_MISSING, rule: "文件", msg: `文件不存在或为空：${relative}` })
    return { file: relative, passed: false, issues: toIssues(findings) }
  }

  const header = parseHeader(text, relative)
  findings.push(...header.findings)
  const keys = header.keys

  for (const duplicate of header.duplicateKeys) {
    findings.push({
      level: "blocker",
      code: CODES.HEADER_FORM,
      rule: "键唯一",
      msg: `代码头键 @${duplicate} 重复`,
    })
  }
  for (const required of REQUIRED_HEADER_KEYS) {
    if (!keys[required]) {
      findings.push({
        level: "blocker",
        code: CODES.HEADER_REQUIRED,
        rule: "必填键",
        msg: `缺少必填键 @${required}`,
      })
    }
  }

  // 全文 $[ 禁止（3.2 / 第 6 章规则 6）
  const dollarLines = text
    .split("\n")
    .map((line, index) => ({ line, index: index + 1 }))
    .filter((item) => item.line.includes("$["))
  for (const item of dollarLines.slice(0, 20)) {
    findings.push({
      level: "blocker",
      code: CODES.HEADER_DS_VAR,
      rule: "$[ 变量",
      msg: `代码/DDL 正文禁止 $[...]（DS 时间变量只能出现在 scheduling/）：第 ${item.index} 行`,
      line: item.index,
    })
  }

  const engine = keys["引擎"] as Engine | undefined
  if (engine && !(ENGINES as readonly string[]).includes(engine)) {
    findings.push({
      level: "blocker",
      code: CODES.HEADER_ENGINE,
      rule: "@引擎 枚举",
      msg: `@引擎 ${engine} 不在枚举内`,
    })
  }

  if (keys["备注"] && /M_[A-Z][A-Z0-9_]{3,}/.test(keys["备注"])) {
    findings.push({
      level: "blocker",
      code: CODES.HEADER_METRIC,
      rule: "@备注",
      msg: "@备注 只作人读描述，不得承载指标编码",
    })
  }

  const dependency = keys["依赖"]
  if (dependency && !DEP_RE.test(dependency)) {
    findings.push({
      level: "blocker",
      code: CODES.HEADER_DEP,
      rule: "@依赖 格式",
      msg: `@依赖 必须是 无 或 {project}.{task} 逗号列表：${dependency}`,
    })
  }

  const params = keys["程序参数"]
  if (params) {
    const tokens = params.split(/\s+/).filter(Boolean)
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]
      if (!token.startsWith("--")) continue
      const value = tokens[index + 1]
      if (!value || value.startsWith("--")) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_VAR,
          rule: "@程序参数",
          msg: `${token} 缺少取值`,
        })
        continue
      }
      if (/\d{4}-?\d{2}-?\d{2}|\d{8}/.test(value) && !VAR_RE.test(value)) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_VAR,
          rule: "@程序参数 时间值",
          msg: `${token} 的时间值必须写成 \${变量名}，不能写死 ${value}`,
        })
      }
    }
    // 正文同名参数大小写一致（参数名必须在代码头之外的正文出现）
    const body = text.split("\n").slice(header.endLine).join("\n")
    for (const token of tokens.filter((item) => item.startsWith("--"))) {
      const name = token.slice(2)
      if (name && !body.includes(name)) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_VAR,
          rule: "@程序参数 正文一致",
          msg: `@程序参数 ${token} 在正文中没有同名引用`,
        })
      }
    }
  }

  if (options.headerOnly) {
    return { file: relative, passed: findings.every((item) => item.level !== "blocker"), engine, issues: toIssues(findings) }
  }

  const contract = options.contract ?? null
  const segments = pathSegments(relative)
  const isDdl = segments[0] === DDL_DIR
  const ddlInfo = isDdl ? parseDdlPath(relative) : null

  if (isDdl) {
    if (!ddlInfo) {
      findings.push({
        level: "blocker",
        code: CODES.DDL_FILENAME,
        rule: "DDL 路径",
        msg: `DDL 路径必须是 ddl/{engine}/{layer|realtime|batch}/{database}.{table}.sql：${relative}`,
      })
    } else {
      if (engine && engine !== ddlInfo.engine) {
        findings.push({
          level: "blocker",
          code: CODES.DDL_ENGINE,
          rule: "@引擎 与目录",
          msg: `DDL 目录引擎 ${ddlInfo.engine} 与 @引擎 ${engine} 不一致`,
        })
      }
      const expectedTableFqn = `dw.${ddlInfo.database}.${ddlInfo.table}`
      if (keys["产出表"] && keys["产出表"] !== expectedTableFqn) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_OUTPUT,
          rule: "@产出表 与文件名",
          msg: `@产出表 ${keys["产出表"]} 与文件名推导的 ${expectedTableFqn} 不一致`,
        })
      }
      if (contract && !tableByFqn(contract, expectedTableFqn)) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_OUTPUT,
          rule: "@产出表 登记",
          msg: `DDL 表 ${expectedTableFqn} 未在契约中登记`,
        })
      }
      const expectedDatasource = ENGINE_DATASOURCE[ddlInfo.engine as PhysicalEngine]
      if (expectedDatasource && splitList(keys["数据源"])[0] !== expectedDatasource) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_DATASOURCE,
          rule: "@数据源 一致",
          msg: `DDL 目标引擎 ${ddlInfo.engine} 的 @数据源 必须是 ${expectedDatasource}`,
        })
      }
    }
  } else {
    // 代码文件：@产出表 必须在契约；路径 layer/domain、文件名、produced_by 三方一致
    const outputFqn = keys["产出表"]
    let table: ContractTable | null = null
    if (outputFqn && contract) {
      table = tableByFqn(contract, outputFqn)
      if (!table) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_OUTPUT,
          rule: "@产出表 登记",
          msg: `@产出表 ${outputFqn} 未在契约中登记`,
        })
      }
    }
    if (outputFqn && outputFqn.split(".").length !== 3) {
      findings.push({
        level: "blocker",
        code: CODES.HEADER_OUTPUT,
        rule: "@产出表 FQN",
        msg: `@产出表 必须是三段 FQN：${outputFqn}`,
      })
    }
    if (table) {
      const allowed = ENGINE_ALLOWED_FOR[table.physical_engine] ?? []
      if (engine && !allowed.includes(engine)) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_ENGINE,
          rule: "@引擎 与物理引擎",
          msg: `${table.fqn} 的主引擎是 ${table.physical_engine}，@引擎 只能是 ${allowed.join("/")}`,
        })
      }
      const stackDir = segments[1]
      const stackEngines = CODE_KIND_ENGINE[stackDir]
      if (engine && stackEngines && !stackEngines.includes(engine)) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_ENGINE,
          rule: "@引擎 与代码目录",
          msg: `code/${stackDir}/ 目录只允许 @引擎 ${stackEngines.join("/")}，实际 ${engine}`,
        })
      }
      // 代码 @数据源 由物理引擎决定（3.1A 映射的引擎侧唯一真源）；
      // hive 主引擎含 kyuubi/spark-sql/hive，均映射 dw_hive。
      const expectedDatasource = ENGINE_DATASOURCE[table.physical_engine]
      if (expectedDatasource && splitList(keys["数据源"])[0] !== expectedDatasource) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_DATASOURCE,
          rule: "@数据源 一致",
          msg: `${table.fqn} 的物理引擎是 ${table.physical_engine}，@数据源 首值必须是 ${expectedDatasource}`,
        })
      }
      const relativeLayer = segments[2]
      const relativeDomain = segments[3]
      if (relativeLayer && relativeLayer !== table.layer && relativeLayer !== "realtime" && relativeLayer !== "batch") {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_OUTPUT,
          rule: "路径 layer",
          msg: `代码路径 layer ${relativeLayer} 与 @产出表 layer ${table.layer} 不一致`,
        })
      }
      if (relativeDomain && relativeDomain !== table.domain) {
        findings.push({
          level: "blocker",
          code: CODES.HEADER_OUTPUT,
          rule: "路径 domain",
          msg: `代码路径 domain ${relativeDomain} 与 @产出表 domain ${table.domain} 不一致`,
        })
      }
      const fileName = path.basename(relative).replace(/\.[^.]+$/, "")
      const isDqc = fileName.endsWith("_dqc")
      if (!isDqc) {
        if (fileName !== tableShortName(table)) {
          findings.push({
            level: "blocker",
            code: CODES.HEADER_OUTPUT,
            rule: "任务名=文件名",
            msg: `代码文件名 ${fileName} 必须等于表名 ${tableShortName(table)}`,
          })
        }
        if (table.produced_by && !table.produced_by.endsWith(`.${fileName}`)) {
          findings.push({
            level: "blocker",
            code: CODES.CONTRACT_PRODUCER,
            rule: "produced_by 一致",
            msg: `契约 produced_by ${table.produced_by} 与代码文件名 ${fileName} 不一致`,
          })
        }
        if (relative !== codePathOf(table)) {
          findings.push({
            level: "warning",
            code: CODES.HEADER_OUTPUT,
            rule: "代码路径",
            msg: `代码路径 ${relative} 与期望 ${codePathOf(table)} 不同（G4 期望产物按 code_path）`,
          })
        }
      } else if (relative !== dqcPathOf(table)) {
        findings.push({
          level: "warning",
          code: CODES.HEADER_OUTPUT,
          rule: "DQC 路径",
          msg: `DQC 路径 ${relative} 与期望 ${dqcPathOf(table)} 不同`,
        })
      }
    }

    // @依赖 存在性（规则 5）
    if (dependency && dependency !== "无") {
      for (const item of splitList(dependency)) {
        const [project, task] = item.split(".")
        if (!project || !task) continue
        if (!isKnownTask(root, project, task)) {
          findings.push({
            level: "blocker",
            code: CODES.HEADER_DEP,
            rule: "@依赖 存在性",
            msg: `依赖 ${item} 不在 task_registry(active) 或 external_tasks.yaml 白名单`,
          })
        }
      }
    }
  }

  // @指标编码（规则 8）
  for (const code of splitList(keys["指标编码"])) {
    findings.push(...assertMetricActive(root, code))
  }

  // @数据源 额外值：只给 warning
  const datasources = splitList(keys["数据源"])
  for (const datasource of datasources.slice(1)) {
    if (!Object.values(ENGINE_DATASOURCE).includes(datasource)) {
      findings.push({
        level: "warning",
        code: CODES.HEADER_DATASOURCE,
        rule: "@数据源 额外值",
        msg: `额外数据源 ${datasource} 不在内置映射表；需 metadata 服务校验存在性`,
      })
    }
  }

  const blockers = findings.filter((item) => item.level === "blocker")
  return {
    file: relative,
    passed: blockers.length === 0,
    engine,
    issues: toIssues(findings).slice(0, 50),
  }
}

/** 代码头里的任务名（文件名去扩展名）。 */
export function taskNameOf(file: string): string {
  return path.basename(file).replace(/\.[^.]+$/, "")
}

/** 校验 @依赖 与 produced_by 的 project 是否匹配（工具层复用）。 */
export function producerProject(root: string, file: string, fallback = "dw_project"): string {
  const relative = relativePath(root, file)
  const record = taskRecord(root, taskNameOf(relative))
  return record?.project ?? fallback
}
