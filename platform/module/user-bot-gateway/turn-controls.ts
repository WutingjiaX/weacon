import 'server-only';
import { randomUUID } from 'node:crypto';
import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { dispatchAction } from '../agents/registry';
import { requireDevboxUse } from '../agents/access';
import { getUserBySsoId } from '../auth/users';
import { getInteractiveChatContext } from '../tasks/claude';
import { chatSettings } from '../tasks/app-server';
import { providerAction } from '../tasks/providers';
import { cancelChatMessage, steerQueuedChatMessage, ChatQueueSteeringError, type QueuedChatPayload } from '../tasks/chat-message-queue';
import { getChatDelivery } from '../tasks/chat-delivery-ledger';
import { queryChatSteering } from '../tasks/chat-steering';
import { stopWithTargetedSubagentInjectionsPaused, retainTargetedSubagentInjectionPause } from '../tasks/subagent-injection-control';
import { validateDigitalEmployeeMessage } from './digital-employees';
import { authorizeGroupTasksRequester } from './group-tasks-access';
import { groupTasksContext, validateGroupTaskResume } from './group-tasks';
import { decryptBotSecret } from '../user-bots/credentials';
import { botMessageText } from './attachments';
import { settleBotTurn, type BotOutboxRow } from './store';

const CHECKSUM = '80c57d514c8f06faad68eaabec7d2dc3d1a4f70076d4b2f1ecfe6d0a78401209';
let schemaReady = false;
export async function turnControlsAvailable(): Promise<boolean> {
  if (schemaReady) return true;
  const row = await queryOneWeaconRow<{ checksum: string }>('SELECT checksum FROM weacon_schema_migrations WHERE version = ?', ['074']);
  if (!row) return false;
  if (row.checksum !== CHECKSUM) throw new Error('User Bot turn controls schema checksum mismatch');
  schemaReady = true;
  return true;
}

type Operation = 'stop' | 'cancel' | 'insert';
interface Control {
  control_id: string; source_message_id: number; bot_id: number; revision: number; phase: 'queue' | 'run';
  target_action_id: string | null; expected_run_id: string | null; operation: Operation | null;
  status: 'idle' | 'queued' | 'running' | 'pending' | 'unknown' | 'done' | 'rejected';
  outcome: 'inserted' | 'cancelled' | 'stopped' | 'ended' | null;
  delivery_message_id: string | null; operator_open_id: string | null; dispatched_at: string | null;
  attempt: number; lease_token: string | null; last_error: string | null;
}
interface Source {
  id: number; bot_id: number; action_id: string; target_task_id: string; target_chat_id: string;
  target_provider: string; owner_sso_id: string; owner_open_id: string; enabled: boolean | number;
  team_id: number | null; allow_group_mentions_from_others: boolean | number; allow_cross_team_group_mentions: boolean | number;
  sender_open_id: string; sender_kind: 'user' | 'app'; sender_sso_id: string | null; sender_external_id: string;
  digital_employee_json?: string | null; feishu_chat_id: string; chat_type: 'p2p' | 'group';
  content_encrypted: string; status: string; outbox_id: number; card_state: string;
  sent_message_id: string | null; terminal_message_id: string | null;
  queue_status: string | null; queue_dispatched_at: string | null; payload_json: QueuedChatPayload | string | null;
}
export interface TurnControlView {
  id: string; revision: number; stop: boolean; cancel: boolean; insert: boolean;
  state?: 'confirming' | 'inserted' | 'cancelled' | 'stopped' | 'ended';
  preview?: string; error?: string;
}

const sourceSql = `SELECT m.*, b.owner_sso_id, b.owner_open_id, b.team_id, b.conversation_enabled AS enabled,
  b.allow_group_mentions_from_others, b.allow_cross_team_group_mentions,
  o.id AS outbox_id, o.card_state, o.sent_message_id, o.terminal_message_id,
  q.status AS queue_status, q.dispatched_at AS queue_dispatched_at, q.payload_json
  FROM weacon_user_bot_messages m JOIN weacon_user_bots b ON b.id = m.bot_id
  JOIN weacon_user_bot_outbox o ON o.source_message_id = m.id AND o.bot_id = m.bot_id
    AND o.feishu_chat_id = m.feishu_chat_id AND o.idempotency_key = CONCAT('turn:', m.action_id)
  LEFT JOIN weacon_chat_message_queue q ON q.action_id = m.action_id
  WHERE m.id = ?`;
