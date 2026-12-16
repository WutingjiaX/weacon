import 'server-only';
import { randomUUID } from 'node:crypto';
import { UserAgentConfigError } from '../agent-configs/files';
import type { SessionIdentity } from '../auth';
import { withWeaconTransaction, type WeaconTransaction } from '../rds';
import { localAgentActivationsSchemaAvailable, localFolderArchiveBridgeAvailable } from '../rds/schema';
import { resolveAgentChatTargetMetadata, type AgentChatTarget } from '../tasks/agent-chats';
import { CHAT_PROVIDERS, isChatProvider, type ChatProvider } from '../tasks/providers';
import { beginChatTitleGeneration } from '../tasks/registry';
import { ensureLocalAgentChatReference, localAgentActor, localAgentChatUrl, parseLocalAgentConfigReference, readLocalAgentConversation } from './agent-binding';
import { publishLocalChatAcceptance } from './index';
import { identityKey, LocalChatError, parseLocalChatEvent } from './protocol';
import { acceptLocalChatEvent, localAgentSessionClaimKey, localChatSessionKey, lockActiveLocalAgent,
  type AcceptedLocalChat, type LocalAgentIdentity } from './store';
import type { LocalChatEvent } from './types';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const ACTIVATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const HEX_ID = /^[a-f0-9]{64}$/;
const FAILURE_CODES = ['LOCAL_AGENT_HISTORY_UNAVAILABLE', 'LOCAL_AGENT_PROVIDER_REVOKED', 'LOCAL_AGENT_ATTACH_REJECTED'] as const;
type FailureCode = typeof FAILURE_CODES[number];
type InternalFailure = FailureCode | 'LOCAL_AGENT_ACCESS_REVOKED' | 'LOCAL_AGENT_CHAT_HIDDEN';
const FAILURE_MESSAGES: Record<InternalFailure, string> = {
  LOCAL_AGENT_HISTORY_UNAVAILABLE: '未找到可验证的原生历史',
  LOCAL_AGENT_PROVIDER_REVOKED: '本地插件已停止接入',
  LOCAL_AGENT_ATTACH_REJECTED: '平台未能关联原生对话',
  LOCAL_AGENT_ACCESS_REVOKED: 'Agent 或设备权限已变更',
  LOCAL_AGENT_CHAT_HIDDEN: '原生对话已隐藏或不可访问',
};

type NativeSession = { provider: ChatProvider; providerHomeKey: string; nativeSessionId: string; locatorId: string };
type RequestScope = { agentId: string; requestId: string };
type Prepare = RequestScope & { operation: 'prepare'; agentRef: AgentChatTarget; configId: number; revision: number;
  provider: ChatProvider; providerHomeKey: string; native: NativeSession | null; chatId?: string };
type Attach = RequestScope & { operation: 'attach'; source: { event: LocalChatEvent } | { chatId: string; locatorId: string } };
type Status = { operation: 'status'; agentId: string } & ({ requestId: string } | { activationId: string });
type Request = Prepare | Attach | Status | (RequestScope & { operation: 'fail'; code: FailureCode });
type Activation = {
  activation_id: string; request_id: string; input_hash: string; agent_config_id: number; agent_legacy_id: number;
  agent_scope: AgentChatTarget['scope']; agent_team_id: number | null; agent_revision: number;
  provider: ChatProvider; provider_home_key: string; native_session_id: string | null; locator_id: string | null;
  chat_id: string | null; state: 'pending_native' | 'attached' | 'failed'; error_code: InternalFailure | null; expired: number;
};

function stringMatches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

