import 'server-only';
import type { SessionIdentity } from '../auth';
import { UserAgentConfigError } from './files';
import { globalConfigRow, legacyIdForGlobalConfig, readConfig, copyConfig } from './store';
import type { AgentConfig, AgentConfigInput } from './types';
import { positiveConfigId } from './version';

/** V2 IDs are ALWAYS global. V1 scope+ID aliases never fall through to this namespace. */
export async function normalizeUnifiedInput(actor: SessionIdentity, value: Record<string, unknown>): Promise<AgentConfigInput> {
  const { protocolVersion: _protocol, type, ...input } = value;
  if ('scope' in input) throw new UserAgentConfigError('协议 v2 请使用 type，不接受 scope');
  if (type !== undefined && type !== 'personal' && type !== 'team') throw new UserAgentConfigError('type 必须是 personal 或 team');
  const operation = input.operation;
  if (input.id !== undefined) {
    const row = await globalConfigRow(positiveConfigId(input.id));
    if (!row) throw new UserAgentConfigError('Agent 不存在', 404, 'AGENT_NOT_FOUND');
    if ((type !== undefined && type !== row.type) || (input.teamId !== undefined && input.teamId !== Number(row.team_id))) {
      throw new UserAgentConfigError('Agent 归属与请求不匹配', 404, 'AGENT_NOT_FOUND');
    }
    const config = await readConfig(actor, { type: row.type, teamId: row.team_id == null ? undefined : Number(row.team_id) }, Number(row.legacy_id));
    input.id = config.id;
    input.scope = row.type;
    if (row.type === 'team') input.teamId = Number(row.team_id);
  } else {
    if (type === undefined && operation !== 'context') throw new UserAgentConfigError('创建或列表操作必须指定 type');
    if (type !== undefined) input.scope = type;
  }
  if (['update', 'delete', 'unlink', 'share', 'revoke-share', 'bind', 'unbind'].includes(String(operation))
    && (typeof input.expectedVersion !== 'string' || !/^agent:[1-9]\d*$/.test(input.expectedVersion))) {
    throw new UserAgentConfigError('协议 v2 必须提供 agent:N 格式的 expectedVersion', 409, 'CONFIG_CHANGED');
  }
  if (operation === 'import-from-personal') {
    // Translate identity without requiring a live source. The store checks the receipt
    // first, and validates source visibility/version only when it actually creates a copy.
    const sourceId = await legacyIdForGlobalConfig('personal', positiveConfigId(input.sourceId, 'sourceId'));
    if (sourceId == null) throw new UserAgentConfigError('来源个人 Agent 不存在', 404, 'AGENT_NOT_FOUND');
    input.sourceId = sourceId;
    if (typeof input.sourceVersion !== 'string' || !/^agent:[1-9]\d*$/.test(input.sourceVersion)) throw new UserAgentConfigError('缺少来源统一版本');
  }
  return input as unknown as AgentConfigInput;
}
export function unifiedConfig(config: AgentConfig): Record<string, unknown> {
  const { globalId, unifiedVersion, scope: _scope, ...rest } = config;
  return { ...rest, id: globalId, type: config.scope, version: unifiedVersion };
}
export function unifiedResult(result: Record<string, unknown>): Record<string, unknown> {
  return { ...result, protocolVersion: 2,
    ...(result.agent ? { agent: unifiedConfig(result.agent as AgentConfig) } : {}),
    ...(Array.isArray(result.agents) ? { agents: result.agents.map((agent) => unifiedConfig(agent as AgentConfig)) } : {}) };
}
export async function copyUnifiedConfig(actor: SessionIdentity, input: Record<string, unknown>, sourceChatId?: string): Promise<Record<string, unknown>> {
  const allowed = new Set(['protocolVersion', 'operation', 'type', 'teamId', 'sourceId', 'sourceVersion', 'name', 'requestId']);
  if (Object.keys(input).some((key) => !allowed.has(key))) throw new UserAgentConfigError('无效操作或未知字段');
  if (input.type !== 'personal' && input.type !== 'team') throw new UserAgentConfigError('copy 必须指定目标 type');
  if (input.type === 'personal' && input.teamId !== undefined) throw new UserAgentConfigError('个人作用域不能指定 teamId');
  const owner = { type: input.type, ...(input.type === 'team' ? { teamId: positiveConfigId(input.teamId, 'teamId') } : {}) } as const;
  const config = await copyConfig(actor, owner, input as unknown as AgentConfigInput, sourceChatId);
  return unifiedResult({ ok: true, agent: config, effective: 'new-chat' });
}
