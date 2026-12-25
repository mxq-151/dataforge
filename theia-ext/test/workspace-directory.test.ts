/**
 * 项目目录缺省自动创建（WorkspaceService）。
 *
 * 覆盖：项目根不存在时自动递归创建（fromUserGesture=false）、
 * 已存在时不重复创建、创建失败不阻断进入项目（仍返回路径并广播）。
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { URI } from '@theia/core/lib/common/uri';
import type { FileService } from '@theia/filesystem/lib/browser/file-service';
import type { ProjectInfo } from '../src/browser/dataforge/types/project';

type WorkspaceModule = typeof import('../src/browser/dataforge/services/workspace-service');

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, String(value));
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => storage.clear(),
  key: (index: number) => Array.from(storage.keys())[index] ?? null,
  get length() {
    return storage.size;
  }
};

const originalWindow = (globalThis as Record<string, unknown>).window;
const originalLocalStorage = (globalThis as Record<string, unknown>).localStorage;

const HOME = '/tmp/dataforge-workspace-test-home';
const PROJECT = { id: 1, code: 'test_project', name: '测试项目' } as ProjectInfo;
const EXPECTED_ROOT = `${HOME}/.dataforge/localhost_8082/warehouse/test_project`;

describe('项目目录不存在时自动创建', () => {
  let WorkspaceServiceClass: WorkspaceModule['WorkspaceService'];
  const existing = new Set<string>();
  const created: { path: string; fromUserGesture?: boolean }[] = [];
  let failCreate = false;

  const fileService = {
    exists: async (uri: URI): Promise<boolean> => existing.has(uri.path.toString()),
    createFolder: async (uri: URI, options?: { fromUserGesture?: boolean }): Promise<undefined> => {
      created.push({ path: uri.path.toString(), fromUserGesture: options?.fromUserGesture });
      if (failCreate) {
        throw new Error('EACCES');
      }
      existing.add(uri.path.toString());
      return undefined;
    }
  } as unknown as FileService;

  before(async () => {
    (globalThis as Record<string, unknown>).window = {
      localStorage: localStorageStub,
      dataforge: { homeDir: async () => HOME }
    };
    (globalThis as Record<string, unknown>).localStorage = localStorageStub;
    const mod = await import('../src/browser/dataforge/services/workspace-service');
    WorkspaceServiceClass = mod.WorkspaceService;
  });

  after(() => {
    (globalThis as Record<string, unknown>).window = originalWindow;
    (globalThis as Record<string, unknown>).localStorage = originalLocalStorage;
  });

  beforeEach(() => {
    existing.clear();
    created.length = 0;
    failCreate = false;
    storage.clear();
  });

  test('目录不存在时创建项目根并把路径设为当前工作区', async () => {
    const service = new WorkspaceServiceClass(fileService);
    const changes: (string | undefined)[] = [];
    service.onDidChangeWorkspaceRoot(root => changes.push(root));

    const root = await service.resolveProjectWorkspace(PROJECT);

    assert.equal(root, EXPECTED_ROOT);
    assert.equal(service.projectWorkspaceRoot, EXPECTED_ROOT);
    assert.equal(service.workspaceRoot, EXPECTED_ROOT);
    assert.deepEqual(
      created.map(call => ({ path: call.path, fromUserGesture: call.fromUserGesture })),
      [{ path: EXPECTED_ROOT, fromUserGesture: false }]
    );
    assert.deepEqual(changes, [EXPECTED_ROOT]);
  });

  test('目录已存在时不重复创建', async () => {
    existing.add(EXPECTED_ROOT);
    const service = new WorkspaceServiceClass(fileService);

    const root = await service.resolveProjectWorkspace(PROJECT);

    assert.equal(root, EXPECTED_ROOT);
    assert.equal(created.length, 0);
  });

  test('创建失败时不阻断进入项目（仍设置目录并广播）', async () => {
    failCreate = true;
    const service = new WorkspaceServiceClass(fileService);
    const changes: (string | undefined)[] = [];
    service.onDidChangeWorkspaceRoot(root => changes.push(root));

    const root = await service.resolveProjectWorkspace(PROJECT);

    assert.equal(root, EXPECTED_ROOT);
    assert.equal(service.projectWorkspaceRoot, EXPECTED_ROOT);
    assert.deepEqual(changes, [EXPECTED_ROOT]);
  });
});
