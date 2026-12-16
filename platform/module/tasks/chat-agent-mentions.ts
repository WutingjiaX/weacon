import 'server-only';
import { createHash } from 'node:crypto';
import type { SessionIdentity } from '../auth';
import { getSelectedTeamId } from '../auth/user-settings';
import { getTeamAgentConfig, listTeamAgentConfigs } from '../agent-configs/team';
import { listUserAgentConfigs, resolveVisibleUserAgentConfig, UserAgentConfigError, validateAgentFiles, type AgentSkillFile } from '../user-agent-configs/registry';
import { agentAssetFiles, validateAssetBundle } from '../../app/lib/agentAssets';
import { agentMentionToken, agentMentionDisplayText } from '../../app/lib/chatMentions.mjs';

export interface AgentMention {
  kind?: string;
  token?: string;
  agentConfigId?: number;
  agentScope?: 'personal' | 'team';
  teamId?: number;
  label?: string;
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Only metadata leaves the server; configurations are resolved again at dispatch. */
export async function listChatAgentCandidates(actor: SessionIdentity, delegation = false) {
  if (delegation && await (await import('../rds/schema')).agentChatSchemaAvailable()) {
    const { listAgentChatTargets } = await import('./agent-chats');
    const { providerLabel } = await import('./providers');
    return (await listAgentChatTargets(actor)).agents.map(({ scope, agentId, teamId, name, defaultProvider }) => ({
      kind: 'agent' as const, agentConfigId: agentId, agentScope: scope, teamId, label: name,
      id: agentMentionToken({ agentConfigId: agentId, agentScope: scope, teamId }).slice(1),
      enabled: true, detail: `${scope === 'personal' ? '个人' : '当前团队'} · ${providerLabel(defaultProvider)}`,
    }));
  }
  const teamId = await getSelectedTeamId(actor.ssoId);
  const [personal, team] = await Promise.all([
    listUserAgentConfigs(actor.ssoId),
    teamId == null ? [] : listTeamAgentConfigs(actor, teamId),
  ]);
  return [
    ...personal.map((config) => ({ config, agentScope: 'personal' as const, teamId: undefined })),
    ...team.map((config) => ({ config, agentScope: 'team' as const, teamId: teamId! })),
  ].map(({ config, agentScope, teamId }) => ({
    kind: 'agent' as const,
    id: agentMentionToken({ agentConfigId: config.id, agentScope, teamId }).slice(1),
    agentConfigId: config.id, agentScope, teamId, label: config.name,
    enabled: config.agentsMd.length <= 16_000,
    detail: `${agentScope === 'personal' ? '个人' : '当前团队'} · ${agentAssetFiles(config).filter((file) => /^skills\/[^/]+\/SKILL\.md$/.test(file.path)).length} 个 Skill${config.agentsMd.length > 16_000 ? ' · AGENTS.md 超过 16000 字符，暂不可调用' : ''}`,
  }));
}

export async function resolveChatAgentMentions(actor: SessionIdentity, mentions: AgentMention[], requireSelectedTeam = true, taskId?: string) {
  const selected = [...new Map(mentions.filter((item) => item.kind === 'agent').map((item) => [item.token, item])).values()];
  const selectedTeamId = selected.some((item) => item.agentScope === 'team') && requireSelectedTeam
    ? await getSelectedTeamId(actor.ssoId) : null;
  const resolved: AgentMention[] = [];
  const prompts: string[] = [];
  const entrypoints: string[] = [];
  const revisions: unknown[] = [];
  const assets = new Map<string, AgentSkillFile>();
  for (const mention of selected) {
    if (!Number.isSafeInteger(mention.agentConfigId) || mention.agentConfigId! <= 0
      || !['personal', 'team'].includes(mention.agentScope ?? '')
      || mention.token !== agentMentionToken(mention)
      || (mention.agentScope === 'personal' && mention.teamId !== undefined)) {
      throw new UserAgentConfigError('Agent 引用无效，请重新选择');
    }
    if (mention.agentScope === 'team' && (!Number.isSafeInteger(mention.teamId) || mention.teamId! <= 0
      || (requireSelectedTeam && mention.teamId !== selectedTeamId))) {
      throw new UserAgentConfigError('请从当前团队重新选择 Agent', 403);
    }
    const config = mention.agentScope === 'team'
      ? await getTeamAgentConfig(actor, mention.teamId!, mention.agentConfigId!)
      : await resolveVisibleUserAgentConfig(actor.ssoId, mention.agentConfigId!);
    if (!config) throw new UserAgentConfigError('Agent 不存在或已不可访问', 403);
    if (config.agentsMd.length > 16_000) throw new UserAgentConfigError('Agent 的 AGENTS.md 不能超过 16000 个字符');
    resolved.push({ kind: 'agent', agentScope: mention.agentScope, agentConfigId: config.id,
      ...(mention.agentScope === 'team' ? { teamId: mention.teamId } : {}), label: config.name, token: mention.token });
    entrypoints.push(config.agentsMd);
    prompts.push(`<bound-user-agent name="${xml(config.name)}" scope="${mention.agentScope}">\n${config.agentsMd.trim()}\n</bound-user-agent>`);
    revisions.push([mention.agentScope, mention.teamId, config.id, config.version]);
    for (const file of agentAssetFiles(config)) {
      const previous = assets.get(file.path);
      if (previous && (previous.content !== file.content || previous.encoding !== file.encoding)) throw new UserAgentConfigError(`所选 Agent 的资产文件冲突：${file.path}`);
      assets.set(file.path, file);
    }
  }
  if (taskId && selected.length) prompts.push(`本次 Agent 的完整文件资产已下发到 ~/.weacon/tasks/${taskId}/agent-runtime/files，其中 AGENTS.md 为入口，skills/、wiki/ 等目录保持原有相对结构。请按需从该目录读取文件；Skills 也可通过 ~/.weacon/tasks/${taskId}/agent-runtime/skills 读取。`);
  const systemPrompt = prompts.length ? ['用户通过 @ 为本条消息选择了以下 Agent 配置，请按本次请求使用其指令和 Skills；后续消息重新选择 Agent 时，采用新的选择。', ...prompts].join('\n\n') : '';
  if (systemPrompt.length > 32_000) throw new UserAgentConfigError('所选 Agent 的指令合计过长，请减少引用');
  const files = selected.length ? validateAssetBundle('', [...assets.values()]).files : [];
  const legacySkills = selected.length ? validateAgentFiles('', [], files).skills : [];
  return {
    mentions: resolved,
    systemPrompt,
    taskAgentRuntime: selected.length ? {
      agentConfigId: resolved[0].agentConfigId!,
      revision: createHash('sha256').update(JSON.stringify(revisions)).digest('hex'),
      skills: legacySkills,
      agentsMd: entrypoints.length === 1 ? entrypoints[0] : prompts.filter((prompt) => prompt.startsWith('<bound-user-agent')).join('\n\n'),
      files,
    } : undefined,
  };
}

/** Existing providers only accept initial system instructions; resumes carry an explicit per-message block. */
export function agentMentionTurnText(text: string, systemPrompt: string, resume: boolean, mentions: AgentMention[] = []): string {
  text = agentMentionDisplayText(text, mentions);
  return resume && systemPrompt ? `<weacon-agent-instructions>\n${systemPrompt}\n</weacon-agent-instructions>\n\n${text}` : text;
}
