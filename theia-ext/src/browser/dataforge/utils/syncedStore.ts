import { Store } from '../bridge/store';

/**
 * 同步读写的持久化外观，基于 bridge/store（`localStorage` 的 `dataforge_store:<file>` 键）。
 *
 * 用途：把一批同源数据（如执行历史）按文件聚到一把键下，一次预热进内存、同步读写，
 * 写操作自动异步落盘（fire-and-forget），调用方无需逐个改成 await。
 *
 * **安全边界（别被名字误导）**：Theia 渲染进程没有 Electron 主进程的 store 桥，
 * 这里的 `Store` 就是 localStorage 的封装——不加密、不做进程隔离。所以放在这里的
 * 登录凭据、API Key 依然是**明文 localStorage**，任何页面脚本都能读到；
 * 需要真正隔离时必须另走后端或系统钥匙串，不要指望本类提供安全性。
 *
 * 机制：init() 时把该文件的全部数据预热进内存；此后 get/set/delete 均同步操作内存。
 * 注意：init() 完成前 get 一律返回 undefined，调用方应等 ready 后再读。
 */
export class SyncedStore {
  private store: Store | null = null;
  private cache: Record<string, unknown> = {};
  private ready = false;
  /** 缓存 init 的 Promise：并发调用时共享同一次加载，避免后调用者读到尚未填充的空缓存 */
  private initPromise: Promise<void> | null = null;

  constructor(private readonly file: string) {}

  /** 加载磁盘数据到内存。可重复调用，幂等。 */
  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit();
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    try {
      this.store = await Store.load(this.file);
      const disk = await this.store.snapshot();
      // init 是异步的，期间可能已经有同步写入（那时 store 尚未就绪，只落到了 cache）。
      // 若直接整体覆盖 cache，这些早期写入会被静默丢弃——合并时以内存写入为准，
      // 并把它们补写回磁盘，保证不丢。
      const pending = this.cache;
      this.cache = { ...disk, ...pending };
      for (const [k, v] of Object.entries(pending)) {
        void this.store.set(k, v);
      }
    } catch {
      // Store 不可用时降级为纯内存，不影响主流程（保留 init 期间已写入的 cache）
    }
    this.ready = true;
  }

  /** 数据是否已就绪（未就绪时读取会拿到空值） */
  get isReady(): boolean {
    return this.ready;
  }

  get<T>(key: string): T | undefined {
    return this.cache[key] as T | undefined;
  }

  set(key: string, value: unknown): void {
    this.cache[key] = value;
    void this.store?.set(key, value);
  }

  delete(key: string): void {
    delete this.cache[key];
    void this.store?.delete(key);
  }
}

/** 按文件缓存 SyncedStore 实例，避免同一文件重复加载 */
const registry = new Map<string, SyncedStore>();

export function getSyncedStore(file: string): SyncedStore {
  let s = registry.get(file);
  if (!s) {
    s = new SyncedStore(file);
    registry.set(file, s);
  }
  return s;
}
