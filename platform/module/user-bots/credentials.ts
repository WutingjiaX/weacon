import 'server-only';

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const FORMAT_VERSION = 'v1';

function encryptionKey(): Buffer {
  const dedicated = process.env.WEACON_BOT_CREDENTIAL_KEY?.trim();
  if (!dedicated || dedicated.length < 32) {
    throw new Error('必须配置 WEACON_BOT_CREDENTIAL_KEY（至少 32 个字符）');
  }
  return createHash('sha256').update(dedicated).digest();
}

export function encryptBotSecret(secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return [FORMAT_VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}

export function decryptBotSecret(value: string): string {
  const [version, iv, tag, encrypted, extra] = value.split('.');
  if (version !== FORMAT_VERSION || !iv || !tag || !encrypted || extra) {
    throw new Error('机器人凭证格式无效');
  }
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
