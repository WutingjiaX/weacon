interface OperationMessage {
  key: string;
  kind: string;
}

export type ChatMessageListItem<T extends OperationMessage> =
  | { key: string; type: 'message'; message: T; pending?: boolean }
  | { key: string; type: 'running' };

export interface ChatOperationListItem<T extends OperationMessage> {
  key: string;
  type: 'operations';
  items: Extract<ChatMessageListItem<T>, { type: 'message' }>[];
}

export type GroupedChatListItem<T extends OperationMessage> =
  | ChatMessageListItem<T>
  | ChatOperationListItem<T>;

function isOperation<T extends OperationMessage>(
  item: ChatMessageListItem<T>,
): item is Extract<ChatMessageListItem<T>, { type: 'message' }> {
  return item.type === 'message' && ['activity', 'subagent', 'skill'].includes(item.message.kind);
}

/** Keep the latest operation visible, grouping older details between prose messages. */
export function groupChatOperations<T extends OperationMessage>(
  items: ChatMessageListItem<T>[],
): GroupedChatListItem<T>[] {
  const grouped: GroupedChatListItem<T>[] = [];
  const latestOperationIndex = items.findLastIndex(isOperation);
  for (const [index, item] of items.entries()) {
    if (!isOperation(item) || index === latestOperationIndex) {
      grouped.push(item);
      continue;
    }
    const previous = grouped.at(-1);
    if (previous?.type === 'operations') previous.items.push(item);
    else grouped.push({ key: `operations:${item.key}`, type: 'operations', items: [item] });
  }
  return grouped;
}
