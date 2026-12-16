import 'server-only';
import { randomUUID } from 'node:crypto';
import { executeWeacon, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';

// Durable per-Chat Stop fence. Result rows remain pending while it is present.
// This lock has the same single-process scope as subagent-inject's drain lock.
const KEY = Symbol.for('weacon.subagent.injection-control');
const PENDING_STOPS = Symbol.for('weacon.subagent.pending-stop-pauses');
function pendingStops(): Map<string, string> {
  const global = globalThis as typeof globalThis & { [PENDING_STOPS]?: Map<string, string> };
  return global[PENDING_STOPS] ??= new Map();
}

/** Capture when accepting user input, before attachment or permission preparation. */
export function captureSubagentInjectionPause(chatId: string, storedPauseId: string | null): string | null {
  return pendingStops().get(chatId) ?? storedPauseId;
}
async function withInjectionLock<T>(chatId: string, operation: () => Promise<T>): Promise<T> {
  const global = globalThis as typeof globalThis & { [KEY]?: Map<string, Promise<void>> };
  const locks = global[KEY] ??= new Map();
  const previous = locks.get(chatId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(chatId, current);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (locks.get(chatId) === current) locks.delete(chatId);
  }
}

export async function readSubagentInjectionPause(chatId: string): Promise<string | null> {
  const row = await queryOneWeaconRow<{ pause_id: string | null }>(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentInjectionPauseId')) AS pause_id
       FROM weacon_task_chats WHERE chat_id = ?`, [chatId],
  );
  return row?.pause_id ?? null;
}

async function persistPause(chatId: string, pauseId: string): Promise<void> {
  await executeWeacon(
    `UPDATE weacon_task_chats SET settings_json = JSON_SET(
       JSON_REMOVE(COALESCE(settings_json, JSON_OBJECT()), '$.subagentInjectionResumeRequests', '$.subagentInjectionStopState'),
       '$.subagentInjectionPauseId', ?) WHERE chat_id = ?`, [pauseId, chatId],
  );
  if (pendingStops().get(chatId) === pauseId) pendingStops().delete(chatId);
}

/** A failed metadata write must never prevent the actual interrupt. */
export async function stopWithSubagentInjectionsPaused<T>(chatId: string, stop: () => Promise<T>): Promise<T> {
  const pauseId = randomUUID();
  // Keep callbacks/retries fenced in this process even while persistence fails.
  pendingStops().set(chatId, pauseId);
  return withInjectionLock(chatId, async () => {
    try {
      if (pendingStops().get(chatId) === pauseId) await persistPause(chatId, pauseId);
    } catch (error) {
      console.warn('[weacon-subagent] pause persistence deferred:', error instanceof Error ? error.message : String(error));
    }
    // Order Stop after the current injection attempt. A transport timeout still
    // has an unknown remote outcome; later result retries remain paused.
    return stop();
  });
}

interface TargetedStopState {
  id?: string;
  previousPauseId?: string;
  previousResumeRequests?: Record<string, string>;
  previousResumed?: boolean;
  aliases: Record<string, string>;
}
interface InjectionSettings {
  subagentInjectionPauseId?: string;
  subagentInjectionResumeRequests?: Record<string, string>;
  subagentInjectionStopState?: TargetedStopState;
}
function commitTargetedStop(settings: InjectionSettings, state: TargetedStopState): void {
  const requests = Object.fromEntries(Object.entries(settings.subagentInjectionResumeRequests ?? {})
    .filter(([, id]) => id === settings.subagentInjectionPauseId));
  if (Object.keys(requests).length) settings.subagentInjectionResumeRequests = requests;
  else delete settings.subagentInjectionResumeRequests;
  settings.subagentInjectionStopState = { aliases: state.aliases };
}
async function editTargetedStop<T>(chatId: string, edit: (settings: InjectionSettings) => T): Promise<T> {
  return withWeaconTransaction(async tx => {
    const row = await tx.queryOne<{ settings_json: string | InjectionSettings | null }>(
      'SELECT settings_json FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [chatId]);
    if (!row) throw new Error('Chat no longer exists');
    const settings = typeof row.settings_json === 'string' ? JSON.parse(row.settings_json) : row.settings_json ?? {};
    const result = edit(settings);
    await tx.execute('UPDATE weacon_task_chats SET settings_json = ? WHERE chat_id = ?', [JSON.stringify(settings), chatId]);
    return result;
  });
}

// A prompt accepted during the tentative Stop may be queued until after rollback.
// Map its captured fence back to the prior fence without granting a newer Stop.
function resolveTargetedPause(settings: InjectionSettings, pauseId: string): string | null {
  const aliases = settings.subagentInjectionStopState?.aliases ?? {};
  const visited = new Set<string>();
  while (Object.hasOwn(aliases, pauseId) && !visited.has(pauseId)) {
    visited.add(pauseId);
    pauseId = aliases[pauseId];
  }
  return pauseId || null;
}

/** A committed @Agent message is accepted locally and has no main-turn Agent receipt. */
export async function acceptAgentMentionWithResume<T>(
  chatId: string,
  observedPauseId: string | null | undefined,
  accept: (tx: WeaconTransaction) => Promise<{ value: T; created: boolean }>,
): Promise<{ value: T; created: boolean }> {
  const commit = () => withWeaconTransaction(async tx => {
    const accepted = await accept(tx);
    if (!accepted.created || !observedPauseId) return accepted;
    const pending = pendingStops().get(chatId);
    if (pending && pending !== observedPauseId) return accepted;
    const row = await tx.queryOne<{ settings_json: string | InjectionSettings | null }>(
      'SELECT settings_json FROM weacon_task_chats WHERE chat_id = ? FOR UPDATE', [chatId]);
    const settings = typeof row?.settings_json === 'string' ? JSON.parse(row.settings_json) as InjectionSettings : row?.settings_json;
    if (!settings) return accepted;
    const resolved = resolveTargetedPause(settings, observedPauseId);
    if (!resolved) return accepted;
    if (settings.subagentInjectionPauseId === resolved) {
      delete settings.subagentInjectionPauseId;
      delete settings.subagentInjectionResumeRequests;
    } else if (settings.subagentInjectionStopState?.previousPauseId === resolved) {
      settings.subagentInjectionStopState.previousResumed = true;
    } else return accepted;
    await tx.execute('UPDATE weacon_task_chats SET settings_json = ? WHERE chat_id = ?', [JSON.stringify(settings), chatId]);
    return accepted;
  });
  if (!observedPauseId) return commit();
  return withInjectionLock(chatId, async () => {
    if (pendingStops().get(chatId) === observedPauseId) await persistPause(chatId, observedPauseId);
    return commit();
  });
}

/** Commit an uncertain/completed Stop fence without resetting user resume intents. */
export async function retainTargetedSubagentInjectionPause(chatId: string, pauseId: string): Promise<void> {
  await withInjectionLock(chatId, () => editTargetedStop(chatId, settings => {
    const state = settings.subagentInjectionStopState;
    if (state?.id === pauseId) commitTargetedStop(settings, state);
  }));
}

/**
 * Guarded Stop needs a durable tentative fence. A definite first-attempt no-op
 * restores the prior pause and receipts. Retries after a lost response retain
 * the conservative fence: the earlier attempt may already have interrupted.
 * Unlike legacy Stop, metadata failure prevents dispatch until the next retry.
 */
export async function stopWithTargetedSubagentInjectionsPaused<T>(
  chatId: string, pauseId: string, stop: () => Promise<T>, outcome: (result: T) => 'stopped' | 'noop' | 'unknown',
): Promise<T> {
  return withInjectionLock(chatId, async () => {
    const pending = pendingStops().get(chatId);
    if (pending) await persistPause(chatId, pending);
    const fresh = await editTargetedStop(chatId, settings => {
      if (settings.subagentInjectionPauseId === pauseId || settings.subagentInjectionStopState?.id === pauseId) return false;
      settings.subagentInjectionStopState = {
        id: pauseId, previousPauseId: settings.subagentInjectionPauseId,
        previousResumeRequests: settings.subagentInjectionResumeRequests,
        aliases: settings.subagentInjectionStopState?.aliases ?? {},
      };
      settings.subagentInjectionPauseId = pauseId;
      // Keep old receipt lookups live while tentative. Their acknowledgement
      // records previousResumed and cannot clear the new fence.
      return true;
    });
    const result = await stop();
    const verdict = outcome(result);
    if (verdict !== 'unknown') await editTargetedStop(chatId, settings => {
      const state = settings.subagentInjectionStopState;
      if (state?.id !== pauseId) return; // a newer Stop owns the fence
      if (verdict === 'noop' && fresh && settings.subagentInjectionPauseId === pauseId) {
        const previous = state.previousResumed ? undefined : state.previousPauseId;
        const requests = { ...(state.previousResumed ? {} : state.previousResumeRequests) };
        if (previous) {
          for (const [action, id] of Object.entries(settings.subagentInjectionResumeRequests ?? {})) {
            if (id === pauseId || id === previous) requests[action] = previous;
          }
          settings.subagentInjectionPauseId = previous;
        } else delete settings.subagentInjectionPauseId;
        if (previous && Object.keys(requests).length) settings.subagentInjectionResumeRequests = requests;
        else delete settings.subagentInjectionResumeRequests;
        settings.subagentInjectionStopState = { aliases: { ...state.aliases, [pauseId]: previous ?? '' } };
      } else commitTargetedStop(settings, state);
    });
    return result;
  });
}

/** Called by the existing recovery worker; failures retain the local fence. */
export async function retryPendingSubagentStops(): Promise<void> {
  for (const [chatId, pauseId] of pendingStops()) {
    await withInjectionLock(chatId, async () => {
      if (pendingStops().get(chatId) === pauseId) await persistPause(chatId, pauseId);
    }).catch((error: unknown) => {
      console.warn('[weacon-subagent] pause retry deferred:', error instanceof Error ? error.message : String(error));
    });
  }
}

/** Recheck after preparation and serialize the final dispatch with Stop. */
export async function dispatchSubagentResult<T>(chatId: string, dispatch: () => Promise<T>): Promise<T | null> {
  return withInjectionLock(chatId, async () => {
    if (pendingStops().has(chatId) || await readSubagentInjectionPause(chatId)) return null;
    return dispatch();
  });
}

function requestPath(actionId: string): string {
  return `$.subagentInjectionResumeRequests.${JSON.stringify(actionId)}`;
}

async function resumeAcceptedUserTurn(chatId: string, pauseId: string): Promise<void> {
  await withInjectionLock(chatId, async () => {
    const pending = pendingStops().get(chatId);
    if (pending && pending !== pauseId) return;
    if (pauseId.startsWith('bot-stop:')) {
      await editTargetedStop(chatId, settings => {
        const resolved = resolveTargetedPause(settings, pauseId);
        if (!resolved) return;
        if (settings.subagentInjectionPauseId === resolved) {
          delete settings.subagentInjectionPauseId;
          delete settings.subagentInjectionResumeRequests;
        } else if (settings.subagentInjectionStopState?.previousPauseId === resolved) {
          settings.subagentInjectionStopState.previousResumed = true;
        }
      });
      return;
    }
    const cleared = await executeWeacon(
      `UPDATE weacon_task_chats SET settings_json = JSON_REMOVE(settings_json,
         '$.subagentInjectionPauseId', '$.subagentInjectionResumeRequests')
        WHERE chat_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentInjectionPauseId')) = ?`,
      [chatId, pauseId],
    );
    if (!cleared.affectedRows) await executeWeacon(
      `UPDATE weacon_task_chats SET settings_json = IF(
         JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentInjectionPauseId')) = ?,
         JSON_REMOVE(settings_json, '$.subagentInjectionPauseId', '$.subagentInjectionResumeRequests'),
         JSON_SET(settings_json, '$.subagentInjectionStopState.previousResumed', CAST('true' AS JSON)))
       WHERE chat_id = ? AND (JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentInjectionPauseId')) = ?
         OR JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentInjectionStopState.previousPauseId')) = ?)`,
      [pauseId, chatId, pauseId, pauseId],
    );
  });
}

