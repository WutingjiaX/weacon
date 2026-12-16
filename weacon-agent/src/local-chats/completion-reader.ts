import { sessionJsonlSnapshot } from '../actions/session-file-io.js';
import { validateNativeFile } from './locator.js';
import type { LocalLocator } from './store.js';

/** Fixed native transcript and complete records, with byte offsets for the durable cursor. */
export async function* completionRows(locator: LocalLocator, start: number, signal?: AbortSignal) {
  const file = validateNativeFile(locator);
  yield* sessionJsonlSnapshot(file, { dev: locator.nativeDevice!, ino: locator.nativeInode! }, start, signal);
}
