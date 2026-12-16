import 'server-only';
import { getChatForViewer } from './registry';

/** Trusted producer metadata; never accepted from browser request bodies. */
export interface MessageOriginReference { chatId: string; taskId: string }
/** IDs are omitted when the current viewer cannot discover the source Chat. */
export interface MessageOrigin { title: string | null; chatId?: string; taskId?: string }

export async function resolveMessageOrigins(references: MessageOriginReference[], viewerSsoId?: string): Promise<Map<string, MessageOrigin>> {
  const unique = [...new Map(references.map((source) => [source.chatId, source])).values()];
  const resolved = new Map<string, MessageOrigin>();
  // Bound concurrent ACL reads when opening a long transcript.
  for (let offset = 0; offset < unique.length; offset += 20) {
    await Promise.all(unique.slice(offset, offset + 20).map(async (source) => {
      const chat = viewerSsoId ? await getChatForViewer(viewerSsoId, source.chatId).catch(() => null) : null;
      // Knowing B's link must not disclose a new link capability for A.
      const visible = chat && chat.task_id === source.taskId && chat.viewer_access !== 'observer';
      resolved.set(source.chatId, visible
        ? { chatId: chat.chat_id, taskId: chat.task_id, title: chat.title || '未命名对话' }
        : { title: null });
    }));
  }
  return resolved;
}
