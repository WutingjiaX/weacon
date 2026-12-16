const cache = new Map<string, { expires: number; supported: Promise<boolean> }>();

export async function supportsTurnContext(key: string, probe: () => Promise<boolean>): Promise<boolean> {
  const entry = cache.get(key);
  if (entry && entry.expires > Date.now()) return entry.supported;
  if (cache.size >= 500) cache.clear();
  const supported = probe().catch((error: unknown) => { cache.delete(key); throw error; });
  cache.set(key, { expires: Date.now() + 60_000, supported });
  return supported;
}


function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A Provider override takes precedence over the Agent-wide adapter capability. */
export function turnContextSupported(result: unknown, actionType: string): boolean {
  const capability = record(result);
  const provider = actionType === 'task-chat-send' ? 'claude-code' : actionType.replace('task-chat-send-', '');
  const specific = record(record(capability.providers)[provider]);
  return specific.turnContext === undefined ? capability.turnContext === 1 : specific.turnContext === 1;
}
