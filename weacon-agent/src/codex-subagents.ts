type RecordValue = Record<string, unknown>;

export function codexSpawnTargets(item: RecordValue): string[] {
  if (!['collabToolCall', 'collabAgentToolCall'].includes(String(item.type))
    || !['spawn_agent', 'spawnAgent'].includes(String(item.tool))) return [];
  const values = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds : [item.newThreadId ?? item.receiverThreadId];
  return values.filter((value): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(value));
}

/** Only a known parent may introduce descendants into a chat's event stream. */
export function trackCodexChildren(root: string, children: Set<string>, event: RecordValue): boolean {
  const params = event.params as RecordValue | undefined;
  if (!params || (params.threadId !== root && !children.has(String(params.threadId)))) return false;
  const item = params.item as RecordValue | undefined;
  const targets = item ? codexSpawnTargets(item) : [];
  for (const id of targets) if (id !== root) children.add(id);
  return targets.length > 0;
}
