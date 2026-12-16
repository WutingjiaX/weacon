import { NextResponse } from 'next/server';
import { getAgent } from '@/module/agents/registry';
import { authenticateBoundAgent } from '@/module/devbox/keys';
import { isChatProvider } from '@/module/tasks/providers';
import { getUserBySsoId } from '@/module/auth/users';
import { listRepositoryTemplates } from '@/module/repository-templates';
import { cancelProvisioning, pollProvisioning, startProvisioning } from '@/module/user-bots/provisioning/jobs';
import { getUserBotRow, isGroupReplyMode, listUserBots, updateUserBotConfig } from '@/module/user-bots/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function own(record: Record<string, unknown>, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(record, key);
}

function optionalBoolean(record: Record<string, unknown>, key: string, fallback: boolean): boolean {
	if (!own(record, key)) return fallback;
	if (typeof record[key] !== 'boolean') throw new Error(`${key} 必须是 boolean`);
	return record[key];
}

function nullableId(record: Record<string, unknown>, key: string, fallback: number | null): number | null {
	if (!own(record, key)) return fallback;
	if (record[key] == null) return null;
	if (typeof record[key] !== 'number') throw new Error(`${key} 必须是正整数或 null`);
	const value = record[key];
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} 必须是正整数或 null`);
	return value;
}

function nullableString(record: Record<string, unknown>, key: string, fallback: string | null): string | null {
	if (!own(record, key)) return fallback;
	if (record[key] == null) return null;
	if (typeof record[key] !== 'string') throw new Error(`${key} 必须是 string 或 null`);
	return record[key].trim() || null;
}

function prompt(record: Record<string, unknown>, fallback: string): string {
	if (!own(record, 'systemPrompt')) return fallback;
	if (typeof record.systemPrompt !== 'string') throw new Error('systemPrompt 必须是 string');
	if (record.systemPrompt.length > 16_000) throw new Error('systemPrompt 不能超过 16000 个字符');
	return record.systemPrompt.trim();
}

function section(config: Record<string, unknown>, key: string): Record<string, unknown> | null {
	if (!own(config, key)) return null;
	const value = config[key];
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${key} 必须是 JSON object`);
	return value as Record<string, unknown>;
}

async function owner(req: Request, agentId: string): Promise<string | null> {
	const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
	const agent = await getAgent(agentId);
	if (!bearer || !agent) return null;
	const authenticated = await authenticateBoundAgent(bearer, agentId, agent.device_type);
	return authenticated.ok && authenticated.ownerSsoId === agent.owner_sso_id ? authenticated.ownerSsoId ?? null : null;
}

async function resolveBot(ownerSsoId: string, config: Record<string, unknown>) {
	if (own(config, 'botId') && (!Number.isSafeInteger(config.botId) || Number(config.botId) <= 0)) throw new Error('botId 必须是正整数');
	if (own(config, 'appId') && typeof config.appId !== 'string') throw new Error('appId 必须是 string');
	if (Number.isSafeInteger(config.botId) && Number(config.botId) > 0) return getUserBotRow(ownerSsoId, Number(config.botId));
	const appId = typeof config.appId === 'string' ? config.appId.trim() : '';
	const bots = await listUserBots(ownerSsoId);
	const selected = appId ? bots.find((bot) => bot.appId === appId) : bots[0];
	return selected ? getUserBotRow(ownerSsoId, selected.id) : null;
}

