/**
 * 持久化 Store（Theia 版）。
 *
 * 原实现把数据写到 Electron 主进程 userData/df-stores/<file>.json（经 window.dataforge IPC）。
 * Theia 渲染进程没有该桥，这里按 session.ts 的既有做法改用 localStorage 持久化，
 * 并保持原文件完全一致的 Store API（load/get/snapshot/set/delete/save），
 * 让使用方（AIPanel、fileReviewStore、syncedStore 等）可以原样 import。
 */
type StoreData = Record<string, unknown>;

const STORAGE_PREFIX = 'dataforge_store:';

export class Store {
  private static cache = new Map<string, Store>();
  private data: StoreData = {};
  private loaded = false;
  private readonly key: string;

  private constructor(key: string) {
    this.key = key;
  }

  static async load(key: string): Promise<Store> {
    let store = Store.cache.get(key);
    if (!store) {
      store = new Store(key);
      Store.cache.set(key, store);
    }
    await store.ensureLoaded();
    return store;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = window.localStorage.getItem(STORAGE_PREFIX + this.key);
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      this.data = parsed && typeof parsed === 'object' ? (parsed as StoreData) : {};
    } catch {
      this.data = {};
    }
    this.loaded = true;
  }

  private persist(): void {
    try {
      window.localStorage.setItem(STORAGE_PREFIX + this.key, JSON.stringify(this.data));
    } catch {
      // 持久化失败静默，与 Electron 版 fire-and-forget 语义一致
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.data[key] as T | undefined;
  }

  /**
   * 返回当前全部数据的浅拷贝快照。
   * 供需要一次性预热本地缓存的调用方（如 SyncedStore）使用；
   * 返回副本以免外部改动绕过持久化直接污染内部数据。
   */
  async snapshot(): Promise<Record<string, unknown>> {
    await this.ensureLoaded();
    return { ...this.data };
  }

  async set(key: string, value: unknown): Promise<void> {
    this.data[key] = value;
    this.persist();
  }

  async delete(key: string): Promise<boolean> {
    const had = key in this.data;
    if (had) {
      delete this.data[key];
      this.persist();
    }
    return had;
  }

  async save(): Promise<void> {
    this.persist();
  }
}
