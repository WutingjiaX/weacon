import 'server-only';
import { supportsTurnContext, turnContextSupported } from './turn-context-capability';
import { randomUUID } from 'node:crypto';
import {
  executeWeacon as execute,
  queryWeaconRows as query,
  queryOneWeaconRow as queryOne,
} from '../rds';
import { ensureAgentNameSchema, ensureAgentRuntimeSchema, ensureAgentRuntimeSnapshotSchema, ensureReliabilitySchema } from '../rds/schema';
import { recordCircuitResponse, recordCircuitTransportFailure } from './circuit-breaker-state';
import {
  canDispatchThroughCircuit,
  isOptionalProbeAction,
  requestWithProbeRetry,
  transportErrorMessage,
} from './dispatch-policy';
import { shouldCreateCallbackNotification } from './notification-policy.mjs';
import { proxyAwareFetch } from './proxy-fetch';
import type { BotAgentFirstTurn } from '../tasks/bot-agent-chat-turn';

export interface AgentRow {
  id: number;
  agent_id: string;
  ip: string;
  port: number;
  hostname: string | null;
  name: string | null;
  default_ai_agent_provider: string | null;
  version: string | null;
  instance_id: string | null;
  instance_started_at: string | null;
  active_chats: string[] | null;
  runtime_report_at: string | null;
  device_type: 'devbox' | 'local';
  transport_mode: 'direct-http' | 'reverse-sse' | 'reverse-ws';
  connection_status: string;
  status: string;
  owner_sso_id: string | null;
  last_report_at: string;
  created_at: string;
  updated_at: string;
  report_age_seconds?: number;
  channel_age_seconds?: number;
}

export async function getOwnedActionResult(ownerSsoId: string, actionId: string): Promise<{
  actionType: string;
  request: unknown;
  status: string;
  result: unknown;
  error: string | null;
} | null> {
  await ensureReliabilitySchema();
  const row = await queryOne<{ action_type: string; request_payload: unknown; status: string; response_body: unknown; error: string | null }>(
    `SELECT d.action_type, d.request_payload, d.status, d.response_body, d.error
       FROM weacon_action_dispatches d
       JOIN weacon_agents a ON a.agent_id = d.agent_id
      WHERE d.action_id = ? AND a.owner_sso_id = ?`,
    [actionId, ownerSsoId],
  );
  return row ? { actionType: row.action_type, request: row.request_payload, status: row.status, result: row.response_body, error: row.error } : null;
}

/** Caller must authorize the agent before using this agent-bound action lookup. */
export async function getAgentActionResult(agentId: string, actionId: string): Promise<{
  actionType: string;
  request: unknown;
  status: string;
  responseStatus: number | null;
  result: unknown;
  error: string | null;
} | null> {
  await ensureReliabilitySchema();
  const row = await queryOne<{ action_type: string; request_payload: unknown; status: string; response_status: number | null; response_body: unknown; error: string | null }>(
    `SELECT action_type, request_payload, status, response_status, response_body, error
       FROM weacon_action_dispatches
      WHERE action_id = ? AND agent_id = ?`,
    [actionId, agentId],
  );
  return row ? { actionType: row.action_type, request: row.request_payload, status: row.status,
    responseStatus: row.response_status, result: row.response_body, error: row.error } : null;
}

// Agent reports every 5 seconds. Allow up to five minutes so a transient
// network outage, laptop sleep, or proxy reload does not immediately mark a
// directly connected DevBox offline.
const AGENT_LEASE_SECONDS = 5 * 60;
const LOCAL_CHANNEL_LEASE_SECONDS = 5 * 60;
const DEFAULT_ACTION_TIMEOUT_MS = 20_000;
const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 30_000;
const PROBE_RETRY_DELAY_MS = 100;
const dispatchHealth = new Map<string, { inflight: number; failures: number; openUntil: number }>();

export interface ReportInput {
  agentId: string;
  ip: string;
  port: number;
  hostname?: string;
  version?: string;
  instanceId?: string;
  instanceStartedAt?: string;
  activeChatIds?: string[];
  /** Weacon account ID this agent is bound to (resolved from the binding key). */
  ownerSsoId: string;
  deviceType?: 'devbox' | 'local';
  protocolVersion?: number;
}

/** Upsert an agent by its persistent agent_id (report endpoint). */
export async function upsertAgent(input: ReportInput): Promise<void> {
  await ensureAgentRuntimeSchema();
  await ensureAgentRuntimeSnapshotSchema();
  // An omitted snapshot is legacy liveness only. Never turn it into an empty
  // runtime snapshot or filter malformed entries into an authoritative report.
  if (input.activeChatIds !== undefined && (!Array.isArray(input.activeChatIds)
    || !input.activeChatIds.every((id) => typeof id === 'string' && id.trim().length > 0))) {
    throw new Error('invalid activeChatIds snapshot');
  }
  const activeChatIds = input.activeChatIds === undefined ? null : [...new Set(input.activeChatIds)];
  await execute(
    `INSERT INTO weacon_agents (agent_id, ip, port, hostname, version, instance_id, instance_started_at, active_chats, runtime_report_at, device_type, transport_mode, protocol_version, owner_sso_id, status, last_report_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, IF(? IS NULL, NULL, CURRENT_TIMESTAMP(3)), ?, ?, ?, ?, 'online', CURRENT_TIMESTAMP)
     ON DUPLICATE KEY UPDATE
       ip = VALUES(ip),
       port = VALUES(port),
       hostname = VALUES(hostname),
       version = VALUES(version),
       active_chats = IF(VALUES(runtime_report_at) IS NULL, active_chats, VALUES(active_chats)),
       runtime_report_at = CASE
         WHEN VALUES(runtime_report_at) IS NOT NULL THEN VALUES(runtime_report_at)
         WHEN NOT (instance_id <=> VALUES(instance_id)) OR transport_mode <> VALUES(transport_mode) THEN NULL
         ELSE runtime_report_at END,
       instance_id = VALUES(instance_id),
       instance_started_at = VALUES(instance_started_at),
       transport_mode = VALUES(transport_mode),
       protocol_version = VALUES(protocol_version),
       owner_sso_id = VALUES(owner_sso_id),
       status = 'online',
       last_report_at = CURRENT_TIMESTAMP`,
    [
      input.agentId,
      input.ip,
      input.port,
      input.hostname ?? null,
      input.version ?? null,
      input.instanceId ?? null,
      input.instanceStartedAt ? new Date(input.instanceStartedAt) : null,
      activeChatIds === null ? null : JSON.stringify(activeChatIds),
      activeChatIds === null ? null : JSON.stringify(activeChatIds),
      input.deviceType ?? 'devbox',
      input.deviceType === 'local' ? 'reverse-sse' : 'direct-http',
      input.protocolVersion ?? 1,
      input.ownerSsoId,
    ],
  );
}