function readSource(id: number, tx?: WeaconTransaction) {
  return tx ? tx.queryOne<Source>(sourceSql, [id]) : queryOneWeaconRow<Source>(sourceSql, [id]);
}
function queuePayload(source: Source): QueuedChatPayload | null {
  return typeof source.payload_json === 'string' ? JSON.parse(source.payload_json) : source.payload_json;
}
function ownerMessage(source: Source): boolean {
  return source.sender_kind !== 'app' && Boolean(source.owner_open_id)
    && source.sender_open_id === source.owner_open_id && !source.digital_employee_json;
}
function allowed(source: Source, operation: Operation, operator: string): boolean {
  if (!source.enabled || !operator || !source.owner_open_id) return false;
  if (operation === 'stop') return operator === source.owner_open_id;
  if (operation === 'cancel') return operator === source.owner_open_id
    || (source.sender_kind !== 'app' && operator === source.sender_open_id);
  return ownerMessage(source) && operator === source.owner_open_id;
}
async function context(source: Source) {
  if (!source.enabled) throw new Error('Bot 已关闭');
  const value = await getInteractiveChatContext(source.owner_sso_id, source.target_chat_id);
  if (value.chat.owner_sso_id !== source.owner_sso_id || value.chat.task_id !== source.target_task_id
    || value.chat.provider !== source.target_provider || value.chat.chat_kind === 'local-chat'
    || value.chat.chat_kind === 'temporary-chat' || value.task.archived_at
    || !['ready', 'ready_with_warnings'].includes(value.task.status)) throw new Error('Bot 对话已失效或不可操作');
  const user = await getUserBySsoId(source.owner_sso_id);
  if (!user) throw new Error('Bot 所有者身份已不可用');
  await requireDevboxUse(value.task.agent_id, { ssoId: user.sso_id, username: user.username ?? '', email: user.email ?? '' });
  return value;
}
async function authorizeSource(source: Source) {
  const value = await context(source);
  await validateDigitalEmployeeMessage(source.id);
  if (source.chat_type === 'group') {
    const config = { id: source.bot_id, ownerSsoId: source.owner_sso_id };
    const group = await groupTasksContext(config, source.feishu_chat_id);
    if (group.requirement.id !== value.task.requirement_id) throw new Error('群聊需求绑定已变更');
    await authorizeGroupTasksRequester({ ownerSsoId: source.owner_sso_id, ownerOpenId: source.owner_open_id,
      teamId: source.team_id, allowGroupMentionsFromOthers: Boolean(source.allow_group_mentions_from_others),
      allowCrossTeamGroupMentions: Boolean(source.allow_cross_team_group_mentions) }, source, group.requirement.id);
  }
  const guard = queuePayload(source)?.groupTaskResume;
  if (guard) await validateGroupTaskResume(value.chat, value.task, guard);
  return value;
}
function targetPayload(value: Awaited<ReturnType<typeof context>>) {
  const settings = chatSettings(value.chat.settings_json);
  return { taskId: value.chat.task_id, chatId: value.chat.chat_id, sessionId: value.chat.session_id,
    cwdRepo: settings.cwdRepo, cwdPath: value.chat.chat_kind === 'feature-chat' ? '.' : settings.cwdPath ?? '.' };
}
async function runtime(source: Source) {
  const value = await context(source);
  const result = await dispatchAction(value.task.agent_id, { type: providerAction(value.chat.provider),
    payload: { ...targetPayload(value), operation: 'interaction-state' } }, { affectsCircuitBreaker: false, timeoutMs: 5_000 });
  if (!result.ok) return null;
  return (result.body as { result?: {
    turnControl?: { version?: number; actionId?: string; runId?: string };
    steering?: { supported?: boolean; canSteer?: boolean; runId?: string }; pending?: unknown;
  } })?.result ?? null;
}
async function insertTargetOwned(source: Source, actionId: string): Promise<boolean> {
  const target = await queryOneWeaconRow<{ id: number }>(
    `SELECT id FROM weacon_user_bot_messages WHERE action_id = ? AND bot_id = ? AND feishu_chat_id = ?
      AND target_chat_id = ? AND sender_open_id = ? AND sender_kind = 'user' AND digital_employee_json IS NULL
      AND status IN ('dispatching','running')`,
    [actionId, source.bot_id, source.feishu_chat_id, source.target_chat_id, source.owner_open_id]);
  return Boolean(target);
}

