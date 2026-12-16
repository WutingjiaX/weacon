import crypto from 'node:crypto';
import { fingerprint, homeRegistrations, readLocator, type LocalProvider } from './store.js';
import { isLocalProvider } from './providers.js';

/** Explicit native identity only: a cwd never implies the currently active conversation. */
export function localSessionContext(provider: LocalProvider, sessionId: string, providerHome: string): { chatId: string; taskId: string; provider: LocalProvider } {
  if (!isLocalProvider(provider) || !/^[a-zA-Z0-9_-]{8,128}$/.test(sessionId)) throw new Error('invalid native session identity');
  const registration = homeRegistrations().find((row) => row.provider === provider && row.providerHome === providerHome && row.bindingFingerprint === fingerprint());
  if (!registration) throw new Error('local Provider Home is not registered');
  const locatorId = crypto.createHash('sha256').update(JSON.stringify([registration.bindingFingerprint, provider, registration.providerHomeKey, sessionId])).digest('hex');
  const locator = readLocator(locatorId);
  if (!locator.chatId || !locator.taskId) throw new Error('local session is not registered on Weacon yet');
  return { chatId: locator.chatId, taskId: locator.taskId, provider: locator.provider };
}