/** All agents (internal / debug). The DevBox page uses listAgentsByOwner. */
export async function listAgents(): Promise<AgentRow[]> {
  await Promise.all([ensureAgentNameSchema(), ensureAgentRuntimeSchema()]);
  return query<AgentRow>(`SELECT *, TIMESTAMPDIFF(SECOND, last_report_at, CURRENT_TIMESTAMP) AS report_age_seconds,
    TIMESTAMPDIFF(SECOND, last_connected_at, CURRENT_TIMESTAMP) AS channel_age_seconds,
    CASE WHEN device_type = 'local' AND transport_mode <> 'reverse-ws' THEN IF(connection_status = 'connected' AND TIMESTAMPDIFF(SECOND, last_connected_at, CURRENT_TIMESTAMP) <= ${LOCAL_CHANNEL_LEASE_SECONDS}, 'online', 'offline')
         WHEN TIMESTAMPDIFF(SECOND, last_report_at, CURRENT_TIMESTAMP) <= ${AGENT_LEASE_SECONDS} THEN 'online' ELSE 'offline' END AS status
    FROM weacon_agents ORDER BY last_report_at DESC`);
}

/** Agents bound to a specific user — powers the per-user DevBox page. */
export async function listAgentsByOwner(ssoId: string): Promise<AgentRow[]> {
  await Promise.all([ensureAgentNameSchema(), ensureAgentRuntimeSchema()]);
  return query<AgentRow>(
    `SELECT *, TIMESTAMPDIFF(SECOND, last_report_at, CURRENT_TIMESTAMP) AS report_age_seconds,
       TIMESTAMPDIFF(SECOND, last_connected_at, CURRENT_TIMESTAMP) AS channel_age_seconds,
       CASE WHEN device_type = 'local' AND transport_mode <> 'reverse-ws' THEN IF(connection_status = 'connected' AND TIMESTAMPDIFF(SECOND, last_connected_at, CURRENT_TIMESTAMP) <= ${LOCAL_CHANNEL_LEASE_SECONDS}, 'online', 'offline')
            WHEN TIMESTAMPDIFF(SECOND, last_report_at, CURRENT_TIMESTAMP) <= ${AGENT_LEASE_SECONDS} THEN 'online' ELSE 'offline' END AS status
       FROM weacon_agents WHERE owner_sso_id = ? ORDER BY last_report_at DESC`,
    [ssoId],
  );
}

export async function getAgent(agentId: string): Promise<AgentRow | null> {
  await Promise.all([ensureAgentNameSchema(), ensureAgentRuntimeSchema()]);
  return queryOne<AgentRow>(
    'SELECT *, TIMESTAMPDIFF(SECOND, last_report_at, CURRENT_TIMESTAMP) AS report_age_seconds, TIMESTAMPDIFF(SECOND, last_connected_at, CURRENT_TIMESTAMP) AS channel_age_seconds FROM weacon_agents WHERE agent_id = ?',
    [agentId],
  );
}

export async function updateAgentName(agentId: string, name: string): Promise<boolean> {
  await ensureAgentNameSchema();
  const res = await execute('UPDATE weacon_agents SET name = ? WHERE agent_id = ?', [name, agentId]);
  return res.affectedRows > 0;
}

export async function updateDefaultAiAgentProvider(
  agentId: string,
  ownerSsoId: string,
  provider: string | null,
): Promise<void> {
  await execute(
    'UPDATE weacon_agents SET default_ai_agent_provider = ? WHERE agent_id = ? AND owner_sso_id = ?',
    [provider, agentId, ownerSsoId],
  );
}

/**
 * Delete an agent's row (powers「删除 DevBox」). Only the agents row is removed;
 * its callbacks / notifications history is left intact (agent_id is not a hard
 * FK, so past execution records / notifications stay readable). Returns true
 * when a row was actually deleted. NOTE: this does NOT stop the machine's
 * processes — the caller must first dispatch the `shutdown` action so the
 * supervision stack (weacon-cli + agent) is gone and won't re-report and
 * recreate this row on its next heartbeat.
 */
export async function deleteAgent(agentId: string): Promise<boolean> {
  await execute(
    `UPDATE weacon_user_bots SET conversation_enabled = 0, agent_id = NULL, task_id = NULL,
       provider = NULL, config_version = config_version + 1 WHERE agent_id = ?`,
    [agentId],
  );
  const res = await execute('DELETE FROM weacon_agents WHERE agent_id = ?', [agentId]);
  return res.affectedRows > 0;
}

export interface DispatchResult {
  ok: boolean;
  status: number;
  body: unknown;
  /** The action id minted for this dispatch (echoed by the agent on callbacks). */
  actionId: string;
  /** True when this call returned the durable outcome of an earlier dispatch with the same action id. */
  deduplicated?: boolean;
  /** Authoritative local preflight result: this invocation never handed the action to a transport/queue. */
  notDispatched?: true;
}

// Read-only diagnostics must never create lifecycle rows, even with persist:true.
const CHAT_SEND_ACTIONS_FOR_BINDING = new Set(['task-chat-send', 'task-chat-send-codex', 'task-chat-send-traex', 'task-chat-send-pi', 'task-chat-send-dsh', 'task-chat-send-antigravity']);
const UNLOGGED_QUERY_ACTIONS = new Set(['file-list', 'file-read', 'aiagent-capabilities', 'plugin-status', 'plugin-reconcile', 'ping']);
const EPHEMERAL_ACTIONS = new Set([
  'action-history',
  'port-list',
  'repo-scan',
  'task-git',
  'task-chat-send',
  'task-chat-send-codex',
  'task-chat-send-traex',
  'task-chat-send-pi',
  'task-chat-send-dsh',
  'task-chat-send-antigravity',
  'task-chat-title-generate',
  'chat-session-transfer',
  'chat-search',
  'task-script-list',
  'task-script-logs',
  'task-automation-list',
  'task-automation-scan',
  'task-automation-retry',
  'task-automation-cancel',
]);

