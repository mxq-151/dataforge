/** 每 ACP 会话懒加载的工作区服务，以及按当前工具调用路由的动态代理。 */
import path from "node:path"
import fs from "node:fs"
import { VdsStore } from "../core/vds/store"
import { OntologyClient } from "../core/gateway/client"
import { compileSchemas, loadSchemas, persistSchemas, type CompiledSchemaSet } from "../core/gateway/schema-sync"
import { extractToEntities, loadLayerCodes, type ExtractResult } from "../core/protocol/extract"
import { DiffWatcher } from "../core/watcher/watcher"
import { EventLog, publishEvent } from "../sdk/event-log"
import type { DshContext } from "../sdk/types"
import { currentAgent } from "../sdk/execution"
import { onSessionRelease } from "../sdk/session-lifecycle"
import {
  backendForCurrentSession,
  hasDataForgeRuntime,
  requireSession,
  resolveWorkspaceForAgent,
  type BackendRunContext,
} from "../sdk/session-context"
import { assertSafeWorkspaceDirectory, assertSafeWorkspaceFile } from "../shared/workspace-paths"
import { ensureWorkspace, workspaceLayout, type PlatformConfig, type WorkspaceLayout } from "../sdk/workspace"
import { atomicWriteFileSync } from "../shared/atomic-file"

interface RuntimeEntry {
  runtime: SessionRuntime
}

const runtimes = new Map<string, RuntimeEntry>()
let eventContext: DshContext | undefined

onSessionRelease(({ acpSessionId, dataforgeSessionId }) => {
  const keys = new Set<string>()
  if (dataforgeSessionId) keys.add(`df:${dataforgeSessionId}`)
  if (acpSessionId) keys.add(`acp:${acpSessionId}`)
  for (const key of keys) {
    const entry = runtimes.get(key)
    if (!entry) continue
    entry.runtime.stop()
    runtimes.delete(key)
  }
})

/** 进程/插件卸载时停止全部 watcher；不删除工作区中的任何持久化数据。 */
export function disposeAllSessionRuntimes(): void {
  for (const [key, entry] of runtimes) {
    entry.runtime.stop()
    runtimes.delete(key)
  }
}

export class SessionRuntime {
  readonly root: string
  readonly layout: WorkspaceLayout
  private readonly config?: Record<string, unknown>
  readonly log: EventLog
  readonly store: VdsStore
  schemas?: CompiledSchemaSet
  private _publishVersion?: number
  watcher?: DiffWatcher
  private schemaSync?: Promise<void>

  constructor(root: string, config?: Record<string, unknown>, private readonly stateKey = "workspace") {
    this.config = config
    this.root = path.resolve(root)
    this.layout = ensureWorkspace(this.root)
    this.log = new EventLog(`${this.layout.vdsDir}/events.jsonl`, this.root)
    this.store = new VdsStore({
      layout: this.layout,
      onEvent: (event) => publishEvent(eventContext, this.log, { type: event.type, ...event.payload }),
    })
    try {
      this.schemas = loadSchemas(this.layout.schemaCache)
    } catch {
      this.schemas = undefined
    }
    assertSafeWorkspaceDirectory(this.root, ".vds/sessions")
    const safeKey = this.stateKey.replace(/[^A-Za-z0-9_.:-]/g, "_")
    const pinFile = assertSafeWorkspaceFile(this.root, `.vds/sessions/${safeKey}.publish.json`)
    try {
      const saved = JSON.parse(fs.readFileSync(pinFile, "utf8")) as { publishVersion?: unknown }
      if (typeof saved.publishVersion === "number") this._publishVersion = saved.publishVersion
    } catch {
      // 尚无持久化钉定。
    }
    if (this._publishVersion === undefined && typeof this.config?.publishVersion === "number") {
      this.publishVersion = this.config.publishVersion
    }
  }

  get publishVersion(): number | undefined {
    return this._publishVersion
  }