/** Reuse the durable Outbox, preserving an in-flight send and its pending update. */
export async function refreshTurnControlCard(sourceId: number, tx?: WeaconTransaction): Promise<void> {
  const execute = tx ? tx.execute : executeWeacon;
  await execute(`UPDATE weacon_user_bot_outbox SET
    pending_card_state = IF(status = 'sending', COALESCE(pending_card_state, card_state), pending_card_state),
    next_attempt_at = IF(status = 'sending', next_attempt_at, CURRENT_TIMESTAMP(3)),
    lease_expires_at = IF(status = 'sending', lease_expires_at, NULL),
    status = IF(status = 'sending', status, 'pending')
    WHERE source_message_id = ? AND card_kind = 'turn'`, [sourceId]);
}

export async function refreshStartedTurnControl(actionId: string): Promise<void> {
  if (!await turnControlsAvailable()) return;
  const rows = await queryWeaconRows<{ id: number }>(`SELECT pending.id FROM weacon_user_bot_messages source
    JOIN weacon_user_bot_messages pending ON pending.id = source.id OR (
      pending.bot_id = source.bot_id AND pending.feishu_chat_id = source.feishu_chat_id
      AND pending.target_chat_id = source.target_chat_id AND pending.status = 'queued_chat')
    WHERE source.action_id = ?`, [actionId]);
  for (const row of rows) await refreshTurnControlCard(row.id);
}

/** Optional, additive capability; never make legacy Bot sends depend on this migration. */
export async function turnControlView(outbox: BotOutboxRow): Promise<TurnControlView | undefined> {
  if (!outbox.source_message_id || outbox.card_kind !== 'turn' || !await turnControlsAvailable()) return;
  const source = await readSource(outbox.source_message_id);
  if (!source || !source.target_chat_id || !['claude-code', 'codex'].includes(source.target_provider)) return;
  let control = await queryOneWeaconRow<Control>('SELECT * FROM weacon_user_bot_turn_controls WHERE source_message_id = ?', [source.id]);
  const view = (): TurnControlView => ({ id: control!.control_id, revision: Number(control!.revision), stop: false, cancel: false, insert: false,
    ...(control!.status === 'done' && control!.outcome ? { state: control!.outcome } : {}),
    ...(['queued','running','pending','unknown'].includes(control!.status) ? { state: 'confirming' as const } : {}),
    ...(control!.last_error ? { error: control!.last_error } : {}),
    preview: botMessageText(decryptBotSecret(source.content_encrypted)).slice(0, 600) });
  if (control && !['idle','rejected'].includes(control.status)) {
    if (control.status === 'done' && (control.outcome === 'ended' && ['succeeded','failed'].includes(source.status)
      || control.operation === 'stop' && source.status === 'succeeded')) return;
    return view();
  }
  const phase = source.status === 'queued_chat' && source.queue_status === 'queued' && source.card_state === 'queued' ? 'queue'
    : ['dispatching','running'].includes(source.status) && ['processing','awaiting_user'].includes(source.card_state) ? 'run' : null;
  if (!phase) return;
  let state: Awaited<ReturnType<typeof runtime>> = null;
  try { if (phase === 'run' || ownerMessage(source)) state = await runtime(source); }
  catch { /* Optional discovery must not block the card. */ }
  const capable = state?.turnControl?.version === 1;
  const canStop = phase === 'run' && capable && state?.turnControl?.actionId === source.action_id;
  const canInsert = phase === 'queue' && ownerMessage(source) && capable && state?.steering?.canSteer === true
    && !state.pending && Boolean(state.turnControl?.runId) && state.steering.runId === state.turnControl?.runId
    && Boolean(state.turnControl?.actionId) && await insertTargetOwned(source, state.turnControl!.actionId!);
  if (phase === 'run' && !canStop) return;
  const targetAction = phase === 'run' ? source.action_id : canInsert ? state!.turnControl!.actionId! : null;
  const runId = (canStop || canInsert) ? state!.turnControl!.runId ?? null : null;
  // The callback compares the revision, so a delayed button cannot use a new target.
  await executeWeacon(`INSERT INTO weacon_user_bot_turn_controls
    (control_id, source_message_id, bot_id, phase, target_action_id, expected_run_id)
    VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE
      revision = IF(status IN ('idle','rejected') AND (phase <> VALUES(phase)
        OR NOT(target_action_id <=> VALUES(target_action_id)) OR NOT(expected_run_id <=> VALUES(expected_run_id))), revision + 1, revision),
      phase = IF(status IN ('idle','rejected'), VALUES(phase), phase),
      target_action_id = IF(status IN ('idle','rejected'), VALUES(target_action_id), target_action_id),
      expected_run_id = IF(status IN ('idle','rejected'), VALUES(expected_run_id), expected_run_id)`,
    [randomUUID(), source.id, source.bot_id, phase, targetAction, runId]);
  control = await queryOneWeaconRow<Control>('SELECT * FROM weacon_user_bot_turn_controls WHERE source_message_id = ?', [source.id]);
  if (!control) return;
  const result = view();
  if (['idle','rejected'].includes(control.status)) Object.assign(result, { stop: canStop, cancel: phase === 'queue', insert: canInsert });
  return result;
}

