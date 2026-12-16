import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { chatSettings, queryAppServerOptions } from '@/module/tasks/app-server';
import { getInteractiveChatContext, queryClaudeOptions } from '@/module/tasks/claude';
import { CODEX_COMPOSER_COMMANDS, PI_COMPOSER_COMMANDS, DSH_COMPOSER_COMMANDS, ANTIGRAVITY_COMPOSER_COMMANDS, TRAEX_COMPOSER_COMMANDS } from '@/app/tasks-composer-options';
import { withChatPreferenceLock } from '@/module/tasks/chat-preference-lock';
import { publicApiSettings, readApiSettings } from '@/module/codex-api/store';
import { apiComposerModels } from '@/module/codex-api/selection';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const cwdRepo = new URL(req.url).searchParams.get('cwdRepo') || undefined;
    const cwdPath = new URL(req.url).searchParams.get('cwdPath') || undefined;
    const coreOnly = new URL(req.url).searchParams.get('core') === '1';
    const { chat } = await getInteractiveChatContext(identity.ssoId, params.chatId);
    if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
    const featureChat = chat.chat_kind === 'feature-chat';
    if (chat.provider === 'claude-code') {
      const settings = chatSettings(chat.settings_json);
      if (coreOnly) {
        return NextResponse.json({
          ok: true,
          provider: chat.provider,
          interactive: true,
          settings,
          sessionInitialized: Boolean(chat.session_id || settings.cwdPath),
          cwdRepo: featureChat ? undefined : settings.cwdRepo ?? cwdRepo,
        });
      }
      const options = await queryClaudeOptions(
        identity.ssoId,
        params.chatId,
        featureChat ? undefined : settings.cwdRepo ?? cwdRepo,
        featureChat ? '.' : settings.cwdPath ?? cwdPath,
      );
      return NextResponse.json({
        ok: true,
        provider: chat.provider,
        interactive: true,
        commands: options.commands,
        skills: options.skills,
        plugins: options.plugins,
        models: options.models,
        currentModel: options.currentModel,
        efforts: chat.viewer_access !== 'collaborator' ? options.efforts : [],
        currentEffort: options.currentEffort,
        mentionKinds: options.mentionKinds,
        resourceKinds: chat.viewer_access !== 'collaborator' ? options.resourceKinds : [],
        resourceLimits: options.resourceLimits,
        settings,
        sessionInitialized: Boolean(options.chat.session_id || settings.cwdPath),
        cwdRepo: options.cwdRepo,
      });
    }
    const initialSettings = chatSettings(chat.settings_json);
    const options = await queryAppServerOptions(
      identity.ssoId,
      params.chatId,
      featureChat ? undefined : initialSettings.cwdRepo ?? cwdRepo,
      featureChat ? '.' : initialSettings.cwdPath ?? cwdPath,
    );
    // Options can be slow. Wait for in-flight saves and take a fresh snapshot
    // afterwards, including when this is a reload of an unmounted saving UI.
    const latest = ['codex', 'traex', 'dsh', 'antigravity'].includes(chat.provider)
      ? await withChatPreferenceLock(params.chatId, () => getInteractiveChatContext(identity.ssoId, params.chatId))
      : { chat };
    const settings = chatSettings(latest.chat.settings_json);
    let models = options.models;
    if (chat.provider === 'codex' && chat.owner_sso_id === identity.ssoId) {
      try {
        const config = publicApiSettings(await readApiSettings(identity.ssoId));
        if (config.enabled || settings.codexApi) models = [...models, ...apiComposerModels(config)];
      } catch { /* Optional personal models must not break the original composer. */ }
    }
    const providerCommands = chat.provider === 'antigravity' ? ANTIGRAVITY_COMPOSER_COMMANDS : chat.provider === 'dsh' ? DSH_COMPOSER_COMMANDS : chat.provider === 'traex'
      ? TRAEX_COMPOSER_COMMANDS
      : chat.provider === 'pi'
        ? PI_COMPOSER_COMMANDS
        : CODEX_COMPOSER_COMMANDS;
    return NextResponse.json({
      ok: true,
      provider: chat.provider,
      interactive: true,
      commands: latest.chat.viewer_access === 'owner'
        ? providerCommands
        : providerCommands.filter((command) => command.name !== 'new'),
      mentionKinds: chat.provider === 'dsh' ? ['skill', 'chat'] : chat.provider === 'traex' || chat.provider === 'pi' || chat.provider === 'antigravity' ? ['skill', 'chat'] : ['file', 'skill', 'chat'],
      models,
      skills: options.skills,
      settings,
      defaultModel: chat.provider === 'traex' ? options.defaultModel : chat.provider === 'dsh' ? options.defaultModel : chat.provider === 'antigravity' ? options.currentModel : undefined,
      defaultModelProviderId: chat.provider === 'traex' ? options.defaultModelProviderId : undefined,
      defaultEffort: chat.provider === 'traex' ? options.defaultEffort : chat.provider === 'antigravity' ? options.currentEffort : undefined,
      currentModel: chat.provider === 'codex' ? options.currentModel : undefined,
      currentEffort: chat.provider === 'codex' ? options.currentEffort : undefined,
      sessionInitialized: Boolean(latest.chat.session_id || settings.cwdPath),
      resourceKinds: latest.chat.viewer_access !== 'collaborator' ? options.resourceKinds : [],
      resourceLimits: options.resourceLimits,
      cwdRepo: options.cwdRepo,
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