function agentRuntimeIdentity(agent: AgentRow): string {
  return JSON.stringify([
    agent.instance_id, agent.version, agent.ip, agent.port, agent.device_type, agent.transport_mode, agent.owner_sso_id,
  ]);
}

/**
 * Look up an agent's reported ip:port and forward an action to its
 * POST /action endpoint. This is the core Weacon → agent hop.
 *
 * We mint an `actionId` here and inject it into the forwarded body so the agent
 * can echo it on every callback. Claude/Codex chat actions are deliberately
 * ephemeral: they skip action_dispatches; history-capable agents also skip
 * callbacks and only feed realtime SSE. Other actions remain durable.
 *
 * Direct requests carry the bound device credential. Outbound channels authenticate at setup.
 */
export async function dispatchAction(
  agentId: string,
  action: { type: string; payload?: unknown },
  opts: {
    timeoutMs?: number;
    actionId?: string;
    chatCreationActorSsoId?: string;
    /** Supplied by an owner-authorized Chat entry point, never by an action payload. */
    orchestratorTurn?: true;
    affectsCircuitBreaker?: boolean;
    persist?: boolean;
    /** Optional low-sensitivity projection stored instead of the dispatched payload. */
    persistedRequestPayload?: unknown;
    /** Reserved for the owner-authorized local Chat service, never a request payload field. */
    localChatControl?: true;
    agentChatActorSsoId?: string;
    botAgentFirstTurn?: BotAgentFirstTurn;
    /** Bot Team Agent snapshots must survive later task-wide runtime changes. */
    requireStableAgentChatRuntime?: true;
    /** A server-selected personal Bot fallback can write the Task runtime on older Agents. */
    guardLegacyBotOverlay?: true;
  } = {},
): Promise<DispatchResult> {
  const actionId = opts.actionId ?? randomUUID();
  const { assertManagedActionTarget, LocalChatReadOnlyError, ManagedChatDeletingError } = await import('../local-chats/access');
  let chatKind: string | undefined;
  try {
    chatKind = await assertManagedActionTarget(action, opts.localChatControl === true);
  } catch (error) {
    if (!(error instanceof LocalChatReadOnlyError || error instanceof ManagedChatDeletingError)) throw error;
    return { ok: false, status: error.status, actionId, notDispatched: true,
      body: { ok: false, code: error.code, error: error.message } };
  }
  try {
    const { prepareTemporaryChatAction } = await import('../tasks/temporary-chat-action');
    action = await prepareTemporaryChatAction(agentId, action);
  } catch (error) {
    return { ok: false, status: 409, actionId, notDispatched: true,
      body: { ok: false, error: error instanceof Error ? error.message : '临时对话已失效，请刷新后重试' } };
  }
  let requiresStableAgentRuntime = opts.requireStableAgentChatRuntime === true;
  if (chatKind === 'task-chat' && CHAT_SEND_ACTIONS_FOR_BINDING.has(action.type) && !opts.guardLegacyBotOverlay) {
    const body = action.payload as Record<string, unknown> | undefined;
    if (body && typeof body.chatId === 'string' && (body.operation === undefined || body.operation === 'turn')) {
      try {
        const { validateLegacyBotAgentContinuation } = await import('../user-bot-gateway/store');
        await validateLegacyBotAgentContinuation(body.chatId, body);
      } catch (error) {
        return { ok: false, status: 409, actionId, notDispatched: true,
          body: { ok: false, code: 'AGENT_CHAT_BINDING', error: error instanceof Error ? error.message : 'Bot Agent 对话绑定不可用' } };
      }
    }
  }
  if (chatKind === 'agent-chat' && CHAT_SEND_ACTIONS_FOR_BINDING.has(action.type)) {
    const body = action.payload as Record<string, unknown> | undefined;
    if (body && typeof body.chatId === 'string' && (body.operation === undefined || body.operation === 'turn')) {
      try {
        const { getChatById, getTaskForChatOwner } = await import('../tasks/registry');
        const chat = await getChatById(body.chatId);
        if (!chat || chat.chat_kind !== 'agent-chat') throw new Error('Agent 对话已失效');
        const task = await getTaskForChatOwner(chat.owner_sso_id, chat.task_id);
        if (!task || task.archived_at || task.status === 'deleting' || task.agent_id !== agentId || chat.task_id !== body.taskId) {
          throw new Error('Agent 对话的 Task 或 DevBox 已失效');
        }
        const { prepareBoundAgentTurn, readAgentChatRef } = await import('../tasks/agent-chats');
        const ref = await readAgentChatRef(chat.chat_id);
        if (!ref || ref.task_id !== task.task_id) throw new Error('Agent 对话绑定不可用');
        if (ref.source === 'bot') {
          const { providerAction } = await import('../tasks/providers');
          if (action.type !== providerAction(chat.provider)) throw new Error('Bot Agent 对话的 AI Agent 与绑定不符');
          const { prepareBotAgentTurn } = await import('../tasks/bot-agent-chat-turn');
          const prepared = await prepareBotAgentTurn(chat, ref, body, actionId, opts.botAgentFirstTurn);
          action = { ...action, payload: prepared.payload };
          requiresStableAgentRuntime = prepared.requiresStableRuntime;
        } else {
          const prepared = await prepareBoundAgentTurn(chat, opts.agentChatActorSsoId ?? chat.owner_sso_id, String(body.text ?? ''));
          action = { ...action, payload: { ...body, text: prepared.text, taskAgentRuntime: prepared.runtime } };
        }
      } catch (error) {
        return { ok: false, status: 409, actionId, notDispatched: true, body: { ok: false, code: 'AGENT_CHAT_BINDING', error: error instanceof Error ? error.message : 'Agent 对话绑定不可用' } };
      }
    }
  }
  const turnPayload = action.payload as {
    taskId?: string;
    taskAgentRuntime?: { files?: Array<{ path: string; encoding?: string }>; chatScoped?: boolean };
    agentMentionTurn?: boolean;
  } | undefined;
  const agentRuntime = turnPayload?.taskAgentRuntime;
  const requiresAgentChat = agentRuntime?.chatScoped === true || turnPayload?.agentMentionTurn === true;
  const guardedLegacy = opts.guardLegacyBotOverlay === true && agentRuntime != null && !agentRuntime.chatScoped;
  const runtimeUnavailable = (): DispatchResult => ({ ok: false, status: 503, actionId, notDispatched: true,
    body: { ok: false, code: 'BOT_AGENT_CAPABILITY_UNAVAILABLE', error: '暂时无法确认开发机会话资产能力，请稍后重试' } });
  const overlayConflict = (error: string): DispatchResult => ({ ok: false, status: 409, actionId, notDispatched: true,
    body: { ok: false, code: 'BOT_TASK_OVERLAY_CONFLICT', error } });
  let verifiedReceiver: AgentRow | undefined;
  if (guardedLegacy || opts.botAgentFirstTurn) {
    verifiedReceiver = await getAgent(agentId).catch(() => null) ?? undefined;
    if (!verifiedReceiver) return runtimeUnavailable();
  }
  let overlayReservation: 'legacy' | 'scoped' | undefined;
  if (agentRuntime?.files !== undefined || requiresAgentChat || guardedLegacy) {
    try {
      const capability = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { persist: false, affectsCircuitBreaker: false })
        .catch((error: unknown) => {
          if (guardedLegacy || opts.botAgentFirstTurn) return null;
          throw error;
        });
      if (!capability) return runtimeUnavailable();
      const body = capability.body as { ok?: boolean; result?: {
        agentAssets?: number; agentChat?: number; agentChatPreservesTaskOverlay?: number;
        providers?: unknown;
      } } | null;
      const supported = body?.result;
      if ((guardedLegacy || opts.botAgentFirstTurn)
        && (!capability.ok || body?.ok !== true || !supported?.providers
          || typeof supported.providers !== 'object' || Array.isArray(supported.providers))) {
        return runtimeUnavailable();
      }
      if (requiresStableAgentRuntime && (!capability.ok || supported?.agentChatPreservesTaskOverlay !== 1)) {
        throw new Error('个人 Bot 的 Agent 对话需要升级开发机 weacon-agent 以隔离会话资产');
      }
      if (!capability.ok || (agentRuntime?.files !== undefined && supported?.agentAssets !== 1)
        || (requiresAgentChat && supported?.agentChat !== 1)) {
        throw new Error('此 Agent 包含完整文件资产，请先升级开发机 weacon-agent 后重试');
      }
      // Send each byte once: files is authoritative for capable consumers.
      if (agentRuntime?.files !== undefined) {
        const { skills: _legacySkills, ...completeRuntime } = agentRuntime as typeof agentRuntime & { skills?: unknown };
        action = { ...action, payload: { ...(action.payload as Record<string, unknown>), taskAgentRuntime: completeRuntime } };
      }
      if (supported?.agentChatPreservesTaskOverlay !== 1) {
        if (guardedLegacy && (supported?.agentAssets !== undefined || supported?.agentChat !== undefined)) overlayReservation = 'legacy';
        if (agentRuntime?.chatScoped === true && turnPayload?.taskId) overlayReservation = 'scoped';
      }
    } catch (error) {
      return { ok: false, status: 409, actionId, notDispatched: true,
        body: { ok: false, code: 'AGENT_ASSETS_UNSUPPORTED', error: error instanceof Error ? error.message : 'Agent 资产能力检查失败' } };
    }
  }
  const overlayTaskId = turnPayload?.taskId ?? '';
  if (overlayReservation === 'legacy') {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(overlayTaskId)) return overlayConflict('无法核验群聊 Task 的会话资产');
    const root = `~/.weacon/tasks/${overlayTaskId}`;
    try {
      const snapshot = await dispatchAction(agentId, {
        type: 'file-read', payload: { path: `${root}/agent-runtime/chats`, allowedRoot: root, limit: 1, encoding: 'base64', length: 1 },
      }, { persist: false, affectsCircuitBreaker: false });
      const body = snapshot.body as { ok?: boolean; result?: {
        kind?: string; exists?: boolean; entries?: unknown[]; truncated?: boolean; directoryChanged?: boolean;
      } } | null;
      const result = body?.result;
      if (!snapshot.ok || body?.ok !== true || !result || result.directoryChanged) return runtimeUnavailable();
      const absent = result.exists === false && result.kind === 'missing';
      const empty = result.exists === true && result.kind === 'directory'
        && Array.isArray(result.entries) && result.entries.length === 0 && result.truncated === false;
      if (!empty && result.exists === true) {
        return overlayConflict('当前 Task 已有独立 Agent 会话资产，请更新开发机 weacon-agent 以保留会话资产');
      }
      if (!absent && !empty) return runtimeUnavailable();
    } catch {
      return runtimeUnavailable();
    }
  }
  let personalApiSnapshot: Record<string, unknown> | undefined;
  if (action.type === 'task-chat-send-codex') {
    try {
      const { prepareCodexApiAction, codexApiDispatchSnapshot } = await import('../codex-api/dispatch');
      action = await prepareCodexApiAction(agentId, action, actionId, async () => {
        const capability = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { persist: false, affectsCircuitBreaker: false });
        return capability.ok && (capability.body as { result?: { providers?: { codex?: { personalApi?: number } } } } | null)?.result?.providers?.codex?.personalApi === 2;
      });
      if ((action.payload as { codexApi?: unknown } | undefined)?.codexApi) {
        personalApiSnapshot = codexApiDispatchSnapshot(action.payload, opts.persistedRequestPayload);
      }
    } catch (error) {
      return { ok: false, status: 409, actionId, notDispatched: true, body: { error: error instanceof Error ? error.message : '个人 API 授权失败' } };
    }
  }
  if (personalApiSnapshot) opts = { ...opts, persist: true, persistedRequestPayload: personalApiSnapshot };
  if (verifiedReceiver) {
    const current = await getAgent(agentId).catch(() => null);
    if (!current || agentRuntimeIdentity(current) !== agentRuntimeIdentity(verifiedReceiver)) return runtimeUnavailable();
    verifiedReceiver = current;
  }
  if (overlayReservation === 'legacy') opts = { ...opts, persist: true };
  const affectsCircuitBreaker = opts.affectsCircuitBreaker ?? !isOptionalProbeAction(action.type);
  const persist = !UNLOGGED_QUERY_ACTIONS.has(action.type) && (opts.persist ?? !EPHEMERAL_ACTIONS.has(action.type));
  const persistedRequestPayload = overlayReservation === 'legacy'
    ? { ...opts.persistedRequestPayload as Record<string, unknown>, taskId: overlayTaskId, guardLegacyBotOverlay: true }
    : opts.persistedRequestPayload === undefined ? action.payload : opts.persistedRequestPayload;
  const insertDispatch = (write: typeof execute) => persist
    ? write(
        `INSERT IGNORE INTO weacon_action_dispatches (action_id, agent_id, action_type, status, request_payload)
         VALUES (?, ?, ?, 'dispatching', ?)`,
        [actionId, agentId, action.type, persistedRequestPayload == null ? null : JSON.stringify(persistedRequestPayload)],
      )
    : Promise.resolve(null);
  if (persist || overlayReservation) await ensureReliabilitySchema();
  let created: Awaited<ReturnType<typeof insertDispatch>>;
  if (overlayReservation) {
    let guard: typeof import('./bot-task-overlay-guard') | undefined;
    try {
      guard = await import('./bot-task-overlay-guard');
      created = await guard.reserveBotTaskOverlayDispatch({ agentId, taskId: overlayTaskId, kind: overlayReservation }, insertDispatch);
    } catch (error) {
      if (guard && error instanceof guard.BotTaskOverlayConflict) return overlayConflict(error.message);
      return runtimeUnavailable();
    }
  } else {
    created = await insertDispatch(execute);
  }
  if (created && created.affectedRows === 0) {
    const existing = await queryOne<{ agent_id: string; action_type: string; status: string; response_status: number | null; response_body: unknown; error: string | null }>(
      `SELECT agent_id, action_type, status, response_status, response_body, error
         FROM weacon_action_dispatches WHERE action_id = ?`,
      [actionId],
    );
    if (!existing || existing.agent_id !== agentId || existing.action_type !== action.type) {
      return { ok: false, status: 409, body: { error: `action id conflict: ${actionId}` }, actionId };
    }
    if (existing.status === 'dispatching' || existing.status === 'unknown') {
      return { ok: false, status: overlayReservation === 'legacy' ? 504 : 409,
        body: { error: 'action dispatch outcome is unknown; inspect the execution record before retrying' }, actionId };
    }
    return {
      ok: existing.status !== 'failed',
      status: existing.response_status ?? (existing.status === 'failed' ? 502 : 202),
      body: existing.response_body ?? { ok: existing.status !== 'failed', deduplicated: true, status: existing.status, error: existing.error },
      actionId,
      deduplicated: true,
    };
  }
  const reject = async (status: number, error: string): Promise<DispatchResult> => {
    const body = { error };
    if (persist) await execute(
      `UPDATE weacon_action_dispatches SET status = 'failed', response_status = ?, response_body = ?, error = ? WHERE action_id = ?`,
      [status, JSON.stringify(body), error, actionId],
    ).catch(() => undefined);
    return { ok: false, status, body, actionId, notDispatched: true };
  };
  let agent: AgentRow | null;
  try { agent = verifiedReceiver ?? await getAgent(agentId); }
  catch (error) { return reject(503, transportErrorMessage(error)); }
  if (!agent) return reject(404, `unknown agent: ${agentId}`);

  if (action.type.startsWith('task-chat-send')) {
    const { chatCreationContext: _untrusted, orchestratorTurnContext: _untrustedOrchestrator, ...payload } =
      (action.payload ?? {}) as Record<string, unknown>;
    if ((!payload.operation || payload.operation === 'turn')
      && opts.chatCreationActorSsoId && opts.chatCreationActorSsoId === agent.owner_sso_id) {
      payload.chatCreationContext = 1;
    }
    if ((!payload.operation || payload.operation === 'turn') && opts.orchestratorTurn && typeof payload.taskId === 'string') {
      if (await import('../team-digital-employees/orchestrator-access')
        .then(({ orchestratorTurnAllowed }) => orchestratorTurnAllowed(agentId)).catch(() => false)) {
        payload.orchestratorTurnContext = 1;
      }
    }
    action = { ...action, payload };
  }

  if (action.type === 'task-chat-send' || /^task-chat-send-(codex|traex|pi)$/.test(action.type)) {
    const operation = (action.payload as { operation?: string } | undefined)?.operation;
    if (!operation || operation === 'turn') {
      try {
        const { botContextDispatchPayload } = await import('../bot-context/origins');
        action = { ...action, payload: await botContextDispatchPayload(agentId, action.payload, actionId) };
      } catch {
        // Optional recall must not interrupt normal chat. Never retain caller-supplied scope.
        const { botContext: _untrusted, ...plain } = (action.payload ?? {}) as Record<string, unknown>;
        action = { ...action, payload: plain };
      }
    }
  }
  const payload = action.payload as { turnContext?: unknown; operation?: string } | null;
  if (action.type.startsWith('task-chat-send') && payload?.turnContext) {
    let supported = false;
    try {
      supported = await supportsTurnContext(`${agentId}:${agent.instance_id}:${agent.version}:${action.type}`, async () => {
        const reply = await dispatchAction(agentId, { type: 'aiagent-capabilities' }, { affectsCircuitBreaker: false, persist: false });
        if (!reply.ok) throw new Error((reply.body as { error?: string } | null)?.error || '无法确认 Agent 身份上下文能力');
        return turnContextSupported((reply.body as { result?: unknown } | null)?.result, action.type);
      });
    } catch { /* Optional enrichment must not make an existing conversation unavailable. */ }
    if (!supported) {
      const legacyPayload = { ...payload };
      delete legacyPayload.turnContext;
      action = { ...action, payload: legacyPayload };
    }
  }

  // Explicit opt-in only: WS has its own queue, connection lease and result
  // path. It never falls through to direct HTTP or the existing reverse SSE.
  if (agent.transport_mode === 'reverse-ws') {
    let dispatchWsAction: typeof import('./ws-channel').dispatchWsAction;
    try { ({ dispatchWsAction } = await import('./ws-channel')); }
    catch (error) { return reject(503, transportErrorMessage(error)); }
    return dispatchWsAction(agentId, action, { actionId, timeoutMs: opts.timeoutMs, persist });
  }

  // Local devices are never contacted through their reported private IP. They
  // receive the same action envelope over the reverse channel they initiated.
  if (agent.device_type === 'local') {
    let dispatchReverseAction: typeof import('./reverse-channel').dispatchReverseAction;
    try { ({ dispatchReverseAction } = await import('./reverse-channel')); }
    catch (error) { return reject(503, transportErrorMessage(error)); }
    return dispatchReverseAction(agent, action, { actionId, timeoutMs: opts.timeoutMs, persist });
  }

  if ((agent.report_age_seconds ?? Number.POSITIVE_INFINITY) > AGENT_LEASE_SECONDS) {
    return reject(503, `agent offline: last report was ${agent.report_age_seconds ?? 'unknown'}s ago`);
  }
  const health = dispatchHealth.get(agentId) ?? { inflight: 0, failures: 0, openUntil: 0 };
  // Ping is the recovery probe: allow it through an open circuit so users do
  // not have to wait for the full cooldown after connectivity has recovered.
  if (!canDispatchThroughCircuit(action.type, health.openUntil)) {
    return reject(503, 'agent temporarily unavailable; circuit breaker is open');
  }
  // A completed cooldown starts a fresh consecutive-failure window. Without
  // this reset, one later failure would immediately reopen a circuit whose
  // threshold had already been reached before the cooldown.
  if (health.openUntil > 0 && health.openUntil <= Date.now()) {
    health.failures = 0;
    health.openUntil = 0;
  }
  health.inflight += 1;
  dispatchHealth.set(agentId, health);

  const url = `http://${agent.ip}:${agent.port}/action`;
  let transportAttempted = false;
  try {
    const { getBoundAuthForAgent } = await import('../devbox/keys');
    const agentAuth = await getBoundAuthForAgent(agentId);
    const encodedAction = JSON.stringify({ ...action, actionId });
    const request = () => {
      transportAttempted = true;
      return proxyAwareFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(agentAuth ? { authorization: `Bearer ${agentAuth}` } : {}),
        },
        body: encodedAction,
        timeoutMs: opts.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS,
      });
    };
    const res = await requestWithProbeRetry(action.type, request, PROBE_RETRY_DELAY_MS);
    let body: unknown = null;
    try {
      body = res.text ? JSON.parse(res.text) : null;
    } catch {
      body = null;
    }
    const agentReply = body as { type?: string; ok?: boolean } | null;
    const overlayWriteUnknown = overlayReservation === 'legacy' && !res.ok
      && (agentReply?.type !== action.type || agentReply.ok !== false);
    if (persist) await execute(
      `UPDATE weacon_action_dispatches SET status = IF(status = 'dispatching', ?, status), response_status = ?, response_body = ?, error = ?
        WHERE action_id = ?`,
      [
        overlayWriteUnknown ? 'unknown' : res.ok ? 'accepted' : 'failed',
        res.status,
        body == null ? null : JSON.stringify(body),
        res.ok ? null : `agent returned HTTP ${res.status}`,
        actionId,
      ],
    );
    // 4xx means the agent was reached and deliberately rejected the action
    // (for example, retrying while a task hook is already running). It must not
    // poison transport health or open the circuit breaker.
    recordCircuitResponse(health, res, affectsCircuitBreaker);
    return { ok: res.ok, status: overlayWriteUnknown ? 504 : res.status, body, actionId };
  } catch (err) {
    if (!transportAttempted) return reject(503, transportErrorMessage(err));
    recordCircuitTransportFailure(health, affectsCircuitBreaker);
    const message = `failed to reach agent at ${url}: ${transportErrorMessage(err)}`;
    if (persist) await execute(
      `UPDATE weacon_action_dispatches SET status = IF(status = 'dispatching', 'unknown', status), response_status = 504, error = ? WHERE action_id = ?`,
      [message, actionId],
    );
    return {
      ok: false,
      status: 504,
      body: { error: message },
      actionId,
    };
  } finally {
    health.inflight = Math.max(0, health.inflight - 1);
    if (affectsCircuitBreaker && health.failures >= CIRCUIT_FAILURE_THRESHOLD) {
      health.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    }
    dispatchHealth.set(agentId, health);
  }
}

