// Same process-wide scope as the queue drainer; shared by Next route bundles.
const KEY = Symbol.for('weacon.chat-preference-lock');

/** Serialize settings writes and queue dispatch snapshots for one Chat. */
export async function withChatPreferenceLock<T>(chatId: string, operation: () => Promise<T>): Promise<T> {
  const state = globalThis as typeof globalThis & { [KEY]?: Map<string, Promise<void>> };
  const locks = state[KEY] ??= new Map();
  const previous = locks.get(chatId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(chatId, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (locks.get(chatId) === current) locks.delete(chatId);
  }
}
