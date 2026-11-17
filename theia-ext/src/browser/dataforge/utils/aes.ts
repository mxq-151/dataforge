import CryptoJS from 'crypto-js';

/**
 * 与后端 AesUtils.decryptPassword() 共享的对称密钥。
 *
 * 已知限制：对称密钥下发到前端就必然可被提取，前端侧做混淆/拆分都只是提高成本，
 * 不能真正解决。要彻底修复需后端配合（改为 RSA 公钥交换，或只依赖 HTTPS 传输）。
 * 前端单独删除或轮换会直接导致登录失败，因此这里保持与后端一致。
 */
const AES_KEY = 'Bigdata2026AesK@';

/**
 * AES-ECB/PKCS5Padding 加密，密码 + 13位时间戳拼接后加密，Base64 编码
 * 与后端 AesUtils.decryptPassword() 对应
 */
export function aesEncryptWithTimestamp(password: string): string {
  const timestamp = String(Date.now());
  const plainText = password + timestamp;
  const key = CryptoJS.enc.Utf8.parse(AES_KEY);
  const encrypted = CryptoJS.AES.encrypt(plainText, key, {
    mode: CryptoJS.mode.ECB,
    padding: CryptoJS.pad.Pkcs7
  });
  return encrypted.toString();
}
