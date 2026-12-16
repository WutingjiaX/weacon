import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readLocalControl } from '../local-control.js';
import { isLocalProvider, type LocalProvider } from './providers.js';
import { fingerprint, homeRegistrations } from './store.js';

export interface VerifiedLocalSession {
  locatorId: string; bindingFingerprint: string; provider: LocalProvider; sessionId: string;
  providerHome: string; providerHomeKey: string; cwd?: string; transcriptPath?: string;
}

export function verifyLocalSessionProof(proof: string): VerifiedLocalSession {
  const invalid = () => new Error('无效或过期的 Weacon 本地会话凭证，请在当前终端重新发起请求');
  const match = /^([A-Za-z0-9_-]{1,16384})\.([A-Za-z0-9_-]{43})$/.exec(proof);
  const control = readLocalControl();
  if (!match || !control || control.pid !== process.pid || !control.token) throw invalid();
  const [, encoded, signature] = match;
  const expected = createHmac('sha256', control.token).update(encoded).digest('base64url');
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) throw invalid();

  let payload: unknown;
  try { payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); }
  catch { throw invalid(); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid();
  const { bindingFingerprint, provider, providerHomeKey, sessionId, issuedAt, cwd, transcriptPath } = payload as Record<string, unknown>;
  function nativePath(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) && !/[\u0000-\u001f]/u.test(value);
  }
  const now = Date.now();
  if (typeof bindingFingerprint !== 'string' || bindingFingerprint !== control.bindingFingerprint
    || bindingFingerprint !== fingerprint() || !isLocalProvider(provider)
    || typeof providerHomeKey !== 'string' || !/^[a-f0-9]{64}$/.test(providerHomeKey)
    || typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)
    || typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt)
    || issuedAt > now + 5_000 || issuedAt < now - 15 * 60_000
    || (cwd !== undefined && !nativePath(cwd)) || (transcriptPath !== undefined && !nativePath(transcriptPath))) throw invalid();

  const home = homeRegistrations().find((row) => row.provider === provider && row.providerHomeKey === providerHomeKey
    && row.bindingFingerprint === bindingFingerprint);
  if (!home) throw invalid();
  let realHome: string;
  try { realHome = fs.realpathSync(home.providerHome); } catch { throw invalid(); }
  if (realHome !== home.realHome) throw invalid();
  const locatorId = createHash('sha256').update(JSON.stringify([bindingFingerprint, provider, providerHomeKey, sessionId])).digest('hex');
  return { locatorId, bindingFingerprint, provider, sessionId, providerHome: home.providerHome, providerHomeKey, cwd, transcriptPath };
}