export async function enqueueTurnControl(input: {
  botId: number; messageId: string; chatId: string; operatorOpenId: string; value: unknown;
}): Promise<'queued' | 'duplicate' | 'forbidden' | 'stale'> {
  if (!await turnControlsAvailable() || !input.value || typeof input.value !== 'object') return 'stale';
  const data = input.value as Record<string, unknown>;
  if (typeof data.controlId !== 'string' || !Number.isSafeInteger(data.revision)
    || !['stop','cancel','insert'].includes(String(data.operation))) return 'stale';
  const operation = data.operation as Operation;
  return withWeaconTransaction(async tx => {
    const control = await tx.queryOne<Control>('SELECT * FROM weacon_user_bot_turn_controls WHERE control_id = ? AND bot_id = ? FOR UPDATE', [data.controlId, input.botId]);
    if (!control) return 'stale';
    const source = await readSource(control.source_message_id, tx);
    if (!source || source.bot_id !== input.botId || source.feishu_chat_id !== input.chatId
      || ![source.sent_message_id, source.terminal_message_id].includes(input.messageId)) return 'stale';
    if (!allowed(source, operation, input.operatorOpenId)) return 'forbidden';
    if (Number(control.revision) !== data.revision) return 'stale';
    if (!['idle','rejected'].includes(control.status)) return 'duplicate';
    if (operation === 'stop' ? control.phase !== 'run' || !['dispatching','running'].includes(source.status)
      : control.phase !== 'queue' || source.status !== 'queued_chat' || source.queue_status !== 'queued') return 'stale';
    if (operation === 'insert' && (!control.expected_run_id || !control.target_action_id)) return 'stale';
    await tx.execute(`UPDATE weacon_user_bot_turn_controls SET operation = ?, status = 'queued', outcome = NULL,
      operator_open_id = ?, delivery_message_id = ?, dispatched_at = NULL, attempt = 0, last_error = NULL,
      next_attempt_at = CURRENT_TIMESTAMP(3), lease_expires_at = NULL WHERE control_id = ?`,
      [operation, input.operatorOpenId, operation === 'insert' ? randomUUID() : null, control.control_id]);
    await refreshTurnControlCard(source.id, tx);
    return 'queued';
  });
}

