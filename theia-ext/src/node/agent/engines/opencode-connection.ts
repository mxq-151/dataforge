/**
 * opencode 2.4 的本地连接信息。
 *
 * serve 默认启用 Basic 鉴权；密码只保存在模块内存中，供启动规格和适配器
 * 共用，绝不写入状态、事件或日志。
 */
import { randomBytes } from 'node:crypto';
import { OpenCode } from '@opencode/client';
import type { OpenCodeClient } from '@opencode/client';

const OPENCODE_USERNAME = 'opencode';
const PASSWORDS = new Map<string, string>();
const CLIENTS = new Map<string, OpenCodeClient>();

export function rememberOpencodePassword(baseUrl: string, password = randomBytes(24).toString('base64url')): string {
  PASSWORDS.set(normalizeBaseUrl(baseUrl), password);
  CLIENTS.delete(normalizeBaseUrl(baseUrl));
  return password;
}

export function forgetOpencodePassword(baseUrl: string): void {
  const key = normalizeBaseUrl(baseUrl);
  PASSWORDS.delete(key);
  CLIENTS.delete(key);
}

export function getOpencodePassword(baseUrl: string): string | undefined {
  return PASSWORDS.get(normalizeBaseUrl(baseUrl));
}

export function getOpencodeAuthHeader(baseUrl: string): string | undefined {
  const password = getOpencodePassword(baseUrl);
  if (!password) {
    return undefined;
  }
  return `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${password}`, 'utf8').toString('base64')}`;
}

export function getOpencodeHeaders(baseUrl: string): Record<string, string> {
  const authorization = getOpencodeAuthHeader(baseUrl);
  return authorization ? { authorization } : {};
}

export function getOpencodeClient(baseUrl: string): OpenCodeClient {
  const key = normalizeBaseUrl(baseUrl);
  const existing = CLIENTS.get(key);
  if (existing) {
    return existing;
  }
  const client = OpenCode.make({
    baseUrl: key,
    headers: getOpencodeHeaders(key)
  });
  CLIENTS.set(key, client);
  return client;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}