  set publishVersion(value: number | undefined) {
    this._publishVersion = value
    if (typeof value !== "number") return
    const safeKey = this.stateKey.replace(/[^A-Za-z0-9_.:-]/g, "_")
    const pinFile = assertSafeWorkspaceFile(this.root, `.vds/sessions/${safeKey}.publish.json`)
    assertSafeWorkspaceDirectory(this.root, ".vds/sessions")
    atomicWriteFileSync(pinFile, `${JSON.stringify({ publishVersion: value, pinnedAt: new Date().toISOString() }, null, 2)}\n`, 0o600)
  }

  async backend(): Promise<BackendRunContext & { publishVersion?: number }> {
    return backendForCurrentSession(this.config)
  }

  async client(): Promise<OntologyClient> {
    const backend = await this.backend()
    if (backend.publishVersion !== undefined) this.publishVersion = backend.publishVersion
    const client = new OntologyClient({ apiHost: backend.apiHost ?? "http://localhost:8082", authToken: backend.authToken })
    void this.syncSchemas(client)
    return client
  }

  async syncSchemas(client?: OntologyClient): Promise<void> {
    if (this.schemaSync) return this.schemaSync
    this.schemaSync = (async () => {
      try {
        const actual = client ?? await this.client()
        const release = await actual.schemaLatest()
        this.schemas = compileSchemas(release)
        persistSchemas(this.layout.schemaCache, this.schemas)
      } catch {
        try {
          this.schemas = loadSchemas(this.layout.schemaCache)
        } catch {
          // 无缓存时由具体工具返回后端/校验问题。
        }
      }
    })()
    return this.schemaSync
  }

  extract(artifact: string, module?: string): ExtractResult {
    return extractToEntities(this.store, {
      artifact,
      module,
      schemas: this.schemas,
      layerCodes: loadLayerCodes(this.layout.ontologyCache),
    })
  }

  validateLocal(artifact: string, module?: string): { violations: ExtractResult["violations"]; errorCount: number } {
    const result = this.extract(artifact, module)
    return { violations: result.violations, errorCount: result.violations.filter((v) => v.level === "error").length }
  }

  startWatcher(): DiffWatcher {
    if (!this.watcher) {
      this.watcher = new DiffWatcher({
        root: this.root,
        store: this.store,
        onEvent: (event) => publishEvent(eventContext, this.log, { type: event.type, ...event.payload }),
      })
      this.watcher.start()
    }
    return this.watcher
  }

  stop(): void {
    this.watcher?.stop()
    this.watcher = undefined
  }
}

function runtimeKey(root: string): { key: string; stateKey: string } {
  const agent = currentAgent()
  const acpId = agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id
  if (hasDataForgeRuntime()) {
    // 发布基线属于 DataForge 会话，而不是会随引擎重启/重建变化的 ACP id。
    const { context } = requireSession(agent)
    return { key: `df:${context.dataforgeSessionId}`, stateKey: context.dataforgeSessionId }
  }
  if (acpId) return { key: `acp:${String(acpId)}`, stateKey: String(acpId) }
  // 独立 CLI/测试没有 ACP id：仍按工作区隔离，避免不同项目共享 store。
  const workspace = path.resolve(root)
  return { key: `workspace:${workspace}`, stateKey: `workspace-${cryptoHash(workspace)}` }
}

function cryptoHash(value: string): string {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) hash = (hash * 31 + value.charCodeAt(index)) >>> 0
  return hash.toString(16)
}

export function runtimeFor(config?: Record<string, unknown>): SessionRuntime {
  const agent = currentAgent()
  const root = resolveWorkspaceForAgent(config, agent)
  const { key, stateKey } = runtimeKey(root)
  const existing = runtimes.get(key)
  if (existing) {
    if (existing.runtime.root !== path.resolve(root)) {
      throw new Error(`E_SESSION_WORKSPACE_MISMATCH: 会话 ${key} 已绑定 ${existing.runtime.root}，不能切换到 ${root}`)
    }
    return existing.runtime
  }
  const runtime = new SessionRuntime(root, config, stateKey)
  runtimes.set(key, { runtime })
  return runtime
}

export function setRuntimeEventContext(ctx: DshContext): void {
  eventContext = ctx
}

function dynamicProxy(resolve: (property: string | symbol) => unknown): any {
  return new Proxy({}, {
    get(_target, property) {
      // Promise/then 检查不能把代理误认为 thenable。
      if (property === "then") return undefined
      return resolve(property)
    },
  })
}

