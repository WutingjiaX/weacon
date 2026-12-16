import 'server-only';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { ensureSubagentResumeSchema, subagentResumeSchemaAvailable } from '../rds/schema';
import type { PendingInjection } from './subagent-runs';

export interface SubagentTurn {
  run_id: string;
  action_id: string;
  subagent_chat_id: string;
  main_chat_id: string;
  task_id: string;
  owner_sso_id: string;
  prompt: string;
  status: 'dispatched' | 'unknown' | 'done' | 'failed' | 'rejected';
  answer: string | null;
  injected: number | boolean;
}

/** Lock the Chat while reserving a round, including across Platform processes. */
export async function reserveSubagentTurn(input: {
  runId: string; actionId: string; subagentChatId: string; mainChatId: string;
  taskId: string; ownerSsoId: string; prompt: string;
}): Promise<{ turn: SubagentTurn; created: boolean }> {
  await ensureSubagentResumeSchema();
  return withWeaconTransaction(async (tx) => {
    const chats = await tx.query<{ chat_id: string; parent_chat_id: string; task_id: string; owner_sso_id: string }>(
      'SELECT chat_id, parent_chat_id, task_id, owner_sso_id FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [input.subagentChatId]);
    const chat = chats[0];
    if (!chat || chat.parent_chat_id !== input.mainChatId || chat.task_id !== input.taskId || chat.owner_sso_id !== input.ownerSsoId) throw new Error('subagent_not_found');
    const existing = (await tx.query<SubagentTurn>('SELECT * FROM weacon_subagent_turns WHERE run_id = ? FOR UPDATE', [input.runId]))[0];
    if (existing) {
      if (existing.subagent_chat_id !== input.subagentChatId || existing.main_chat_id !== input.mainChatId || existing.owner_sso_id !== input.ownerSsoId || existing.prompt !== input.prompt) throw new Error('request_id_conflict');
      return { turn: existing, created: false };
    }
    const original = await tx.query<{ status: string }>('SELECT status FROM weacon_subagent_runs WHERE subagent_chat_id = ? FOR UPDATE', [input.subagentChatId]);
    const active = await tx.query<{ run_id: string }>("SELECT run_id FROM weacon_subagent_turns WHERE subagent_chat_id = ? AND status IN ('dispatched', 'unknown') LIMIT 1", [input.subagentChatId]);
    if (!original.length || original[0].status === 'dispatched' || original[0].status === 'running' || active.length) throw new Error('subagent_busy');
    await tx.execute(
      `INSERT INTO weacon_subagent_turns (run_id, action_id, subagent_chat_id, main_chat_id, task_id, owner_sso_id, prompt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [input.runId, input.actionId, input.subagentChatId, input.mainChatId, input.taskId, input.ownerSsoId, input.prompt]);
    return { created: true, turn: { run_id: input.runId, action_id: input.actionId, subagent_chat_id: input.subagentChatId, main_chat_id: input.mainChatId, task_id: input.taskId, owner_sso_id: input.ownerSsoId, prompt: input.prompt, status: 'unknown', answer: null, injected: 0 } };
  });
}

export async function getSubagentTurnByAction(chatId: string, actionId: string): Promise<SubagentTurn | null> {
  await ensureSubagentResumeSchema();
  return queryOneWeaconRow<SubagentTurn>('SELECT * FROM weacon_subagent_turns WHERE subagent_chat_id = ? AND action_id = ?', [chatId, actionId]);
}

/** Terminal callbacks may beat or outlive the initial HTTP acknowledgement. */
export async function finishSubagentTurn(runId: string, status: 'done' | 'failed' | 'rejected', answer: string, injected = false): Promise<void> {
  await executeWeacon("UPDATE weacon_subagent_turns SET status = ?, answer = ?, injected = ? WHERE run_id = ? AND status IN ('dispatched', 'unknown')", [status, answer, injected ? 1 : 0, runId]);
}
export async function markSubagentTurnDispatched(runId: string): Promise<void> {
  await executeWeacon("UPDATE weacon_subagent_turns SET status = 'dispatched' WHERE run_id = ? AND status = 'unknown'", [runId]);
}
export async function markSubagentTurnInjected(runId: string): Promise<void> {
  await executeWeacon('UPDATE weacon_subagent_turns SET injected = 1 WHERE run_id = ?', [runId]);
}
export async function listPendingResumeInjections(mainChatId: string): Promise<PendingInjection[]> {
  if (!await subagentResumeSchemaAvailable()) return [];
  return queryWeaconRows<PendingInjection>(
    `SELECT t.subagent_chat_id, t.main_chat_id, t.answer, r.label, t.run_id, t.status AS result_status, t.created_at
       FROM weacon_subagent_turns t JOIN weacon_subagent_runs r ON r.subagent_chat_id = t.subagent_chat_id
      WHERE t.main_chat_id = ? AND t.status IN ('done', 'failed') AND t.injected = 0
      ORDER BY t.created_at, t.run_id`, [mainChatId]);
}
export async function listRecoverableResumeMainIds(): Promise<string[]> {
  if (!await subagentResumeSchemaAvailable()) return [];
  const rows = await queryWeaconRows<{ main_chat_id: string }>(
    `SELECT DISTINCT main_chat_id FROM weacon_subagent_turns WHERE status IN ('done', 'failed') AND injected = 0
       AND main_chat_id IN (SELECT chat_id FROM weacon_task_chats
         WHERE JSON_EXTRACT(settings_json, '$.subagentInjectionPauseId') IS NULL) LIMIT 100`,
  );
  return rows.map((row) => row.main_chat_id);
}
