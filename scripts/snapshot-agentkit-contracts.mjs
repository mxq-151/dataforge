/**
 * Phase 0：为四个 agentkit 拍工具契约与状态文件基线。
 *
 * 只做静态快照，不调用工具、不访问后端：
 * - 工具：名称、描述、args 顶层键、返回值顶层键；
 * - 状态：各 kit 常量/工具中出现的 .json/.md 路径。
 *
 * 用法：
 *   node scripts/snapshot-agentkit-contracts.mjs            # 写入基线
 *   node scripts/snapshot-agentkit-contracts.mjs --check    # 与基线比较，有差异则退出 1
 */
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"

const ROOT = path.resolve(process.cwd())
const KITS = ["req-doc", "data-analysis", "task-diag", "dw-dev"]
const OUT_DIR = path.join(ROOT, "agentkit", "golden", "contracts")

function walk(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue
      walk(full, predicate, out)
    } else if (predicate(full)) {
      out.push(full)
    }
  }
  return out
}

function literalText(node) {
  if (!node) return ""
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => `\${${span.expression.getText()}}${span.literal.text}`).join("")
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return `${literalText(node.left)}${literalText(node.right)}`
  }
  if (ts.isParenthesizedExpression(node)) return literalText(node.expression)
  return node.getText()
}

function objectKeys(node) {
  if (!node || !ts.isObjectLiteralExpression(node)) return []
  return node.properties.map((prop) => {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) return prop.name?.getText() ?? "?"
    if (ts.isSpreadAssignment(prop)) return "..."
    return prop.getText()
  })
}

function returnKeys(expression, keys) {
  if (!expression) return
  if (ts.isParenthesizedExpression(expression)) {
    returnKeys(expression.expression, keys)
    return
  }
  if (ts.isConditionalExpression(expression)) {
    returnKeys(expression.whenTrue, keys)
    returnKeys(expression.whenFalse, keys)
    return
  }
  if (ts.isCallExpression(expression)) {
    const callee = expression.expression.getText()
    if (callee === "JSON.stringify" && expression.arguments[0]) {
      for (const key of objectKeys(expression.arguments[0])) keys.add(key)
    }
    if (callee === "toolResult" && expression.arguments[0]) {
      for (const key of objectKeys(expression.arguments[0])) keys.add(key)
    }
    if (callee === "toolOk" || callee === "ok") {
      keys.add("ok")
      if (expression.arguments[0]) for (const key of objectKeys(expression.arguments[0])) keys.add(key)
    }
    if (callee === "toolFail" || callee === "fail") {
      keys.add("ok")
      keys.add("code")
      keys.add("message")
      if (callee === "fail") keys.add("error")
      if (expression.arguments[0]) for (const key of objectKeys(expression.arguments[0])) keys.add(key)
      if (callee === "toolFail" && expression.arguments[2]) {
        for (const key of objectKeys(expression.arguments[2])) keys.add(key)
      }
    }
    if (callee.endsWith(".stringify") || callee === "stringify") {
      if (expression.arguments[0]) for (const key of objectKeys(expression.arguments[0])) keys.add(key)
    }
  }
}

function snapshotTool(file) {
  const text = fs.readFileSync(file, "utf8")
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const result = { name: path.basename(file, path.extname(file)), description: "", args: [], returns: [] }
  const returnSet = new Set()

  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sf) === "tool" && node.arguments[0]) {
      const config = node.arguments[0]
      if (ts.isObjectLiteralExpression(config)) {
        for (const prop of config.properties) {
          const name = prop.name?.getText()
          if (name === "description" && ts.isPropertyAssignment(prop)) result.description = literalText(prop.initializer)
          if (name === "args" && ts.isPropertyAssignment(prop)) result.args = objectKeys(prop.initializer)
        }
      }
    }
    if (ts.isReturnStatement(node)) returnKeys(node.expression, returnSet)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  result.returns = [...returnSet].sort()
  return result
}

/**
 * req-doc 与 dw-dev 的中间产物已迁到机器级 procs：
 * ~/.dataforge/<host>/procs/<project_code>/（两 kit 共用 index.json 与 runs/<runId>/run.json）。
 * 这里显式列出契约快照的 statePaths，不再从源码里的路径字面量猜测。
 */