function boundObjectProxy(resolveTarget: () => unknown): any {
  return dynamicProxy((property) => {
    if (typeof property === "symbol") return undefined
    const target = resolveTarget() as Record<string | symbol, unknown>
    if (typeof property === "symbol") return undefined
    const value = target[property]
    return typeof value === "function" ? value.bind(target) : value
  })
}

export function sessionConfig(config?: Record<string, unknown>): PlatformConfig {
  const staticConfig = config ?? {}
  return dynamicProxy((property) => {
    if (property === "workspaceRoot") return runtimeFor(config).root
    if (property === "publishVersion") return runtimeFor(config).publishVersion
    if (property === "apiHost") return staticConfig.apiHost ?? process.env.DATAFORGE_API_HOST ?? "http://localhost:8082"
    if (property === "docsAuthToken" || property === "codeAuthToken") return undefined
    if (typeof property === "symbol") return undefined
    return staticConfig[property]
  }) as PlatformConfig
}

export function sessionStore(config?: Record<string, unknown>): VdsStore {
  return boundObjectProxy(() => runtimeFor(config).store)
}

export function sessionEventLog(config?: Record<string, unknown>): EventLog {
  return boundObjectProxy(() => runtimeFor(config).log)
}

export function sessionCompile(config?: Record<string, unknown>): import("../plugins/df-protocol-compiler").CompileService {
  return dynamicProxy((property) => {
    if (property === "extract") return (artifact: string, module?: string) => runtimeFor(config).extract(artifact, module)
    if (property === "validateLocal") return (artifact: string, module?: string) => runtimeFor(config).validateLocal(artifact, module)
    return undefined
  })
}

export function sessionGateway(config?: Record<string, unknown>): import("../plugins/df-ontology-gateway").OntologyGateway {
  const client = dynamicProxy((property) => {
    if (typeof property === "symbol") return undefined
    return async (...args: unknown[]) => {
      const runtime = runtimeFor(config)
      const actual = await runtime.client()
      const method = (actual as unknown as Record<string, unknown>)[property]
      if (typeof method !== "function") throw new Error(`OntologyClient.${String(property)} 不存在`)
      return (method as (...callArgs: unknown[]) => unknown).apply(actual, args)
    }
  }) as import("../core/gateway/client").OntologyClient
  const staticLog = new EventLog(path.join(process.env.DSH_HOME ?? process.cwd(), "dataforge-plugin-events.jsonl"))
  const staticStore = {} as VdsStore
  // 普通对象 + 方法内延迟解析，避免 Cordis 追踪 Proxy 的任意属性时触发会话解析。
  const gateway = {
    client,
    store: staticStore,
    ctx: eventContext,
    log: staticLog,
    cacheDir: ".ontology-cache",
    schemas: undefined,
    publishVersion: undefined,
    syncSchema: async () => runtimeFor(config).syncSchemas(),
  } as unknown as import("../plugins/df-ontology-gateway").OntologyGateway
  Object.defineProperties(gateway, {
    store: { configurable: true, enumerable: true, get() { return runtimeFor(config).store } },
    log: { configurable: true, enumerable: true, get() { return runtimeFor(config).log } },
    cacheDir: { configurable: true, enumerable: true, get() { return runtimeFor(config).layout.ontologyCache } },
    schemas: { configurable: true, enumerable: true, get() { return runtimeFor(config).schemas } },
    publishVersion: { configurable: true, enumerable: true, get() { return runtimeFor(config).publishVersion } },
  })
  return gateway
}

export function sessionWatcher(config?: Record<string, unknown>): DiffWatcher {
  return dynamicProxy((property) => {
    if (typeof property === "symbol") return undefined
    const watcher = runtimeFor(config).startWatcher()
    const value = (watcher as unknown as Record<string | symbol, unknown>)[property]
    return typeof value === "function" ? value.bind(watcher) : value
  })
}

export function currentSessionContext() {
  return requireSession(currentAgent()).context
}

export function workspaceForCurrentCall(config?: Record<string, unknown>): string {
  return runtimeFor(config).root
}

export { workspaceLayout }
