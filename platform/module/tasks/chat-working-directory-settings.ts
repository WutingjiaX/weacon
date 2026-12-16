import 'server-only';

import { chatSettings } from './app-server';
import { withChatPreferenceLock } from './chat-preference-lock';
import { getChatForOperator, updateChatSettings } from './registry';

/** Sending a turn may lock its cwd, but must not revert newer model/mode choices. */
export async function saveChatWorkingDirectory(
  ownerSsoId: string,
  chatId: string,
  cwd: { cwdRepo?: string; cwdPath?: string },
): Promise<void> {
  await withChatPreferenceLock(chatId, async () => {
    const latest = await getChatForOperator(ownerSsoId, chatId);
    if (!latest || latest.owner_sso_id !== ownerSsoId) throw new Error('chat not found');
    await updateChatSettings(ownerSsoId, chatId, { ...chatSettings(latest.settings_json), ...cwd });
  });
}
