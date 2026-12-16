import 'server-only';
import type { SessionIdentity } from '../auth';
import { getSelectedTeamId } from '../auth/user-settings';
import { listMyTeams } from '../teams/service';
import { listUserAgentConfigs, resolveVisibleUserAgentConfig, UserAgentConfigError } from '../user-agent-configs/registry';
import { agentConfigUsage, bindAgentConfig } from './bindings';
import { createPersonalConfig, deletePersonalConfig, importPersonalConfig, sharePersonalConfig, updatePersonalConfig } from './personal';
import { ensureTeamAgentConfigSchema, teamAgentConfigSchemaAvailable } from './schema';
import { createTeamAgentConfig, deleteTeamAgentConfig, getTeamAgentConfig, importPersonalAgentToTeam, listTeamAgentConfigs, updateTeamAgentConfig } from './team';
import type { AgentConfig, AgentConfigInput } from './types';
import { normalizeUnifiedInput, unifiedResult, copyUnifiedConfig } from './protocol';
import { positiveConfigId } from './version';

export { listConfigSummaries } from './store';

const FIELDS = new Set(['operation', 'scope', 'teamId', 'id', 'name', 'description', 'defaultProvider', 'repositoryTemplate', 'devboxIds', 'boundWorkspace', 'agentsMd', 'skills', 'files', 'expectedVersion', 'expectedUpdatedAt',
  'requestId', 'sourceId', 'sourceVersion', 'shareToken', 'mode', 'botId', 'expectedConfigVersion']);
export function validateAgentConfigInput(value: unknown): AgentConfigInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserAgentConfigError('请求必须是 JSON object');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !FIELDS.has(key)) || typeof input.operation !== 'string') throw new UserAgentConfigError('无效操作或未知字段');
  if (input.scope !== undefined && input.scope !== 'personal' && input.scope !== 'team') throw new UserAgentConfigError('scope 必须是 personal 或 team');
  if (input.scope !== 'team' && input.teamId !== undefined) throw new UserAgentConfigError('个人作用域不能指定 teamId');
  return input as unknown as AgentConfigInput;
}
export async function getAgentConfig(actor: SessionIdentity, input: AgentConfigInput): Promise<AgentConfig> {
  const id = positiveConfigId(input.id);
  if (input.scope === 'team') return getTeamAgentConfig(actor, positiveConfigId(input.teamId, 'teamId'), id);
  const config = await resolveVisibleUserAgentConfig(actor.ssoId, id);
  if (!config) throw new UserAgentConfigError('Agent 不存在', 404, 'AGENT_NOT_FOUND');
  return { ...config, scope: 'personal' };
}
export async function operateAgentConfig(actor: SessionIdentity, value: unknown, sourceChatId?: string): Promise<Record<string, unknown>> {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'protocolVersion' in value) {
    const request = value as Record<string, unknown>;
    if (request.protocolVersion !== 2) throw new UserAgentConfigError('不支持的 Agent 协议版本');
    if (request.operation === 'copy') return copyUnifiedConfig(actor, request, sourceChatId);
    const normalized = await normalizeUnifiedInput(actor, request);
    return unifiedResult(await operateAgentConfig(actor, normalized, sourceChatId));
  }
  const input = validateAgentConfigInput(value);
  if (input.operation === 'context') return { ok: true, actor, teams: (await listMyTeams([actor.email, actor.ssoId])).filter((team) => !team.archived_at),
    capabilities: { agentConfigs: 1, teamAgentConfigs: await teamAgentConfigSchemaAvailable(), unifiedAgentConfigs: 2, botBinding: 1 } };
  const team = input.scope === 'team';
  let requestedTeamId = input.teamId;
  if (team && input.operation === 'create' && requestedTeamId === undefined) {
    requestedTeamId = await getSelectedTeamId(actor.ssoId) ?? undefined;
    if (requestedTeamId === undefined) throw new UserAgentConfigError('请先在 Weacon 选择团队空间，或显式传入 --team-id', 400, 'TEAM_SELECTION_REQUIRED');
  }
  const teamId = team ? positiveConfigId(requestedTeamId, 'teamId') : undefined;
  if (input.operation === 'list') return { ok: true, agents: team ? await listTeamAgentConfigs(actor, teamId!) : await listUserAgentConfigs(actor.ssoId) };
  if (input.operation === 'get') return { ok: true, agent: await getAgentConfig(actor, input) };
  if (input.operation === 'usage') return { ok: true, ...await agentConfigUsage(actor, await getAgentConfig(actor, input)) };
  await ensureTeamAgentConfigSchema();
  let config: AgentConfig | undefined;
  if (input.operation === 'create') config = team ? await createTeamAgentConfig(actor, teamId!, input, sourceChatId) : await createPersonalConfig(actor, input, sourceChatId);
  else if (input.operation === 'import-from-personal') {
    if (!team) throw new UserAgentConfigError('快照导入的目标必须是团队');
    config = await importPersonalAgentToTeam(actor, teamId!, input, sourceChatId);
  } else if (input.operation === 'import') {
    if (team) throw new UserAgentConfigError('团队仅支持个人快照或目录/ZIP 创建，不支持分享引用');
    config = await importPersonalConfig(actor, input, sourceChatId);
  } else {
    const id = positiveConfigId(input.id);
    if (input.operation === 'update') config = team ? await updateTeamAgentConfig(actor, teamId!, id, input, sourceChatId) : await updatePersonalConfig(actor, id, input, sourceChatId);
    else if (input.operation === 'delete' || input.operation === 'unlink') {
      if (team && input.operation === 'unlink') throw new UserAgentConfigError('团队 Agent 没有引用关系');
      if (team) await deleteTeamAgentConfig(actor, teamId!, id, input, sourceChatId);
      else await deletePersonalConfig(actor, id, input, sourceChatId);
      return { ok: true };
    } else if (input.operation === 'share' || input.operation === 'revoke-share') {
      if (team) throw new UserAgentConfigError('团队 Agent 不提供引用分享');
      return { ok: true, shareToken: await sharePersonalConfig(actor, id, input, sourceChatId), existingImportsRevoked: false };
    } else if (input.operation === 'bind' || input.operation === 'unbind') {
      return { ok: true, ...await bindAgentConfig(actor, await getAgentConfig(actor, input), input, sourceChatId) };
    } else throw new UserAgentConfigError('不支持的 Agent 配置操作');
  }
  return { ok: true, agent: config, effective: 'new-chat', warnings: config.agentsMd.length > 16_000 ? ['AGENTS.md 超过 Bot 注入的 16000 字符限制'] : [] };
}
