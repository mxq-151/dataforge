/**
 * 文件浏览器 / 存储配置领域服务。
 */

import { fileExplorerApi } from '../api/fileExplorer';
import type { StorageConfig } from '../api/fileExplorer';
import type { ApiResponse, PageResult } from '../api/types';

export const fileExplorerService = {
  listStorageConfigs(current = 1, size = 100): Promise<ApiResponse<PageResult<StorageConfig>>> {
    return fileExplorerApi.getStorageConfigList(current, size);
  },

  listAllStorageConfigs(): Promise<ApiResponse<StorageConfig[]>> {
    return fileExplorerApi.getAllStorages();
  },

  listFiles(storageType: string, path: string, configId?: number) {
    return fileExplorerApi.listFiles(storageType, path, configId);
  },

  createDirectory(storageType: string, parentPath: string, name: string, configId?: number) {
    return fileExplorerApi.createDirectory(storageType, parentPath, name, configId);
  },

  removeFile(storageType: string, path: string, configId?: number) {
    return fileExplorerApi.deleteFile(storageType, path, configId);
  },

  renameFile(storageType: string, path: string, newName: string, configId?: number) {
    return fileExplorerApi.renameFile(storageType, path, newName, configId);
  },

  uploadFile(storageType: string, path: string, file: File, configId?: number) {
    return fileExplorerApi.uploadFile(storageType, path, file, configId);
  },

  previewFile(storageType: string, path: string, configId?: number): Promise<Blob> {
    return fileExplorerApi.previewFile(storageType, path, configId);
  },

  downloadFile(storageType: string, path: string, configId?: number): Promise<Blob> {
    return fileExplorerApi.downloadFile(storageType, path, configId);
  },

  createStorage(data: Partial<StorageConfig>) {
    return fileExplorerApi.createStorage(data);
  },

  updateStorage(data: Partial<StorageConfig>) {
    return fileExplorerApi.updateStorage(data);
  },

  removeStorage(id: number) {
    return fileExplorerApi.deleteStorage(id);
  },

  testStorageConnection(id: number) {
    return fileExplorerApi.testStorageConnection(id);
  },

  listStorageTypeOptions(): Promise<ApiResponse<string[]>> {
    return fileExplorerApi.getStorageTypeOptions();
  }
};

export default fileExplorerService;