export function parseLocalAgentActivation(value: unknown): Request {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LocalChatError('无效的 Agent 启动请求');
  const input = value as Record<string, unknown>;
  const { operation, agentId, requestId, activationId } = input;
  if (!stringMatches(agentId, ID)) throw new LocalChatError('无效的设备标识');
  const acceptFields = (...fields: string[]) => {
    if (Object.keys(input).some((key) => !['operation', 'agentId', 'requestId', ...fields].includes(key))) {
      throw new LocalChatError('Agent 启动请求包含未知字段');
    }
  };
  if (operation === 'status' && activationId !== undefined) {
    acceptFields('activationId');
    if (requestId !== undefined || !stringMatches(activationId, ACTIVATION_ID)) throw new LocalChatError('无效的启动记录标识');
    return { operation, agentId, activationId };
  }
  if (!stringMatches(requestId, ID)) throw new LocalChatError('无效的请求标识');
  if (operation === 'prepare') {
    acceptFields('agentRef', 'configId', 'revision', 'provider', 'providerHomeKey', 'nativeSessionId', 'locatorId', 'chatId');
    const { provider, providerHomeKey, nativeSessionId, locatorId, chatId } = input;
    if (!isChatProvider(provider) || !stringMatches(providerHomeKey, HEX_ID)) throw new LocalChatError('无效的 Provider 或 Home');
    let native: NativeSession | null = null;
    if (nativeSessionId !== undefined || locatorId !== undefined) {
      if (!stringMatches(nativeSessionId, SESSION_ID) || !stringMatches(locatorId, HEX_ID)) throw new LocalChatError('无效的原生对话标识');
      native = { provider, providerHomeKey, nativeSessionId, locatorId };
    }
    if (chatId !== undefined && (!native || !stringMatches(chatId, ID))) throw new LocalChatError('原生对话归属不完整');
    return { operation, agentId, requestId, provider, providerHomeKey, native, chatId, ...parseLocalAgentConfigReference(input) };
  }
  if (operation === 'attach') {
    acceptFields('event', 'chatId', 'locatorId');
    if (input.event !== undefined) {
      if ('chatId' in input || 'locatorId' in input) throw new LocalChatError('一次只能提交一种对话凭据');
      const event = parseLocalChatEvent(input.event, CHAT_PROVIDERS);
      if (event.agentId !== agentId || event.completion || !stringMatches(event.sessionId, SESSION_ID)
        || !stringMatches(event.providerHomeKey, HEX_ID) || !stringMatches(event.locatorId, HEX_ID)) throw new LocalChatError('原生对话登记证据不完整');
      return { operation, agentId, requestId, source: { event } };
    }
    if (!stringMatches(input.chatId, ID) || !stringMatches(input.locatorId, HEX_ID)) throw new LocalChatError('无效的原生对话标识');
    return { operation, agentId, requestId, source: { chatId: input.chatId, locatorId: input.locatorId } };
  }
  if (operation === 'fail') {
    acceptFields('code');
    const code = input.code as FailureCode;
    if (!FAILURE_CODES.includes(code)) throw new LocalChatError('未知的 Agent 登记失败原因');
    return { operation, agentId, requestId, code };
  }
  if (operation !== 'status') throw new LocalChatError('未知的 Agent 启动操作');
  acceptFields();
  return { operation, agentId, requestId };
}

function nativeSessionKey(identity: LocalAgentIdentity, native: NativeSession): string {
  return localChatSessionKey(identity, native.provider, native.providerHomeKey, native.nativeSessionId);
}

function nativeClaimKey(identity: LocalAgentIdentity, native: NativeSession): string {
  return localAgentSessionClaimKey(identity, nativeSessionKey(identity, native));
}

function activationByRequest(tx: WeaconTransaction, requestKey: string): Promise<Activation | null> {
  return tx.queryOne<Activation>(`SELECT *, expires_at <= CURRENT_TIMESTAMP(3) AS expired
    FROM weacon_local_agent_activations WHERE request_key = ? FOR UPDATE`, [requestKey]);
}

function activationById(tx: WeaconTransaction, identity: LocalAgentIdentity, activationId: string): Promise<Activation | null> {
  return tx.queryOne<Activation>(`SELECT *, expires_at <= CURRENT_TIMESTAMP(3) AS expired
    FROM weacon_local_agent_activations WHERE activation_id = ? AND owner_sso_id = ? AND agent_id = ? AND binding_generation = ? FOR UPDATE`,
  [activationId, identity.ownerSsoId, identity.agentId, identity.bindingGeneration]);
}

async function failActivation(tx: WeaconTransaction, row: Activation, code: InternalFailure) {
  if (row.state === 'pending_native') {
    await tx.execute(`UPDATE weacon_local_agent_activations SET state = 'failed', error_code = ?, claim_key = NULL
      WHERE activation_id = ?`, [code, row.activation_id]);
  }
  return response({ ...row, state: 'failed', error_code: code });
}

