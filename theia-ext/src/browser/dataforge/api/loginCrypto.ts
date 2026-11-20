/**
 * 登录 / 修改密码的密码加密信封（SM2 + SM4 混合加密）。
 *
 * 契约：dataforge-server/docs/login-crypto-contract-sm2-sm4.md
 * - SM4-CBC/PKCS7 加密 UTF-8 JSON 载荷，临时密钥与 IV 每次请求随机生成；
 * - SM2（C1C3C2）加密 SM4 临时密钥；
 * - 公钥按 keyId 缓存，4201（密钥轮换）时强制刷新并仅重试一次；
 * - 任何失败都抛错，不回退明文或旧 AES 算法。
 */
import { sm2, sm4 } from 'sm-crypto';
import { ApiError, request } from './index';
import type { ApiResponse } from './types';

export interface LoginPublicKey {
  algorithm?: string;
  curve?: string;
  cipherMode?: string;
  encoding?: string;
  publicKey: string;
  keyId: string;
  mode: string;
  timestampSkewSeconds?: number;
}

export interface PasswordEnvelope {
  mode: string;
  encryptedKey: string;
  iv: string;
  ciphertext: string;
}

export type LoginCryptoErrorKind = 'public-key' | 'unsupported' | 'encrypt' | 'stale';

/** 可区分的加密失败：公钥获取失败 / 参数不支持 / 加密失败 / 公钥已失效。 */
export class LoginCryptoError extends Error {
  readonly kind: LoginCryptoErrorKind;

  constructor(kind: LoginCryptoErrorKind, message: string) {
    super(message);
    this.name = 'LoginCryptoError';
    this.kind = kind;
  }
}

type CryptoScene = 'login' | 'password';

const sceneLabel = (scene: CryptoScene): string => (scene === 'login' ? '登录' : '密码修改');

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  return out;
}

function isHex(value: string): boolean {
  return value.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(value);
}

let cachedKey: LoginPublicKey | null = null;

/**
 * 获取登录公钥（按 keyId 缓存）。
 * force=true 用于 4201 后的强制刷新；不缓存失败结果。
 */
export async function getLoginPublicKey(force = false): Promise<LoginPublicKey> {
  if (!force && cachedKey) return cachedKey;

  let res: ApiResponse<LoginPublicKey>;
  try {
    res = await request<ApiResponse<LoginPublicKey>>('/api/system/auth/public-key', {
      cache: 'no-store',
      suppressError: true
    });
  } catch (error) {
    throw new LoginCryptoError(
      'public-key',
      `获取加密公钥失败：${error instanceof Error ? error.message : String(error)}`
    );
  }

  const data = res.data;
  if (!data || !data.publicKey || !data.keyId || !data.mode) {
    throw new LoginCryptoError('public-key', '获取加密公钥失败：响应缺少 publicKey / keyId / mode');
  }
  if (data.mode.toUpperCase() !== 'SM2-SM4-CBC') {
    throw new LoginCryptoError('unsupported', `不支持的加密模式：${data.mode}`);
  }
  if (data.cipherMode && data.cipherMode.toUpperCase() !== 'C1C3C2') {
    throw new LoginCryptoError('unsupported', `不支持的 SM2 密文格式：${data.cipherMode}`);
  }
  if (data.encoding && data.encoding.toLowerCase() !== 'hex') {
    throw new LoginCryptoError('unsupported', `不支持的传输编码：${data.encoding}`);
  }
  if (!isHex(data.publicKey) || (data.publicKey.length !== 128 && data.publicKey.length !== 130)) {
    throw new LoginCryptoError('public-key', '获取加密公钥失败：公钥格式非法');
  }

  cachedKey = data;
  return data;
}

/**
 * 生成一次性密码信封：每次调用都重新生成 SM4 密钥、IV 与 nonce。
 * 公钥由服务端返回，不硬编码 mode/算法参数。
 */
export async function createPasswordEnvelope(
  payload: Record<string, string>,
  forceRefreshKey = false
): Promise<PasswordEnvelope> {
  const key = await getLoginPublicKey(forceRefreshKey);
  const publicKey = key.publicKey.length === 128 ? `04${key.publicKey}` : key.publicKey;

  try {
    const sm4Key = randomHex(16);
    const iv = randomHex(16);
    const plain = JSON.stringify({ ...payload, timestamp: Date.now(), nonce: randomHex(16) });
    const ciphertext = sm4.encrypt(plain, sm4Key, { mode: 'cbc', iv });
    // sm2.doEncrypt 只接受字节数组作为载荷；返回的 hex 不含 04 前缀，需要补回
    const encryptedKey = `04${sm2.doEncrypt(hexToBytes(sm4Key), publicKey, 1)}`;
    return { mode: key.mode, encryptedKey, iv, ciphertext };
  } catch (error) {
    throw new LoginCryptoError(
      'encrypt',
      `密码加密失败：${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** 把加密相关错误翻译成可区分、可展示的文案；其它业务错误原样返回。 */
function describeCryptoError(error: unknown, scene: CryptoScene): Error {
  if (error instanceof LoginCryptoError) return error;
  if (error instanceof ApiError) {
    const label = sceneLabel(scene);
    const messages: Record<number, string> = {
      4201: '加密公钥已失效，请刷新页面后重试',
      4202: `${label}请求异常，请重试`,
      4203: `${label}请求格式异常，请刷新页面后重试`,
      4204: '请求已过期，请校正本机时间后重试',
      4205: '请求重复，请重试',
      4206: '不支持的加密模式，请刷新页面后重试'
    };
    const mapped = messages[error.code];
    if (mapped) return new LoginCryptoError(error.code === 4201 ? 'stale' : 'encrypt', mapped);
    return error;
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * 用密码信封提交请求：4201 时强制刷新公钥、重新生成信封并仅重试一次。
 * 4202/4203/4204/4205/4206 不重试，直接返回可区分文案。
 */
export async function submitWithPasswordEnvelope<T>(
  path: string,
  method: 'POST' | 'PUT',
  payload: Record<string, string>,
  scene: CryptoScene,
  extra: Record<string, string> = {}
): Promise<T> {
  const send = async (forceRefreshKey: boolean): Promise<T> => {
    const envelope = await createPasswordEnvelope(payload, forceRefreshKey);
    return request<T>(path, {
      method,
      suppressError: true,
      body: JSON.stringify({ ...extra, ...envelope })
    });
  };

  try {
    return await send(false);
  } catch (error) {
    if (error instanceof ApiError && error.code === 4201) {
      try {
        return await send(true);
      } catch (retryError) {
        throw describeCryptoError(retryError, scene);
      }
    }
    throw describeCryptoError(error, scene);
  }
}