/** Persist the resume intent before Provider I/O, so reliable callbacks can retry it. */
export async function dispatchUserTurn<T extends { ok: boolean }>(
  chatId: string, dispatch: () => Promise<T>, observedPauseId: string | null, actionId: string,
): Promise<T> {
  let pauseId = observedPauseId;
  if (pauseId) {
    await withInjectionLock(chatId, async () => {
      const pending = pendingStops().get(chatId);
      if (pending && pending !== pauseId) return;
      if (pending) await persistPause(chatId, pauseId!);
      if (pauseId!.startsWith('bot-stop:')) {
        pauseId = await editTargetedStop(chatId, settings => {
          const resolved = resolveTargetedPause(settings, pauseId!);
          if (resolved && (settings.subagentInjectionPauseId === resolved
            || settings.subagentInjectionStopState?.previousPauseId === resolved)) {
            settings.subagentInjectionResumeRequests ??= {};
            settings.subagentInjectionResumeRequests[actionId] = resolved;
          }
          return resolved;
        });
        return;
      }
      await executeWeacon(
        `UPDATE weacon_task_chats SET settings_json = JSON_SET(settings_json, '$.subagentInjectionResumeRequests',
           JSON_MERGE_PATCH(COALESCE(JSON_EXTRACT(settings_json, '$.subagentInjectionResumeRequests'), JSON_OBJECT()),
             JSON_OBJECT(?, ?)))
          WHERE chat_id = ? AND (JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentInjectionPauseId')) = ?
            OR JSON_UNQUOTE(JSON_EXTRACT(settings_json, '$.subagentInjectionStopState.previousPauseId')) = ?)`,
        [actionId, pauseId, chatId, pauseId, pauseId],
      );
    });
  }
  const result = await dispatch();
  if (result.ok && pauseId) {
    await resumeAcceptedUserTurn(chatId, pauseId).catch((error: unknown) => {
      // The intent is durable. started/terminal callbacks retry through the
      // Agent outbox; an accepted user message must not be reported as failed.
      console.warn('[weacon-subagent] resume deferred to callback:', error instanceof Error ? error.message : String(error));
    });
  }
  return result;
}

/** Let DB errors reach the callback route, preserving the Agent outbox retry. */
export async function acknowledgeSubagentInjectionResume(input: {
  chatId: string; taskId?: unknown; agentId?: string; provider: string; actionId?: string;
}): Promise<void> {
  if (!input.actionId || !input.agentId || typeof input.taskId !== 'string') return;
  const row = await queryOneWeaconRow<{ pause_id: string | null }>(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(c.settings_json, ?)) AS pause_id
       FROM weacon_task_chats c JOIN weacon_tasks t ON t.task_id = c.task_id
      WHERE c.chat_id = ? AND c.task_id = ? AND c.provider = ? AND t.agent_id = ?`,
    [requestPath(input.actionId), input.chatId, input.taskId, input.provider, input.agentId],
  );
  if (row?.pause_id) await resumeAcceptedUserTurn(input.chatId, row.pause_id);
}