function response(row: Activation, binding?: NonNullable<Awaited<ReturnType<typeof readLocalAgentConversation>>>) {
  return { activationId: row.activation_id, requestId: row.request_id, state: row.state,
    ...(row.error_code ? { code: row.error_code, error: FAILURE_MESSAGES[row.error_code] } : {}),
    ...(binding ? { chatId: binding.chat_id, folderId: binding.folder_id, taskId: binding.task_id,
      chatUrl: localAgentChatUrl(binding.task_id, binding.chat_id) } : {}) };
}

function assertNativeIdentity(row: Activation, native: NativeSession) {
  if (row.provider !== native.provider || row.provider_home_key !== native.providerHomeKey
    || (row.native_session_id !== null && row.native_session_id !== native.nativeSessionId)
    || (row.locator_id !== null && row.locator_id !== native.locatorId)) {
    throw new LocalChatError('原生对话与启动请求不匹配', 409, 'LOCAL_AGENT_SESSION_MISMATCH');
  }
}

function knownActivationChat(tx: WeaconTransaction, identity: LocalAgentIdentity, native: NativeSession) {
  return tx.queryOne<{ hiddenAt: string | null; branchHiddenAt: string | null; agentConfigId: number | null; source: string | null; deletedAt: string | null }>(
    `SELECT binding.hidden_at AS hiddenAt, branch.hidden_at AS branchHiddenAt, ref.agent_config_id AS agentConfigId,
            ref.source, ref.chat_deleted_at AS deletedAt
       FROM weacon_local_chat_bindings binding
       JOIN weacon_local_task_bindings branch ON branch.task_id = binding.task_id
       LEFT JOIN weacon_agent_chat_refs ref ON ref.chat_id = binding.chat_id
      WHERE binding.session_key = ?`, [nativeSessionKey(identity, native)]);
}

async function attachActivation(tx: WeaconTransaction, row: Activation, identity: LocalAgentIdentity, actor: SessionIdentity,
  config: Awaited<ReturnType<typeof resolveAgentChatTargetMetadata>>, chatId: string, locatorId: string) {
  const binding = await readLocalAgentConversation(tx, identity, { chatId, locatorId });
  if (!binding) throw new LocalChatError('当前终端对话尚未登记或已隐藏', 404, 'LOCAL_CHAT_NOT_REGISTERED');
  const native = { provider: binding.provider, providerHomeKey: binding.provider_home_key,
    nativeSessionId: binding.native_session_id, locatorId };
  assertNativeIdentity(row, native);
  const claimKey = nativeClaimKey(identity, native);
  const existing = await tx.queryOne<{ activation_id: string }>(
    'SELECT activation_id FROM weacon_local_agent_activations WHERE claim_key = ? FOR UPDATE', [claimKey]);
  if (existing && existing.activation_id !== row.activation_id) {
    throw new LocalChatError('该原生会话已有 Agent 启动记录', 409, 'LOCAL_AGENT_SESSION_CONFLICT');
  }
  await ensureLocalAgentChatReference(tx, binding, actor, config, Number(row.agent_revision));
  await tx.execute(`UPDATE weacon_local_agent_activations SET state = 'attached', native_session_id = ?, locator_id = ?,
    session_key = ?, claim_key = ?, chat_id = ? WHERE activation_id = ?`,
  [binding.native_session_id, locatorId, nativeSessionKey(identity, native), claimKey, chatId, row.activation_id]);
  return response({ ...row, state: 'attached' }, binding);
}