const PROC_STATE_PATHS = {
  "req-doc": [
    "index.json",
    "runs/<runId>/run.json",
    "runs/<runId>/req-doc/budget/budget.json",
    "runs/<runId>/req-doc/chapters/sec{N}.json",
    "runs/<runId>/req-doc/child-results/",
    "runs/<runId>/req-doc/decisions/goal-selection.json",
    "runs/<runId>/req-doc/decisions/goals.json",
    "runs/<runId>/req-doc/events.ndjson",
    "runs/<runId>/req-doc/evidence/data-inventory.json",
    "runs/<runId>/req-doc/evidence/data-inventory.summary.json",
    "runs/<runId>/req-doc/inputs/context.json",
    "runs/<runId>/req-doc/reviews/errors.json",
    "runs/<runId>/req-doc/reviews/goal-grounding.json",
    "runs/<runId>/req-doc/reviews/logic-errors.json",
    "runs/<runId>/req-doc/reviews/review-report.md",
    "runs/<runId>/req-doc/reviews/review.json",
    "runs/<runId>/req-doc/revisions/sec{N}/{revision}.json",
    "runs/<runId>/req-doc/state.json",
    "runs/<runId>/req-doc/outputs/delivery-map.json",
    "req-doc/handoff.json",
    "requirement-docs/{NN}_{章节}.md",
    "probes/<probeId>/probe.json",
    "probes/<probeId>/evidence/data-inventory.json",
  ],
  "dw-dev": [
    "index.json",
    "runs/<runId>/run.json",
    "dw-dev/external_tasks.yaml",
    "dw-dev/model_prices.yaml",
    "dw-dev/registry.json",
    "dw-dev/state.json",
    "runs/<runId>/dw-dev/child-results/<agent>.json",
    "runs/<runId>/dw-dev/metrics.yaml",
    "runs/<runId>/dw-dev/refs.json",
    "runs/<runId>/dw-dev/reports/blocked_report.md",
    "runs/<runId>/dw-dev/reports/ddl_report.json",
    "runs/<runId>/dw-dev/reports/docs_chapters.json",
    "runs/<runId>/dw-dev/reports/docs_render.json",
    "runs/<runId>/dw-dev/reports/docs_report.json",
    "runs/<runId>/dw-dev/reports/docs_review.json",
    "runs/<runId>/dw-dev/reports/gate_log.md",
    "runs/<runId>/dw-dev/reports/lint_report.json",
    "runs/<runId>/dw-dev/reports/quality_report.json",
    "runs/<runId>/dw-dev/reports/review_report.json",
    "runs/<runId>/dw-dev/reports/test_report.json",
    "runs/<runId>/dw-dev/req_spec.yaml",
    "runs/<runId>/dw-dev/revisions/index.json",
    "runs/<runId>/dw-dev/revisions/{kind}/{version}{ext}",
    "runs/<runId>/dw-dev/sample/{table}.json",
    "runs/<runId>/dw-dev/summaries/reports.json",
    "runs/<runId>/dw-dev/summaries/usage.json",
    "contracts/schema_contract.{runId}.json",
    "design-docs/00_需求追溯矩阵.md",
    "design-docs/01_数仓设计说明书.md",
    "design-docs/02_指标字典.md",
    "design-docs/03_数据字典.md",
    "design-docs/04_任务依赖与调度.md",
    "design-docs/05_代码头规范符合性报告.md",
  ],
}

function snapshotStatePaths(kit, kitDir) {
  if (PROC_STATE_PATHS[kit]) return [...PROC_STATE_PATHS[kit]].sort()
  const paths = new Set()
  const files = walk(kitDir, (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith("test-helpers.ts"))
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8")
    for (const match of text.matchAll(/["'`]([^"'`\n]*\.(?:json|md))["'`]/g)) {
      const value = match[1]
      if (value.includes("${") || value.startsWith("http")) continue
      if (value.length > 120) continue
      if (value.includes("<") || value.includes("...") || value === ".json" || value.includes(")}")) continue
      // 排除参数描述里的说明文字（含中文标点/空白），只保留真正的路径字面量。
      if (/[\s，。；：]/.test(value)) continue
      paths.add(value)
    }
    for (const match of text.matchAll(/["'`](\.(?:diag|analysisagent|dwagent)\/[^"'`\s]+)["'`]/g)) {
      paths.add(match[1])
    }
  }
  return [...paths].sort()
}

function build() {
  const kits = {}
  for (const kit of KITS) {
    const kitDir = path.join(ROOT, "agentkit", kit)
    const kitJson = JSON.parse(fs.readFileSync(path.join(kitDir, "kit.json"), "utf8"))
    const toolFiles = walk(path.join(kitDir, "tool"), (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    kits[kit] = {
      kitVersion: kitJson.kitVersion,
      tools: toolFiles.map(snapshotTool).sort((a, b) => a.name.localeCompare(b.name)),
      statePaths: snapshotStatePaths(kit, kitDir),
    }
  }
  return { schemaVersion: 1, kits }
}

const next = build()
const raw = `${JSON.stringify(next, null, 2)}\n`

if (process.argv.includes("--check")) {
  let failed = false
  for (const kit of KITS) {
    const file = path.join(OUT_DIR, `${kit}.json`)
    if (!fs.existsSync(file)) {
      console.error(`缺少基线：${path.relative(ROOT, file)}`)
      failed = true
      continue
    }
    const current = `${JSON.stringify({ schemaVersion: 1, kit: next.kits[kit] }, null, 2)}\n`
    const previous = fs.readFileSync(file, "utf8")
    if (current !== previous) {
      console.error(`契约有差异：${path.relative(ROOT, file)}`)
      failed = true
    }
  }
  if (failed) process.exit(1)
  console.log("agentkit 契约与基线一致。")
} else {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  for (const kit of KITS) {
    const payload = { schemaVersion: 1, kit: next.kits[kit] }
    fs.writeFileSync(path.join(OUT_DIR, `${kit}.json`), `${JSON.stringify(payload, null, 2)}\n`)
    console.log(`写入 ${path.relative(ROOT, path.join(OUT_DIR, `${kit}.json`))}`)
  }
}
