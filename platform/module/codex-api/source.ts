import 'server-only';
import { withWeaconTransaction } from '../rds';
import { chatSettings } from '../tasks/app-server';
import type { ChatSettings, TaskChatRow } from '../tasks/registry';
import { needsSourceTransfer } from './selection';
import type { ApiBinding } from './types';

export class CodexSourceTransferRequired extends Error {
  constructor() { super('跨来源切换需要使用可读摘要新建对话，原对话会保留'); }
}

/** Freeze the source before any transport can start a first native thread.
 * The same row lock serializes this admission with source selection, including
 * callers outside the browser and different Platform processes. */
export async function admitCodexSource(chatId: string, taskId: unknown): Promise<TaskChatRow> {
  return withWeaconTransaction(async (tx) => {
    const chat = await tx.queryOne<TaskChatRow>('SELECT * FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [chatId]);
    if (!chat || chat.provider !== 'codex' || chat.task_id !== taskId) throw new Error('Codex 对话归属不匹配');
    const settings = chatSettings(chat.settings_json);
    if (!settings.codexSourceLocked) await tx.execute(
      `UPDATE weacon_task_chats SET settings_json = JSON_SET(COALESCE(settings_json, JSON_OBJECT()), '$.codexSourceLocked', CAST('true' AS JSON)) WHERE chat_id = ?`, [chatId],
    );
    return { ...chat, settings_json: { ...settings, codexSourceLocked: true } };
  });
}

/** Write only the selected preferences; retain the latest permission/lifecycle
 * fields instead of overwriting them with a snapshot captured before discovery. */
export async function saveCodexSelection(owner: string, chatId: string,
  selection: { model: string; effort: string }, target?: ApiBinding): Promise<ChatSettings> {
  return withWeaconTransaction(async (tx) => {
    const chat = await tx.queryOne<TaskChatRow>(
      'SELECT * FROM weacon_task_chats WHERE chat_id = ? AND owner_sso_id = ? FOR UPDATE', [chatId, owner],
    );
    if (!chat || chat.provider !== 'codex') throw new Error('Codex 对话不存在');
    const current = chatSettings(chat.settings_json);
    if (needsSourceTransfer(current.codexApi, target)
      && (chat.session_id || current.codexSourceLocked || chat.last_user_message_at)) throw new CodexSourceTransferRequired();
    const next: ChatSettings = { ...current, ...selection };
    if (target) next.codexApi = target;
    else delete next.codexApi;
    await tx.execute('UPDATE weacon_task_chats SET settings_json = ? WHERE chat_id = ? AND owner_sso_id = ?', [JSON.stringify(next), chatId, owner]);
    return next;
  });
}
