import { parseTopicAutoReplyConfig } from '@/module/user-bots/topic-auto-reply';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { isChatProvider } from '@/module/tasks/providers';
import { listRepositoryTemplates } from '@/module/repository-templates';
import { isGroupReplyMode } from '@/module/user-bots/registry';
import { updateUserBotWorktreeConfig } from '@/module/user-bots/configuration';
import { getEditableBotRow, BotConfigError, parseExpectedConfigVersion } from '@/module/user-bots/config-access';
import { parseWorktreeWelcomeActions } from '@/module/user-bots/worktree-welcome';
import { isPlatformButtonStyle } from '@/module/user-bots/platform-button-style';
import { UserAgentConfigError } from '@/module/agent-configs/files';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PUT(request: Request, { params: routeParams }: { params: Promise<{ botId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const actor = token ? parseSession(token) : null;
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const botId = Number(params.botId);
    const body = await request.json() as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null;
    const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : null;
    const repositoryTemplateId = body.repositoryTemplateId == null ? null : Number(body.repositoryTemplateId);
    const userAgentConfigId = body.userAgentConfigId == null ? null : Number(body.userAgentConfigId);
    const teamAgentConfigId = body.teamAgentConfigId === undefined ? undefined
      : body.teamAgentConfigId === null ? null : Number(body.teamAgentConfigId);
    const requestedTeamId = body.teamId == null ? null : Number(body.teamId);
    const allowGroupMentionsFromOthers = body.allowGroupMentionsFromOthers === true;
    const allowCrossTeamGroupMentions = allowGroupMentionsFromOthers && body.allowCrossTeamGroupMentions === true;
    const groupReplyMode = body.replyMode;
    const groupPlatformButtonStyle = body.platformButtonStyle;
    if (groupPlatformButtonStyle !== undefined && !isPlatformButtonStyle(groupPlatformButtonStyle)) {
      throw new Error('进入平台按钮样式无效');
    }
    const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt.trim() : '';
    const hasWelcomeText = Object.prototype.hasOwnProperty.call(body, 'worktreeWelcomeText');
    const hasWelcomeActions = Object.prototype.hasOwnProperty.call(body, 'worktreeWelcomeActions');
    const worktreeWelcomeText = hasWelcomeText && typeof body.worktreeWelcomeText === 'string' ? body.worktreeWelcomeText.trim() : undefined;
    const worktreeWelcomeActions = hasWelcomeActions ? parseWorktreeWelcomeActions(body.worktreeWelcomeActions) : undefined;
    if (!Number.isSafeInteger(botId) || botId <= 0) throw new Error('无效的机器人 ID');
    if (!isGroupReplyMode(groupReplyMode)) throw new Error('回复消息方式无效');
    const currentBot = await getEditableBotRow(actor, botId);
    const currentVersion = Number(currentBot.config_version);
    const expectedConfigVersion = parseExpectedConfigVersion(body.expectedConfigVersion) ?? currentVersion;
    if (expectedConfigVersion !== currentVersion) throw new BotConfigError(409, '机器人配置已被其他管理员或操作更新，请刷新后重试');
    if (body.agentIds !== undefined && (!Array.isArray(body.agentIds) || !body.agentIds.every((id) => typeof id === 'string' && id.trim()))) {
      throw new BotConfigError(400, 'DevBox 列表格式无效');
    }
    if ((agentId == null) !== (provider == null)) throw new Error('DevBox 和 AI Agent 需要同时配置或同时留空');
    if (typeof body.systemPrompt !== 'string' || body.systemPrompt.length > 16_000) {
      throw new Error('systemPrompt 必须是字符串且不能超过 16000 个字符');
    }
    if (hasWelcomeText && (typeof body.worktreeWelcomeText !== 'string' || body.worktreeWelcomeText.length > 4_000)) {
      throw new Error('worktreeWelcomeText 必须是字符串且不能超过 4000 个字符');
    }
    if (provider && !isChatProvider(provider)) throw new Error('无效的 AI Agent');
    if (userAgentConfigId != null && (!Number.isSafeInteger(userAgentConfigId) || userAgentConfigId <= 0)) {
      throw new Error('Agent 配置参数无效');
    }
    if (teamAgentConfigId != null && (!Number.isSafeInteger(teamAgentConfigId) || teamAgentConfigId <= 0)) {
      throw new Error('团队 Agent 配置参数无效');
    }
    const chatProvider = provider && isChatProvider(provider) ? provider : null;
    if (repositoryTemplateId != null && (!Number.isSafeInteger(repositoryTemplateId) || repositoryTemplateId <= 0)) {
      throw new Error('仓库模板或团队参数无效');
    }
    const keepsPersonalTemplate = currentBot.scope === 'user' && repositoryTemplateId === Number(currentBot.repository_template_id);
    if (repositoryTemplateId != null && !keepsPersonalTemplate) {
      const teamId = currentBot.scope === 'team' ? currentBot.team_id : requestedTeamId;
      if (!Number.isSafeInteger(teamId) || Number(teamId) <= 0) {
        throw new Error('仓库模板或团队参数无效');
      }
      const templates = await listRepositoryTemplates(Number(teamId), [actor.ssoId, actor.email].filter(Boolean) as string[]);
      if (!templates.some((template) => template.id === repositoryTemplateId)) throw new Error('仓库模板不属于当前团队');
    }
    const bot = await updateUserBotWorktreeConfig({
      actor, expectedConfigVersion,
      agentIds: body.agentIds as string[] | undefined, botId, agentId, provider: chatProvider, repositoryTemplateId, userAgentConfigId, teamAgentConfigId,
      allowGroupMentionsFromOthers,
      allowCrossTeamGroupMentions,
      groupReplyMode,
      groupPlatformButtonStyle,
      topicAutoReply: parseTopicAutoReplyConfig(body),
      systemPrompt,
      worktreeWelcomeText,
      worktreeWelcomeActions,
    });
    return NextResponse.json({ ok: true, bot });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, {
      status: error instanceof BotConfigError || error instanceof UserAgentConfigError ? error.status : 400,
    });
  }
}
