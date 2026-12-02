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
const KITS = ["req-doc", "data-analysis", "task-diag", "dw-dev", "ontology-modeler", "qa"]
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
    "runs/<runId>/req-doc/evidence/alignment.json",
    "runs/<runId>/req-doc/evidence/reasoning-{intent}.json",
    "runs/<runId>/req-doc/evidence/push-receipt.json",
    "runs/<runId>/req-doc/reviews/review.json",
    "runs/<runId>/req-doc/reviews/review-report.md",
    "runs/<runId>/req-doc/outputs/domains/{dirName}/delivery-map.json",
    "runs/<runId>/req-doc/outputs/handoff-history/{handoffId}.json",
    "runs/<runId>/req-doc/outputs/history/{dirName}/{timestamp}.md",
    "req-doc/handoff.json",
    "requirement-docs/{dirName}/{dirName}_开发需求.md",
    "requirement-docs/{dirName}/requirement-spec.json",
  ],
  "dw-dev": [
    "index.json",
    "runs/<runId>/run.json",
    "dw-dev/state.json",
    "dw-dev/handoff.json",
    "runs/<runId>/dw-dev/evidence/intake.json",
    "runs/<runId>/dw-dev/evidence/context.json",
    "runs/<runId>/dw-dev/evidence/alignment.json",
    "runs/<runId>/dw-dev/evidence/model.json",
    "runs/<runId>/dw-dev/evidence/contract.json",
    "runs/<runId>/dw-dev/evidence/ddl.json",
    "runs/<runId>/dw-dev/evidence/codegen.json",
    "runs/<runId>/dw-dev/evidence/test-report.json",
    "runs/<runId>/dw-dev/evidence/check-report.json",
    "runs/<runId>/dw-dev/evidence/writeback-plan.json",
    "runs/<runId>/dw-dev/evidence/writeback-receipt.json",
    "runs/<runId>/dw-dev/evidence/reopen.json",
    "runs/<runId>/dw-dev/evidence/handoff.json",
    "dw/{domain}/dw-contract.json",
    "dw/{domain}/ddl/{name}.sql",
    "dw/{domain}/ddl/ddl-manifest.json",
    "dw/{domain}/code/{job}.sql",
    "dw/{domain}/code/{job}.py",
    "dw/{domain}/code/codegen-manifest.json",
    "dw/{domain}/tests/{job}.test.sql",
    "dw/{domain}/tests/test-report.json",
    "dw/{domain}/{domain}_数仓设计.md",
    "dw/{domain}/writeback/writeback-manifest.json",
    "dw/{domain}/writeback/writeback-receipt.json",
  ],
  "data-analysis": [
    "index.json",
    "runs/<runId>/run.json",
    "data-analysis/state.json",
    "data-analysis/handoff.json",
    "runs/<runId>/data-analysis/evidence/dataset.json",
    "runs/<runId>/data-analysis/evidence/draft-{n}.json",
    "analysis/{runId}_{question}.md",
  ],
  // 纯计算套件：阶段规划、阶段上下文组装、合并都在工具入参/返回值里完成，不落状态文件。
  "ontology-modeler": [],
  // 问数套件：run 状态与证据都落工作区 .qaagent/runs/<runId>/，工具只能经 io 层写入。
  "qa": [
    ".qaagent/runs/<runId>/run.json",
    ".qaagent/runs/<runId>/evidence/retrieve-{n}.json",
    ".qaagent/runs/<runId>/evidence/metric-contract.json",
    ".qaagent/runs/<runId>/evidence/reasoning-{intent}.json",
    ".qaagent/runs/<runId>/evidence/plan.json",
    ".qaagent/runs/<runId>/evidence/sql.json",
    ".qaagent/runs/<runId>/evidence/query.sql",
    ".qaagent/runs/<runId>/evidence/validation-{n}.json",
    ".qaagent/runs/<runId>/evidence/result-sample.json",
    ".qaagent/runs/<runId>/evidence/answer.json",
    ".qaagent/runs/<runId>/evidence/answer.md",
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
