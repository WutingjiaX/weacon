import 'server-only';

import type { WeaconTransaction } from '../rds';
import { chatCreationLinksSchemaAvailable } from '../rds/schema';

interface ChatCreationLink {
  sourceChatId: string;
  targetChatId: string;
  creationKind: 'cli_create' | 'agent_mention' | 'subagent_dispatch' | 'agent_workspace_mention';
  sourceMessageId?: string | null;
  requestKey?: string | null;
}

export function isChatTreeDeletionActive(settings: unknown, now = Date.now(), expectedId?: string): boolean {
  let value = settings;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return false; }
  }
  if (!value || typeof value !== 'object') return false;
  const lease = (value as Record<string, unknown>).chatTreeDeleting;
  if (!lease || typeof lease !== 'object') return false;
  const { id, expiresAt } = lease as { id?: unknown; expiresAt?: unknown };
  return typeof expiresAt === 'number' && expiresAt > now && (expectedId === undefined || id === expectedId);
}

export async function insertChatCreationLink(tx: WeaconTransaction, input: ChatCreationLink): Promise<void> {
  if (!await chatCreationLinksSchemaAvailable(tx)) return;
  await tx.execute(
    `INSERT INTO weacon_chat_creation_links
       (source_chat_id, target_chat_id, creation_kind, source_message_id, request_key)
     VALUES (?, ?, ?, ?, ?)`,
    [input.sourceChatId, input.targetChatId, input.creationKind, input.sourceMessageId ?? null, input.requestKey ?? null],
  );
}
