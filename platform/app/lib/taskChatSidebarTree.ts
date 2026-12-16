export interface TaskSidebarTreeChat {
  chat_id: string;
  parent_chat_id?: string | null;
  tree_parent_chat_id?: string | null;
  tree_has_children?: boolean;
}

export function getTaskSidebarParentId(chat: TaskSidebarTreeChat): string | null {
  return chat.tree_parent_chat_id === undefined ? chat.parent_chat_id ?? null : chat.tree_parent_chat_id;
}

export function mergeTaskSidebarChats<T extends TaskSidebarTreeChat>(
  roots: readonly T[],
  subtrees: Readonly<Record<string, readonly T[] | undefined>>,
): T[] {
  // The independently polled root rows have the latest metadata and define which subtrees remain in scope.
  const merged = new Map(roots.map((chat) => [chat.chat_id, chat]));
  const rootIds = new Set(merged.keys());
  for (const root of roots) {
    const subtree = subtrees[root.chat_id];
    if (!subtree || root.tree_has_children === false) continue;
    const children = new Map<string, string[]>();
    for (const chat of subtree) {
      // A newly promoted root takes its entire branch out of this older snapshot.
      if (rootIds.has(chat.chat_id)) continue;
      const parentId = getTaskSidebarParentId(chat);
      if (!parentId) continue;
      const siblings = children.get(parentId);
      if (siblings) siblings.push(chat.chat_id);
      else children.set(parentId, [chat.chat_id]);
    }
    const reachable = new Set([root.chat_id]);
    const pending = [root.chat_id];
    for (let index = 0; index < pending.length; index += 1) {
      for (const childId of children.get(pending[index]) ?? []) {
        if (reachable.has(childId)) continue;
        reachable.add(childId);
        pending.push(childId);
      }
    }
    for (const chat of subtree) {
      if (reachable.has(chat.chat_id) && !merged.has(chat.chat_id)) merged.set(chat.chat_id, chat);
    }
  }
  return [...merged.values()];
}

export function buildTaskSidebarTree<T extends TaskSidebarTreeChat>(
  chats: readonly T[],
  expanded: Readonly<Record<string, boolean>>,
) {
  const byId = new Map(chats.map((chat) => [chat.chat_id, chat]));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const chat of byId.values()) {
    const parentId = getTaskSidebarParentId(chat);
    if (!parentId || parentId === chat.chat_id || !byId.has(parentId)) {
      roots.push(chat);
      continue;
    }
    const siblings = children.get(parentId);
    if (siblings) siblings.push(chat);
    else children.set(parentId, [chat]);
  }

  const orderedChats: T[] = [];
  const visibleChats: T[] = [];
  const parentById = new Map<string, string>();
  const rootById = new Map<string, string>();
  const hasChildren = new Set<string>();
  const visited = new Set<string>();
  type Pending = { chat: T; parentId: string | null; visible: boolean };

  function append(root: T) {
    if (visited.has(root.chat_id)) return;
    const pending: Pending[] = [{ chat: root, parentId: null, visible: true }];
    while (pending.length) {
      const { chat, parentId, visible } = pending.pop()!;
      const chatId = chat.chat_id;
      if (visited.has(chatId)) continue;
      visited.add(chatId);
      rootById.set(chatId, root.chat_id);
      orderedChats.push(chat);
      if (visible) visibleChats.push(chat);
      if (parentId) {
        parentById.set(chatId, parentId);
        hasChildren.add(parentId);
      }
      if (chat.tree_has_children) hasChildren.add(chatId);
      const descendants = children.get(chatId);
      if (!descendants) continue;
      const childrenVisible = visible && expanded[chatId] === true;
      for (let index = descendants.length - 1; index >= 0; index -= 1) {
        pending.push({ chat: descendants[index], parentId: chatId, visible: childrenVisible });
      }
    }
  }

  roots.forEach(append);
  // If historical rows form a cycle, start one display branch without the closing edge.
  for (const chat of byId.values()) append(chat);
  return { orderedChats, visibleChats, parentById, rootById, hasChildren };
}

export function limitTaskSidebarRoots<T extends TaskSidebarTreeChat>(orderedVisibleChats: readonly T[], maxRoots: number) {
  const chats: T[] = [];
  const seen = new Set<string>();
  const included = new Set<string>();
  let roots = 0;
  for (const chat of orderedVisibleChats) {
    const parentId = getTaskSidebarParentId(chat);
    const isRoot = !parentId || !seen.has(parentId);
    if (isRoot) roots += 1;
    if (isRoot ? roots <= maxRoots : included.has(parentId)) {
      chats.push(chat);
      included.add(chat.chat_id);
    }
    seen.add(chat.chat_id);
  }
  return { chats, hiddenRoots: Math.max(0, roots - maxRoots) };
}

export function getTaskSidebarAncestors(parentById: ReadonlyMap<string, string>, chatId: string): string[] {
  const ancestors: string[] = [];
  const seen = new Set([chatId]);
  for (let parent = parentById.get(chatId); parent && !seen.has(parent); parent = parentById.get(parent)) {
    seen.add(parent);
    ancestors.push(parent);
  }
  return ancestors.reverse();
}
