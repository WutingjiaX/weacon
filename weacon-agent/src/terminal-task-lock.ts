const mutations = new Map<string, Promise<void>>();

export async function withTerminalTaskLock<T>(taskId: string, work: () => Promise<T>): Promise<T> {
  const previous = mutations.get(taskId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => current);
  mutations.set(taskId, queued);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (mutations.get(taskId) === queued) mutations.delete(taskId);
  }
}
