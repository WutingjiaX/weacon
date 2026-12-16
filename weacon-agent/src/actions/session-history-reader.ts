import { locatePiSessionFile } from '../local-chats/native-pi.js';
import { readPiFileHistory } from './pi-session-history.js';
import { resourcesRoot } from '../identity.js';
import { readClaudeSessionHistory, readCodexSessionHistory, readTraexSessionHistory, type NativeSessionHistory } from './session-history.js';
import { HistoryWorkerRequired, withSessionHistorySnapshot } from './session-history-jsonl.js';
import { HistoryWorkerQueue } from './session-history-jobs.js';

export interface NativeHistoryRequest {
  provider: 'claude-code' | 'codex' | 'traex' | 'pi';
  sessionId: string;
  home: string;
  chatId: string;
  resourceRoot?: string;
}

export function readNativeHistorySync(input: NativeHistoryRequest): NativeSessionHistory {
  if (input.provider === 'pi') {
    const file = locatePiSessionFile(input.sessionId, input.home);
    if (!file) throw new Error('native Pi session unavailable');
    const history = readPiFileHistory(file, input.chatId, input.sessionId);
    return { source: 'native-session', sessionId: input.sessionId, sessionPath: file, events: history.events };
  }
  const read = input.provider === 'claude-code' ? readClaudeSessionHistory
    : input.provider === 'codex' ? readCodexSessionHistory : readTraexSessionHistory;
  return read(input.sessionId, input.home, input.chatId, input.resourceRoot);
}

const queue = new HistoryWorkerQueue();
const pending = new Map<string, Promise<NativeSessionHistory>>();

/** Shared action entrypoint. Small snapshots retain the existing synchronous path. */
export function readNativeSessionHistory(request: NativeHistoryRequest): Promise<NativeSessionHistory> {
  const input = { ...request, resourceRoot: request.resourceRoot ?? resourcesRoot() };
  const key = JSON.stringify([input.provider, input.home, input.sessionId, input.chatId, input.resourceRoot]);
  const existing = pending.get(key);
  if (existing) return existing;
  const promise = Promise.resolve().then(() => {
    try {
      return withSessionHistorySnapshot(() => readNativeHistorySync(input), true);
    } catch (error) {
      if (!(error instanceof HistoryWorkerRequired)) throw error;
      return queue.run(key, input);
    }
  }).finally(() => { pending.delete(key); });
  pending.set(key, promise);
  return promise;
}