async function prepareActivation(tx: WeaconTransaction, input: Prepare, identity: LocalAgentIdentity, actor: SessionIdentity, requestKey: string) {
  const inputHash = identityKey(JSON.stringify([input.agentRef, input.configId, input.revision, input.provider, input.providerHomeKey, input.native, input.chatId]));
  let row = await activationByRequest(tx, requestKey);
  if (row && row.input_hash !== inputHash) throw new LocalChatError('启动请求 ID 已用于其他参数', 409, 'LOCAL_AGENT_REQUEST_CONFLICT');
  const claimKey = input.native ? nativeClaimKey(identity, input.native) : null;
  if (!row && claimKey) {
    row = await tx.queryOne<Activation>(`SELECT *, expires_at <= CURRENT_TIMESTAMP(3) AS expired
      FROM weacon_local_agent_activations WHERE claim_key = ? FOR UPDATE`, [claimKey]);
    if (row?.state === 'pending_native' && row.expired) {
      await failActivation(tx, row, 'LOCAL_AGENT_HISTORY_UNAVAILABLE');
      row = null;
    }
    if (row && Number(row.agent_config_id) !== input.configId) {
      throw new LocalChatError('该原生会话已选择其他 Agent', 409, 'LOCAL_AGENT_SESSION_CONFLICT');
    }
    if (row && Number(row.agent_revision) !== input.revision) {
      throw new LocalChatError('当前会话已登记其他 Agent 配置版本', 409, 'LOCAL_AGENT_CONFIG_CHANGED');
    }
  }
  const config = await resolveAgentChatTargetMetadata(actor, input.agentRef, false, tx);
  if (config.globalId !== input.configId || input.revision > config.revision) {
    throw new LocalChatError('Agent 配置已变化，请重新获取', 409, 'LOCAL_AGENT_CONFIG_CHANGED');
  }
  if (row?.state === 'failed') return response(row);
  if (row?.state === 'attached' && row.chat_id && row.locator_id) {
    const linked = await readLocalAgentConversation(tx, identity, { chatId: row.chat_id, locatorId: row.locator_id });
    return linked ? response(row, linked) : failActivation(tx, row, 'LOCAL_AGENT_CHAT_HIDDEN');
  }
  if (row?.expired) return failActivation(tx, row, 'LOCAL_AGENT_HISTORY_UNAVAILABLE');
  if (input.native) {
    const known = await knownActivationChat(tx, identity, input.native);
    if (known?.hiddenAt || known?.branchHiddenAt || known?.deletedAt) {
      throw new LocalChatError('当前终端对话已隐藏', 404, 'LOCAL_CHAT_NOT_REGISTERED');
    }
    if (known?.agentConfigId && (known.source !== 'local' || Number(known.agentConfigId) !== config.globalId)) {
      throw new LocalChatError('该原生会话已绑定其他 Agent', 409, 'LOCAL_AGENT_SESSION_CONFLICT');
    }
  }
  if (!row) {
    const activationId = randomUUID();
    await tx.execute(`INSERT INTO weacon_local_agent_activations (activation_id, request_id, request_key, input_hash,
      owner_sso_id, agent_id, binding_generation, agent_config_id, agent_legacy_id, agent_scope, agent_team_id,
      agent_name, agent_revision, provider, provider_home_key, native_session_id, locator_id, session_key, claim_key, state, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_native', CURRENT_TIMESTAMP(3) + INTERVAL 1 DAY)`,
    [activationId, input.requestId, requestKey, inputHash, identity.ownerSsoId, identity.agentId, identity.bindingGeneration,
      config.globalId, config.id, config.scope, config.teamId ?? null, config.name, input.revision,
      input.provider, input.providerHomeKey, input.native?.nativeSessionId ?? null, input.native?.locatorId ?? null,
      input.native ? nativeSessionKey(identity, input.native) : null, claimKey]);
    row = (await activationByRequest(tx, requestKey))!;
  }
  if (input.native) {
    const linked = await readLocalAgentConversation(tx, identity, input.chatId ? { chatId: input.chatId, locatorId: input.native.locatorId }
      : { sessionKey: nativeSessionKey(identity, input.native), locatorId: input.native.locatorId });
    if (linked) return attachActivation(tx, row, identity, actor, config, linked.chat_id, linked.locator_id);
    if (input.chatId) throw new LocalChatError('当前终端对话尚未登记或已隐藏', 404, 'LOCAL_CHAT_NOT_REGISTERED');
  }
  return response(row);
}

