/** Shared by Tasks List and the composer; current-path promotion never changes pins. */
export function sortAgents<T extends { agent_id: string; name?: string | null; hostname?: string | null; access_role?: string }>(agents: T[]): T[] {
  const name = (agent: T) => agent.name ?? agent.hostname ?? agent.agent_id.slice(0, 8);
  return [...agents].sort((left, right) =>
    Number(left.access_role === 'shared') - Number(right.access_role === 'shared')
    || name(left).localeCompare(name(right), 'zh-CN', { numeric: true, sensitivity: 'base' }));
}

export function newestFirst<T extends { created_at: string; id?: number; pinned_at?: string | null; last_user_message_at?: string | null }>(rows: T[]): T[] {
  return [...rows].sort((left, right) => Number(Boolean(right.pinned_at)) - Number(Boolean(left.pinned_at))
    || String(right.pinned_at ?? '').localeCompare(String(left.pinned_at ?? ''))
    || String(right.last_user_message_at ?? right.created_at).localeCompare(String(left.last_user_message_at ?? left.created_at))
    || (right.id ?? 0) - (left.id ?? 0));
}

export function orderChatsWithSubagents<T extends { chat_id: string; parent_chat_id?: string | null }>(chats: T[]): T[] {
  const byId = new Set(chats.map((chat) => chat.chat_id));
  const children = new Map<string, T[]>();
  for (const chat of chats) {
    if (chat.parent_chat_id && byId.has(chat.parent_chat_id)) {
      const bucket = children.get(chat.parent_chat_id) ?? [];
      bucket.push(chat);
      children.set(chat.parent_chat_id, bucket);
    }
  }
  const ordered: T[] = [];
  const visited = new Set<string>();
  const append = (chat: T) => {
    if (visited.has(chat.chat_id)) return;
    visited.add(chat.chat_id);
    ordered.push(chat);
    children.get(chat.chat_id)?.forEach(append);
  };
  chats.filter((chat) => !chat.parent_chat_id).forEach(append);
  chats.filter((chat) => chat.parent_chat_id && !byId.has(chat.parent_chat_id)).forEach(append);
  // Corrupt/cyclic historical relationships must not hide chats or recurse forever.
  chats.forEach(append);
  return ordered;
}

export function promoteCurrent<T>(items: T[], isCurrent: (item: T) => boolean): T[] {
  return [...items.filter(isCurrent), ...items.filter((item) => !isCurrent(item))];
}
