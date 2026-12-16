import { NextResponse } from 'next/server';
import { getAgent } from '@/module/agents/registry';
import { authenticateBoundAgent } from '@/module/devbox/keys';
import { queryOneWeaconRow } from '@/module/rds';
import { getChatById, getTaskForChatOwner } from '@/module/tasks/registry';
import { chatSettings } from '@/module/tasks/app-server';
import { readApiSettings, resolveApiModel } from '@/module/codex-api/store';
import { decryptBotSecret } from '@/module/user-bots/credentials';
import { sameApiBinding, type ApiBinding } from '@/module/codex-api/types';
import { needsSourceTransfer } from '@/module/codex-api/selection';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const agent = typeof body.agentId === 'string' ? await getAgent(body.agentId) : null;
    const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!agent || !(await authenticateBoundAgent(bearer, agent.agent_id, agent.device_type)).ok) return NextResponse.json({ ok: false, error: '无效开发机凭据' }, { status: 401 });
    const chat = await getChatById(String(body.chatId ?? ''));
    const task = chat ? await getTaskForChatOwner(chat.owner_sso_id, chat.task_id) : null;
    const action = await queryOneWeaconRow<{ request_payload: unknown; status: string }>('SELECT request_payload, status FROM weacon_action_dispatches WHERE action_id = ? AND agent_id = ? AND action_type = ?', [String(body.actionId ?? ''), agent.agent_id, 'task-chat-send-codex']);
    const payload = typeof action?.request_payload === 'string' ? JSON.parse(action.request_payload) : action?.request_payload as Record<string, unknown> | null;
    const currentBinding = chatSettings(chat?.settings_json).codexApi;
    if (!chat || chat.provider !== 'codex' || !task || task.archived_at || task.agent_id !== agent.agent_id || !currentBinding
      || !action || !['dispatching', 'accepted'].includes(action.status) || payload?.chatId !== chat.chat_id || payload?.taskId !== task.task_id || body.taskId !== task.task_id
      || !(payload.operation === 'turn' || payload.operation === 'command' && ['compact', 'review'].includes(String(payload.command)))) throw new Error('个人 API 轮次授权无效');
    const admission = payload.codexApi as { binding?: ApiBinding } | undefined;
    const binding = admission?.binding;
    // Model changes apply to the next turn; this admission keeps its selected
    // model even if the composer has already saved another compatible model.
    if (!binding || needsSourceTransfer(currentBinding, binding) || !sameApiBinding(body.binding, binding)) throw new Error('模型来源已变化，请重新派发本轮');
    const { provider, model } = resolveApiModel(await readApiSettings(chat.owner_sso_id), binding);
    // This owner-scoped response goes only to the bound Agent, never an action
    // payload, audit record or browser. Inference connects directly from Codex.
    return NextResponse.json({ ok: true, apiKey: decryptBotSecret(provider.encryptedKey), baseUrl: provider.baseUrl,
      model: model.id, sessionId: chat.chat_id,
      models: provider.models.filter((entry) => entry.enabled).map(({ id, name, images, efforts }) => ({ id, name, images, efforts })),
    }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : '个人 API 配置获取失败' }, { status: 403 });
  }
}