export async function operateLocalAgentActivation(input: Request, identity: LocalAgentIdentity) {
  if (input.agentId !== identity.agentId) throw new LocalChatError('开发机凭证无效', 401, 'LOCAL_CHAT_UNAUTHORIZED');
  if (!await localAgentActivationsSchemaAvailable()) throw new LocalChatError('本地 Agent 启动需要 Weacon schema migration 076', 503, 'LOCAL_AGENT_ACTIVATION_SCHEMA_REQUIRED');
  const actor = await localAgentActor(identity);
  const requestKey = 'requestId' in input ? identityKey(identity.ownerSsoId, identity.agentId, identity.bindingGeneration, input.requestId) : null;
  const archiveBridge = input.operation === 'attach' && await localFolderArchiveBridgeAvailable();
  let accepted: AcceptedLocalChat | undefined;
  const result = await withWeaconTransaction(async (tx) => {
    await lockActiveLocalAgent(tx, identity);
    if (input.operation === 'prepare') return prepareActivation(tx, input, identity, actor, requestKey!);
    const row = 'activationId' in input ? await activationById(tx, identity, input.activationId) : await activationByRequest(tx, requestKey!);
    if (!row) throw new LocalChatError('未找到 Agent 启动请求', 404, 'LOCAL_AGENT_ACTIVATION_NOT_FOUND');
    if (row.state === 'failed') return response(row);
    if (row.state === 'pending_native' && input.operation === 'fail') return failActivation(tx, row, input.code);
    if (row.state === 'pending_native' && row.expired) return failActivation(tx, row, 'LOCAL_AGENT_HISTORY_UNAVAILABLE');
    let config;
    try {
      config = await resolveAgentChatTargetMetadata(actor, { scope: row.agent_scope, agentId: Number(row.agent_legacy_id),
        ...(row.agent_team_id === null ? {} : { teamId: Number(row.agent_team_id) }) }, false, tx);
    } catch (error) {
      if (error instanceof UserAgentConfigError && ([403, 404].includes(error.status) || error.code === 'TEAM_ARCHIVED')) {
        return failActivation(tx, row, 'LOCAL_AGENT_ACCESS_REVOKED');
      }
      throw error;
    }
    if (config.globalId !== Number(row.agent_config_id)) return failActivation(tx, row, 'LOCAL_AGENT_ACCESS_REVOKED');
    if (row.state === 'attached' && row.chat_id && row.locator_id) {
      if (input.operation === 'attach') {
        const source = input.source;
        if ('event' in source) assertNativeIdentity(row, { provider: source.event.provider, providerHomeKey: source.event.providerHomeKey,
          nativeSessionId: source.event.sessionId, locatorId: source.event.locatorId });
        else if (source.chatId !== row.chat_id || source.locatorId !== row.locator_id) {
          throw new LocalChatError('原生对话与启动请求不匹配', 409, 'LOCAL_AGENT_SESSION_MISMATCH');
        }
      }
      const linked = await readLocalAgentConversation(tx, identity, { chatId: row.chat_id, locatorId: row.locator_id });
      return linked ? response(row, linked) : failActivation(tx, row, 'LOCAL_AGENT_CHAT_HIDDEN');
    }
    if (row.native_session_id && row.locator_id) {
      const known = await knownActivationChat(tx, identity, { provider: row.provider, providerHomeKey: row.provider_home_key,
        nativeSessionId: row.native_session_id, locatorId: row.locator_id });
      if (known?.hiddenAt || known?.branchHiddenAt || known?.deletedAt) return failActivation(tx, row, 'LOCAL_AGENT_CHAT_HIDDEN');
    }
    if (input.operation !== 'attach') return response(row);
    if (!('event' in input.source)) return attachActivation(tx, row, identity, actor, config, input.source.chatId, input.source.locatorId);
    const { event } = input.source;
    assertNativeIdentity(row, { provider: event.provider, providerHomeKey: event.providerHomeKey, nativeSessionId: event.sessionId, locatorId: event.locatorId });
    accepted = await acceptLocalChatEvent(tx, event, identity,
      (transaction, chatId, title, actionId) => beginChatTitleGeneration(chatId, title, actionId, { local: true, transaction }), archiveBridge);
    return attachActivation(tx, row, identity, actor, config, accepted.chatId, event.locatorId);
  });
  if (accepted && input.operation === 'attach' && 'event' in input.source) {
    publishLocalChatAcceptance(input.source.event, identity, accepted);
  }
  return result;
}