export async function POST(req: Request) {
	try {
		const body = await req.json() as Record<string, unknown>;
		const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
		const ownerSsoId = agentId ? await owner(req, agentId) : null;
		if (!ownerSsoId) return NextResponse.json({ ok: false, error: 'invalid agent credential' }, { status: 401 });
		if (body.operation === 'provision') {
			const name = typeof body.name === 'string' ? body.name.trim() : '';
			if (name.length > 50) throw new Error('机器人名称最多 50 个字符');
			return NextResponse.json({ ok: true, provisioning: await startProvisioning(ownerSsoId, name) });
		}
		if (body.operation === 'poll') {
			const jobId = typeof body.jobId === 'string' ? body.jobId : '';
			return NextResponse.json({ ok: true, provisioning: await pollProvisioning(ownerSsoId, jobId) });
		}
		if (body.operation === 'cancel') {
			const jobId = typeof body.jobId === 'string' ? body.jobId : '';
			return NextResponse.json({ ok: cancelProvisioning(ownerSsoId, jobId) });
		}
		if (body.operation !== 'update-config' || !body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
			throw new Error('invalid bot-setting operation');
		}
		const config = body.config as Record<string, unknown>;
		const bot = await resolveBot(ownerSsoId, config);
		if (!bot) return NextResponse.json({ ok: false, error: '机器人不存在' }, { status: 404 });
		const privateChat = section(config, 'privateChat');
		const groupChat = section(config, 'groupChat');
		if (!privateChat && !groupChat) throw new Error('至少提供 privateChat 或 groupChat 配置');
		const privateConfig = privateChat ? (() => {
			const value = privateChat;
			const enabled = optionalBoolean(value, 'enabled', Boolean(bot.conversation_enabled));
			const selectedAgentId = nullableString(value, 'agentId', bot.agent_id);
			const taskId = nullableString(value, 'taskId', bot.task_id);
			const providerValue = own(value, 'provider') ? value.provider : bot.provider;
			if (providerValue != null && !isChatProvider(providerValue)) throw new Error('privateChat.provider 无效');
			const provider = isChatProvider(providerValue) ? providerValue : null;
			const systemPrompt = prompt(value, bot.system_prompt);
			if (enabled && (!selectedAgentId || !taskId || !provider)) throw new Error('启用私聊时需完整配置 agentId、taskId 和 provider');
			const validateTarget = enabled || own(value, 'agentId') || own(value, 'taskId') || own(value, 'provider');
			return { enabled, agentId: selectedAgentId, taskId, provider, systemPrompt, validateTarget };
		})() : undefined;
		const groupConfig = groupChat ? await (async () => {
			const value = groupChat;
			const groupAgentId = nullableString(value, 'agentId', bot.worktree_agent_id);
			const providerValue = own(value, 'provider') ? value.provider : bot.worktree_provider;
			if (providerValue != null && !isChatProvider(providerValue)) throw new Error('groupChat.provider 无效');
			const provider = isChatProvider(providerValue) ? providerValue : null;
			const repositoryTemplateId = nullableId(value, 'repositoryTemplateId', bot.repository_template_id);
			const userAgentConfigId = nullableId(value, 'userAgentConfigId', value.teamAgentConfigId != null ? null : bot.worktree_agent_config_id);
			const teamAgentConfigId = nullableId(value, 'teamAgentConfigId', value.userAgentConfigId != null ? null : bot.worktree_team_agent_config_id ?? null);
			if (own(value, 'repositoryTemplateId') && repositoryTemplateId != null) {
				const teamId = value.teamId;
				if (!Number.isSafeInteger(repositoryTemplateId) || typeof teamId !== 'number' || !Number.isSafeInteger(teamId) || teamId <= 0) throw new Error('配置仓库模板时必须提供有效的 teamId');
				const currentUser = await getUserBySsoId(ownerSsoId);
				const actors = [ownerSsoId, currentUser?.email].filter(Boolean) as string[];
				const templates = await listRepositoryTemplates(teamId, actors);
				if (!templates.some((template) => template.id === repositoryTemplateId)) throw new Error('仓库模板不属于当前团队');
			}
			const allowGroupMentionsFromOthers = optionalBoolean(value, 'allowGroupMentionsFromOthers', Boolean(bot.allow_group_mentions_from_others));
			const allowCrossTeamGroupMentions = optionalBoolean(value, 'allowCrossTeamGroupMentions', Boolean(bot.allow_cross_team_group_mentions));
			const replyMode = own(value, 'replyMode') ? value.replyMode : bot.group_reply_mode;
			if (!isGroupReplyMode(replyMode)) throw new Error('groupChat.replyMode 无效');
			const systemPrompt = prompt(value, bot.system_prompt);
			return { agentId: groupAgentId, provider, repositoryTemplateId, userAgentConfigId, teamAgentConfigId, allowGroupMentionsFromOthers, allowCrossTeamGroupMentions, groupReplyMode: replyMode, systemPrompt };
		})() : undefined;
		const updated = await updateUserBotConfig({ ownerSsoId, botId: bot.id, expectedConfigVersion: bot.config_version, privateChat: privateConfig, groupChat: groupConfig });
		return NextResponse.json({ ok: true, botId: updated.id, appId: updated.appId });
	} catch (error) {
		return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400 });
	}
}
