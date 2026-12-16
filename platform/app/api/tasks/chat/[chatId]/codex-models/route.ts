import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { chatSettings, getInteractiveAppServerContext, queryAppServerOptions } from '@/module/tasks/app-server';
import { createChat, getChatById } from '@/module/tasks/registry';
import { withChatPreferenceLock } from '@/module/tasks/chat-preference-lock';
import { resolveCodexModelSelection } from '@/module/tasks/codex-model-settings';
import { publicApiSettings, readApiSettings, resolveApiModel } from '@/module/codex-api/store';
import { apiComposerModels, bindingForAlias } from '@/module/codex-api/selection';
import { sameApiBinding } from '@/module/codex-api/types';
import { CodexSourceTransferRequired, saveCodexSelection } from '@/module/codex-api/source';
import { forkIdentity } from '@/module/tasks/chat-fork';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
async function identity() { const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value; return token ? parseSession(token) : null; }

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const { chat } = await getInteractiveAppServerContext(user.ssoId, params.chatId);
    if (chat.chat_kind === 'temporary-chat') return NextResponse.json({ ok: true, enabled: false, personal: false, models: [] });
    if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
    if (chat.provider !== 'codex' || chat.owner_sso_id !== user.ssoId) return NextResponse.json({ ok: false, error: '仅对话所有者可管理个人模型' }, { status: 403 });
    const config = publicApiSettings(await readApiSettings(user.ssoId));
    return NextResponse.json({ ok: true, enabled: config.enabled, personal: Boolean(chatSettings(chat.settings_json).codexApi), models: config.enabled ? apiComposerModels(config) : [] }, { headers: { 'cache-control': 'no-store' } });
  } catch { return NextResponse.json({ ok: false, error: '模型配置暂不可用' }, { status: 503 }); }
}

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await req.json();
    return await withChatPreferenceLock(params.chatId, async () => {
      const { chat, task } = await getInteractiveAppServerContext(user.ssoId, params.chatId);
      if (chat.chat_kind === 'temporary-chat') return NextResponse.json({ ok: false, error: '临时对话请使用原生模型选择器，不支持摘要新建或个人 API 换源' }, { status: 409 });
      if (chat.chat_kind === 'local-chat') return (await import('@/module/local-chats/access')).localReadOnlyResponse(chat)!;
      if (chat.provider !== 'codex' || chat.owner_sso_id !== user.ssoId) return NextResponse.json({ ok: false, error: '仅对话所有者可管理个人模型' }, { status: 403 });
      const current = chatSettings(chat.settings_json);
      const config = await readApiSettings(user.ssoId);
      const alias = typeof body.model === 'string' ? body.model : '';
      const target = bindingForAlias(config, alias);
      let selection: { model: string; effort: string };
      if (alias.startsWith('weacon-api:')) {
        if (!target) throw new Error('个人 API 模型不存在');
        resolveApiModel(config, target);
        selection = resolveCodexModelSelection(apiComposerModels(config), body);
      } else {
        const options = await queryAppServerOptions(user.ssoId, chat.chat_id, current.cwdRepo, current.cwdPath);
        selection = resolveCodexModelSelection(options.models, body);
      }
      if (body.newChat === true) {
        const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
        if (!summary || summary.length > 32_000) throw new Error('请检查并填写 1–32000 字符的可读摘要');
        const requestId = body.requestId ?? randomUUID();
        if (typeof requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(requestId)) throw new Error('requestId 无效');
        const chatId = forkIdentity(requestId, 'codex-source-transfer', chat.chat_id);
        const existing = await getChatById(chatId);
        if (existing) {
          const saved = chatSettings(existing.settings_json);
          if (existing.owner_sso_id !== user.ssoId || existing.task_id !== task.task_id || saved.model !== selection.model || saved.codexApiSummary !== summary || !sameApiBinding(saved.codexApi, target)) throw new Error('摘要切换 requestId 冲突');
        } else await createChat({ chatId, taskId: task.task_id, ownerSsoId: user.ssoId, provider: 'codex',
          title: `${chat.title ?? 'Codex'} · 切换来源`.slice(0, 255), chatKind: chat.chat_kind,
          settings: { model: selection.model, effort: selection.effort, codexApi: target,
            codexApiSummary: summary, cwdRepo: current.cwdRepo, cwdPath: current.cwdPath,
            collaborationMode: current.collaborationMode,
            ...(current.featureInitialization?.status === 'ready' ? { featureInitialization: current.featureInitialization } : {}),
          },
        });
        return NextResponse.json({ ok: true, chatId });
      }
      const next = await saveCodexSelection(user.ssoId, chat.chat_id, selection, target);
      return NextResponse.json({ ok: true, settings: next });
    });
  } catch (error) {
    if (error instanceof CodexSourceTransferRequired) return NextResponse.json({ ok: false, code: 'SOURCE_SWITCH_REQUIRED', error: error.message }, { status: 409 });
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : '模型选择失败' }, { status: 400 });
  }
}