async function claim(botIds: number[]): Promise<Control[]> {
  if (!botIds.length || !await turnControlsAvailable()) return [];
  return withWeaconTransaction(async tx => {
    const rows = await tx.query<Control>(`SELECT * FROM weacon_user_bot_turn_controls
      WHERE bot_id IN (${botIds.map(() => '?').join(',')}) AND status IN ('queued','running','pending','unknown')
      AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP(3))
      AND (lease_expires_at IS NULL OR lease_expires_at < CURRENT_TIMESTAMP(3))
      ORDER BY created_at LIMIT 10 FOR UPDATE SKIP LOCKED`, botIds);
    for (const row of rows) {
      row.lease_token = randomUUID();
      await tx.execute(`UPDATE weacon_user_bot_turn_controls SET status = 'running', attempt = attempt + 1,
        lease_token = ?, lease_expires_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 2 MINUTE)
        WHERE control_id = ?`, [row.lease_token, row.control_id]);
    }
    return rows;
  });
}
async function finish(row: Control, status: Control['status'], outcome: Control['outcome'], error?: string) {
  await withWeaconTransaction(async tx => {
    const result = await tx.execute(`UPDATE weacon_user_bot_turn_controls SET status = ?, outcome = ?, last_error = ?,
      revision = revision + IF(? = 'rejected', 1, 0), lease_token = NULL, lease_expires_at = NULL,
      next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 SECOND)
      WHERE control_id = ? AND lease_token = ?`, [status, outcome, error?.slice(0, 1024) ?? null, status, row.control_id, row.lease_token]);
    if (result.affectedRows) await refreshTurnControlCard(row.source_message_id, tx);
  });
}
async function markDispatch(row: Control) {
  const result = await executeWeacon(`UPDATE weacon_user_bot_turn_controls SET dispatched_at = CURRENT_TIMESTAMP(3)
    WHERE control_id = ? AND lease_token = ? AND dispatched_at IS NULL`, [row.control_id, row.lease_token]);
  if (result.affectedRows !== 1) throw new Error('控制操作已被其他 worker 接管');
  row.dispatched_at = new Date().toISOString();
}
async function completeQueued(row: Control, source: Source, outcome: 'inserted' | 'cancelled') {
  await settleBotTurn(source.action_id, { answer: outcome === 'inserted'
    ? '已插入本轮，将与当前轮次一起处理，结果在原对话卡片中回复。' : '已撤回这条排队消息，原飞书消息仍保留。' });
  await finish(row, 'done', outcome);
}
async function run(row: Control) {
  const source = await readSource(row.source_message_id);
  if (!source) return finish(row, 'rejected', null, '原消息已失效');
  if (row.operation === 'stop' && row.outcome === 'stopped') {
    if (['failed','succeeded'].includes(source.status)) return finish(row, 'done', 'ended');
    return finish(row, 'pending', 'stopped');
  }
  // Reconcile an attempted insert even if permissions were revoked meanwhile.
  // Reading the original receipt never sends a new prompt.
  if (row.operation === 'insert' && row.delivery_message_id) {
    const receipt = await getChatDelivery(source.owner_sso_id, source.target_chat_id, row.delivery_message_id);
    if (!receipt && row.dispatched_at && source.queue_status && !['queued','steering'].includes(source.queue_status)) {
      return finish(row, 'done', 'ended');
    }
    if (receipt || row.dispatched_at) {
      const result = await queryChatSteering(source.owner_sso_id, source.target_chat_id, row.delivery_message_id);
      if (result.delivery === 'accepted') return completeQueued(row, source, 'inserted');
      if (result.delivery === 'rejected') return finish(row, 'rejected', null, result.error || '插入未被接收，消息继续排队');
      return finish(row, result.delivery, null, '正在确认 AI Agent 是否接收，请勿重复发送');
    }
  }
  if (!row.operation || !allowed(source, row.operation, row.operator_open_id ?? '')) return finish(row, 'rejected', null, '操作权限已变更');
  // Owner may always cancel an unstarted message, even after the sender's grant
  // is revoked; cancel does not exercise the revoked sender's execution rights.
  if (row.operation === 'cancel') {
    if (row.operator_open_id !== source.owner_open_id) {
      try { await authorizeSource(source); } catch { return finish(row, 'rejected', null, '原发送者权限已变更'); }
    }
    const cancelled = await cancelChatMessage(source.owner_sso_id, source.target_chat_id, `user-bot:${source.id}`, false, true);
    if (cancelled || (source.queue_status === 'cancelled' && !source.queue_dispatched_at)) return completeQueued(row, source, 'cancelled');
    return finish(row, 'rejected', null, '消息已开始执行或接收结果未知，无法撤回');
  }
  let value: Awaited<ReturnType<typeof context>>;
  try { value = row.operation === 'insert' ? await authorizeSource(source) : await context(source); }
  catch { return finish(row, 'rejected', null, '对话或操作权限已失效'); }
  if (row.operation === 'insert') {
    if (!row.expected_run_id || !row.target_action_id || !await insertTargetOwned(source, row.target_action_id)) return finish(row, 'rejected', null, '目标轮次已结束或不允许插入，消息继续排队');
    const state = await runtime(source);
    if (state?.turnControl?.version !== 1 || state.turnControl.actionId !== row.target_action_id
      || state.turnControl.runId !== row.expected_run_id || !state.steering?.canSteer || state.pending) return finish(row, 'rejected', null, '当前轮次不可插入，消息继续排队');
    await markDispatch(row);
    let result;
    try {
      result = await steerQueuedChatMessage(source.owner_sso_id, source.target_chat_id, `user-bot:${source.id}`,
        row.expected_run_id, source.owner_sso_id, row.delivery_message_id!);
    } catch (error) {
      if (error instanceof ChatQueueSteeringError) return finish(row, 'rejected', null, error.message);
      throw error;
    }
    if (result.delivery === 'accepted') return completeQueued(row, source, 'inserted');
    return finish(row, result.delivery === 'rejected' ? 'rejected' : result.delivery, null, result.error);
  }
  // The immutable action fence also covers the pre-turn setup phase. Never
  // downgrade to an unguarded Stop on an old Agent or after a transport error.
  const state = await runtime(source);
  if (state?.turnControl?.version !== 1) return finish(row, 'rejected', null, '当前 Agent 不支持按轮次停止');
  const pauseId = `bot-stop:${row.control_id}:${row.revision}`;
  if (state.turnControl.actionId !== row.target_action_id) {
    await retainTargetedSubagentInjectionPause(source.target_chat_id, pauseId);
    return finish(row, 'done', 'ended');
  }
  const dispatch = await stopWithTargetedSubagentInjectionsPaused(source.target_chat_id, pauseId, () => dispatchAction(value.task.agent_id,
    { type: providerAction(value.chat.provider), payload: { ...targetPayload(value), operation: 'command', command: 'stop',
      expectedActionId: row.target_action_id, ...(row.expected_run_id ? { expectedRunId: row.expected_run_id } : {}) } },
    // Transport rows cache terminal results by ID. Retry the same guarded logical
    // operation with a fresh delivery ID; insert receipts remain unchanged.
    { actionId: `bot-stop-${randomUUID()}`, timeoutMs: 8_000 }), result => {
      const stopped = (result.body as { result?: { interrupted?: boolean; reason?: string } })?.result;
      if (result.ok && stopped?.interrupted === true) return 'stopped';
      return result.ok && ['not-active','run-changed'].includes(stopped?.reason ?? '') ? 'noop' : 'unknown';
    });
  const body = dispatch.body as { result?: { interrupted?: boolean; reason?: string }; error?: string } | undefined;
  if (dispatch.ok && body?.result?.interrupted === true) return finish(row, 'pending', 'stopped');
  if (dispatch.ok && ['not-active','run-changed'].includes(body?.result?.reason ?? '')) return finish(row, 'done', 'ended');
  return finish(row, 'unknown', null, '停止结果正在确认');
}

export async function processTurnControls(botIds: number[]): Promise<void> {
  const rows = await claim(botIds);
  await Promise.all(rows.map(async row => {
    try { await run(row); }
    catch (error) {
      // Durable claim and target survive. An uncertain insert is query-only on
      // recovery; card retries never repeat its Provider write.
      console.warn('[weacon-user-bot-gateway] turn control retry:', error instanceof Error ? error.message : error);
      await finish(row, row.dispatched_at ? 'unknown' : 'pending', null, '操作结果暂未确认，稍后自动重试');
    }
  }));
}
