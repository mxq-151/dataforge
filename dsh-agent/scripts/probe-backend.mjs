/** 真实后端探测：对 dataforge-server 的 /api/ontology/v2/* 端点发只读请求，
 * 记录状态码 / 响应形状（顶层键、类型、样例），用于固化 gateway 客户端。
 *
 * 用法：DF_REAL_BACKEND=1 node scripts/probe-backend.mjs [host]
 * 缺省 host = http://localhost:8082。只发 GET（schema/head/list/detail/快照/precheck），
 * 不做任何写操作。
 */
const host = process.argv[2] ?? process.env.DATAFORGE_API_HOST ?? "http://localhost:8082"
const authHeaders = {}
if (process.env.DF_DOCS_AGENT_TOKEN) authHeaders.Authorization = `Bearer ${process.env.DF_DOCS_AGENT_TOKEN}`

const ENDPOINTS = [
  "/api/ontology/v2/releases/schema/latest",
  "/api/ontology/v2/assets?entityType=Metric&offset=0&limit=2",
  "/api/ontology/v2/assets?offset=0&limit=2",
  "/api/ontology/v2/assets/published?entityType=Metric&offset=0&limit=2",
  "/api/ontology/v2/releases/precheck",
  "/api/ontology/v2/graph/validation",
]

function shape(value, depth = 0) {
  if (depth > 3) return Array.isArray(value) ? `array(${value.length})` : typeof value
  if (value === null) return "null"
  if (Array.isArray(value)) {
    return { array: value.length, sample: value.length > 0 ? shape(value[0], depth + 1) : undefined }
  }
  if (typeof value === "object") {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = shape(v, depth + 1)
    return out
  }
  if (typeof value === "string") return value.length > 60 ? `string(${value.length})` : value
  return value
}

async function probe(pathname) {
  const url = `${host}${pathname}`
  try {
    const res = await fetch(url, { headers: authHeaders })
    const text = await res.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      body = text.slice(0, 200)
    }
    console.log(`\n=== ${pathname} → ${res.status} ${res.headers.get("content-type") ?? ""}`)
    console.log(JSON.stringify(shape(body), null, 2).slice(0, 4000))
    if (res.status === 404) {
      // 尝试无 /api 前缀与 /ontology 直连两种变体
      for (const variant of [pathname.replace("/api", ""), pathname.replace("/api/ontology", "/ontology")]) {
        const r2 = await fetch(`${host}${variant}`, { headers: authHeaders })
        console.log(`  variant ${variant} → ${r2.status}`)
      }
    }
  } catch (error) {
    console.log(`\n=== ${pathname} → ERROR ${error.message}`)
  }
}

console.log(`probing ${host} (DF_REAL_BACKEND=${process.env.DF_REAL_BACKEND ?? "unset"})`)
for (const e of ENDPOINTS) await probe(e)