export interface CallbackInput {
  /** Agent-minted stable delivery id. Retries reuse it for idempotent ingest. */
  eventId?: string;
  agentId?: string;
  version?: string;
  /** The action run this callback belongs to (shared across its stages). */
  actionId?: string;
  /** The action kind, e.g. 'repo-clone'. */
  actionType?: string;
  /** The stage/event within the run: 'started' | 'progress' | 'done' | 'failed'. */
  type: string;
  payload?: unknown;
  /** Agent-settable: force a notification even for a non-terminal stage. */
  notify?: boolean;
}

export async function getTaskCreatePayload(taskId: string): Promise<Record<string, unknown> | null> {
  await ensureReliabilitySchema();
  const row = await queryOne<{ request_payload: Record<string, unknown> | string | null }>(
    `SELECT request_payload
       FROM weacon_action_dispatches
      WHERE action_type = 'task-create'
        AND JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.taskId')) = ?
      ORDER BY created_at ASC, action_id ASC
      LIMIT 1`,
    [taskId],
  );
  if (!row?.request_payload) return null;
  if (typeof row.request_payload === 'string') {
    try {
      return JSON.parse(row.request_payload) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return row.request_payload;
}

function supportsLocalActionHistory(version: string | undefined): boolean {
  const match = version?.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const current = match.slice(1).map(Number);
  const minimum = [0, 0, 63];
  for (let index = 0; index < minimum.length; index += 1) {
    if (current[index] !== minimum[index]) return current[index] > minimum[index];
  }
  return true;
}

export async function recordCallback(input: CallbackInput): Promise<{ id: number; inserted: boolean }> {
  await ensureReliabilitySchema();
  const notify = input.notify === true;
  const keepStandaloneEvent =
    input.actionType === 'agent-notify'
    || input.actionType === 'task-chat-send'
    || input.actionType === 'task-chat-send-codex'
    || input.actionType === 'task-chat-send-traex'
    // Pi can reject a prompt before creating an assistant entry in the native session.
    || (input.actionType === 'task-chat-send-pi' && input.type === 'chat-failed'
      && (input.payload as { operation?: string } | undefined)?.operation !== 'compact')
    || !supportsLocalActionHistory(input.version);
  const standalone = keepStandaloneEvent
    ? await execute(
        `INSERT INTO weacon_callbacks (event_id, agent_id, action_id, action_type, type, payload, notify)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
        [
          input.eventId ?? null,
          input.agentId ?? null,
          input.actionId ?? null,
          input.actionType ?? null,
          input.type,
          input.payload != null ? JSON.stringify(input.payload) : null,
          notify ? 1 : 0,
        ],
      )
    : null;
  // Detailed action events live exclusively in the DevBox audit JSONL. The
  // platform keeps only the one-row dispatch lifecycle index.
  const indexed = input.actionId
    ? await execute(
        `UPDATE weacon_action_dispatches
            SET status = ?, response_body = IF(?, ?, response_body),
                error = IF(?, JSON_UNQUOTE(JSON_EXTRACT(?, '$.error')), error)
          WHERE action_id = ? AND status NOT IN ('done', 'failed')`,
        [
          input.type,
          input.type === 'done' || input.type === 'failed' ? 1 : 0,
          input.payload != null ? JSON.stringify(input.payload) : null,
          input.type === 'failed' ? 1 : 0,
          input.payload != null ? JSON.stringify(input.payload) : null,
          input.actionId,
        ],
      )
    : null;
  const inserted = standalone ? standalone.affectedRows === 1 : Boolean(indexed?.affectedRows);
  // Callback liveness is independent of the complete active_chats snapshot.
  // Every callback carries the agent's current version; refresh the stored
  // version (and liveness) so the UI reflects it right after a self-update,
  // without waiting for the next startup report.
  if (input.agentId && input.version) {
    await execute(
      `UPDATE weacon_agents SET version = ?, status = 'online', last_report_at = CURRENT_TIMESTAMP
       WHERE agent_id = ?`,
      [input.version, input.agentId],
    );
  }
  // Derive a per-user notification for conclusive events: terminal stages
  // (done/failed) or anything the agent explicitly flagged. Best-effort — a
  // notification failure must not fail the callback ingest.
  const conclusive = shouldCreateCallbackNotification({
    actionType: input.actionType,
    type: input.type,
    notify,
  });
  const chatId = (input.payload as { chatId?: unknown } | undefined)?.chatId;
  const temporary = conclusive && typeof chatId === 'string' ? await queryOne<{ chat_kind: string }>(
    'SELECT chat_kind FROM weacon_task_chats WHERE chat_id = ?', [chatId],
  ) : null;
  if (conclusive && input.agentId && temporary?.chat_kind !== 'temporary-chat') {
    try {
      await createNotificationForCallback(standalone?.insertId ?? null, input);
    } catch (err) {
      console.warn('[weacon] failed to create notification:', err instanceof Error ? err.message : err);
    }
  }
  return { id: standalone?.insertId ?? 0, inserted };
}

export async function isAgentNotificationExpired(eventId: string, reportedCreatedAt?: string): Promise<boolean> {
  const reportedTimestamp = reportedCreatedAt ? Date.parse(reportedCreatedAt) : Number.NaN;
  if (Number.isFinite(reportedTimestamp) && reportedTimestamp <= Date.now() - 10 * 60 * 1000) return true;
  const row = await queryOne<{ expired: number }>(
    `SELECT created_at <= DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 10 MINUTE) AS expired
       FROM weacon_callbacks WHERE event_id = ? AND action_type = 'agent-notify'`,
    [eventId],
  );
  return Number(row?.expired) === 1;
}

/**
 * Record a synchronous platform-driven action's lifecycle in its one-row
 * dispatch index and derive the terminal notification.
 */
export async function recordActionOutcome(args: {
  agentId: string;
  actionId: string;
  actionType: string;
  ok: boolean;
  /** Terminal-stage payload (title/notification derive from actionType + this). */
  payload?: unknown;
  /** When ok:false, the failure reason (folded into the payload as `error`). */
  error?: string;
}): Promise<void> {
  try {
    // started: marks the run's beginning on the timeline (no notification —
    // recordCallback only notifies on done/failed/notify).
    await recordCallback({
      agentId: args.agentId,
      actionId: args.actionId,
      actionType: args.actionType,
      type: 'started',
    });
    const terminalPayload =
      args.ok
        ? args.payload
        : { ...(typeof args.payload === 'object' && args.payload ? args.payload : {}), error: args.error };
    await recordCallback({
      agentId: args.agentId,
      actionId: args.actionId,
      actionType: args.actionType,
      type: args.ok ? 'done' : 'failed',
      payload: terminalPayload,
    });
  } catch (err) {
    console.warn('[weacon] failed to record action outcome:', err instanceof Error ? err.message : err);
  }
}

/**
 * Turn a conclusive callback into a notification for the agent's owner. Resolves
 * the owner (and hostname is looked up at read time via JOIN, not stored). No
 * owner → no notification (unbound/legacy agents never notify anyone).
 */
async function createNotificationForCallback(callbackId: number | null, input: CallbackInput): Promise<void> {
  const agent = input.agentId ? await getAgent(input.agentId) : null;
  const ownerSsoId = agent?.owner_sso_id;
  if (!ownerSsoId) return;

  const p = (input.payload ?? {}) as Record<string, unknown>;
  if (input.actionType === 'agent-notify' && p.channel === 'bot') return;
  const ok = input.type === 'failed' ? false : input.type === 'done' ? true : undefined;
  const title = composeNotificationTitle(input.actionType, input.type, p);
  const content =
    input.actionType === 'agent-notify' && typeof p.message === 'string'
      ? p.message.slice(0, 16_000)
      : null;

  await execute(
    `INSERT INTO weacon_notifications
       (owner_sso_id, agent_id, action_id, action_type, stage, title, content, ok, callback_id)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM weacon_notifications
         WHERE (? IS NOT NULL AND callback_id = ?)
            OR (? IS NULL AND action_id <=> ? AND action_type <=> ? AND stage = ?)
      )`,
    [
      ownerSsoId,
      input.agentId ?? null,
      input.actionId ?? null,
      input.actionType ?? null,
      input.type,
      title,
      content,
      ok == null ? null : ok ? 1 : 0,
      callbackId,
      callbackId,
      callbackId,
      callbackId,
      input.actionId ?? null,
      input.actionType ?? null,
      input.type,
    ],
  );
}

/** Human-readable notification title, composed server-side. */
export function composeNotificationTitle(
  actionType: string | undefined,
  stage: string,
  payload: Record<string, unknown>,
): string {
  const name = typeof payload.name === 'string' ? payload.name : '';
  if (actionType === 'task-chat-send-antigravity') {
    return stage === 'chat-failed' || stage === 'failed' ? 'Antigravity 对话失败'
      : stage === 'chat-done' || stage === 'done' ? 'Antigravity 有新回复' : 'Antigravity 对话更新';
  }
  if (actionType === 'agent-notify') {
    const title = typeof payload.title === 'string' ? payload.title.trim() : '';
    return (title || 'Weacon notification').slice(0, 255);
  }
  if (actionType === 'repo-clone') {
    const verb = stage === 'done' ? '成功' : stage === 'failed' ? '失败' : stage;
    return name ? `仓库 ${name} clone ${verb}` : `仓库 clone ${verb}`;
  }
  if (actionType === 'repo-delete') {
    const verb = stage === 'done' ? '删除成功' : stage === 'failed' ? '删除失败' : stage;
    return name ? `仓库 ${name} ${verb}` : `仓库${verb}`;
  }
  if (actionType === 'repo-link') {
    const verb = stage === 'done' ? '关联成功' : stage === 'failed' ? '关联失败' : stage;
    return name ? `仓库 ${name} ${verb}` : `仓库${verb}`;
  }
  if (actionType === 'repo-unlink') {
    const verb = stage === 'done' ? '已解除关联' : stage === 'failed' ? '解除关联失败' : stage;
    return name ? `仓库 ${name} ${verb}` : `仓库${verb}`;
  }
  if (actionType === 'update-agent') {
    if (stage === 'failed') return 'weacon-agent 更新失败';
    const from = typeof payload.from === 'string' ? payload.from : '';
    const to = typeof payload.to === 'string' ? payload.to : '';
    if (payload.updated === false) return `weacon-agent 已是最新${to ? `（${to}）` : ''}`;
    return from && to ? `weacon-agent 已更新：${from} → ${to}` : 'weacon-agent 更新成功';
  }
  if (actionType === 'plugin-install') {
    return stage === 'failed' ? 'Weacon Plugin 安装未全部完成，请查看结果' : 'Weacon Plugin 安装完成';
  }
  if (actionType === 'plugin-uninstall') {
    return stage === 'failed' ? 'Weacon Plugin 卸载未全部完成，请查看结果' : 'Weacon Plugin 卸载完成';
  }
  if (actionType === 'restart-agent') {
    return stage === 'failed' ? 'DevBox 重启失败' : 'DevBox 重启成功，已重新建联';
  }
  if (actionType === 'port-kill') {
    const port = typeof payload.port === 'number' ? payload.port : '';
    const pid = typeof payload.pid === 'number' ? payload.pid : '';
    const verb = stage === 'done' ? '终止成功' : stage === 'failed' ? '终止失败' : stage;
    const target = port ? `端口 ${port}` : pid ? `进程 ${pid}` : '端口进程';
    return `${target}${verb}`;
  }
  if (actionType === 'port-discovered') {
    const ports = Array.isArray(payload.ports)
      ? payload.ports.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      : [];
    const numbers = ports
      .map((item) => (typeof item.port === 'number' ? item.port : null))
      .filter((port): port is number => port !== null);
    if (ports.length === 1) {
      const processName = typeof ports[0].process === 'string' ? ports[0].process : '';
      return `新增内网端口${numbers[0] ? ` ${numbers[0]}` : ''}${processName ? `（${processName}）` : ''}`.slice(0, 255);
    }
    return `新增 ${ports.length} 个内网端口${numbers.length ? `：${numbers.join('、')}` : ''}`.slice(0, 255);
  }
  if (actionType === 'task-create') {
    // 标识优先用 featureId，退回 taskId 前缀，让通知能对上具体任务。
    const featureId = typeof payload.featureId === 'string' ? payload.featureId : '';
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
    const label = featureId || (taskId ? taskId.slice(0, 8) : '');
    if (stage === 'failed' && payload.failedAutomation && typeof payload.failedAutomation === 'object') {
      const failure = payload.failedAutomation as Record<string, unknown>;
      const target = [
        typeof failure.repoName === 'string' ? failure.repoName : '',
        typeof failure.automationId === 'string' ? failure.automationId : '',
        typeof failure.stepName === 'string' ? failure.stepName : '',
      ].filter(Boolean).join(' / ');
      return `${label ? `任务 ${label}` : '任务'} 初始化失败${target ? `：${target}` : ''}`.slice(0, 255);
    }
    const verb = stage === 'done' ? '成功' : stage === 'failed' ? '失败' : stage;
    return label ? `任务 ${label} worktree 创建${verb}` : `任务 worktree 创建${verb}`;
  }
  if (actionType === 'task-delete') {
    const taskName = typeof payload.name === 'string' ? payload.name : '';
    const result = stage === 'done' ? '删除成功' : stage === 'failed' ? '删除失败' : stage;
    return `${taskName ? `任务「${taskName}」` : '任务'}${result}`.slice(0, 255);
  }
  if (actionType?.startsWith('task-script-')) {
    const repoName = typeof payload.repoName === 'string' ? payload.repoName : '';
    const scriptId = typeof payload.scriptId === 'string' ? payload.scriptId : '';
    const target = [repoName, scriptId].filter(Boolean).join('/') || '任务脚本';
    const operation = actionType.slice('task-script-'.length);
    const action = operation === 'start' ? '启动' : operation === 'stop' ? '停止' : operation === 'restart' ? '重启' : operation;
    const result = stage === 'done' ? '成功' : stage === 'failed' ? '失败' : stage;
    return `${target} ${action}${result}`.slice(0, 255);
  }
  const label = actionType ?? 'action';
  const suffix = name ? ` (${name})` : '';
  return `${label} ${stage}${suffix}`.slice(0, 255);
}
