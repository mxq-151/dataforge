/**
 * 兼容层：引擎已从 opencode 切换为 dsh。
 *
 * 历史调用方保留此路径即可继续工作；所有实现都在 ./dsh-manager.ts。
 * 新代码请直接 import './dsh-manager.js'。
 */
export * from './dsh-manager.js';
