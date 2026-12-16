import 'server-only';
import { randomUUID } from 'node:crypto';
import { requireDevboxOwner } from '../agents/access';
import { dispatchAction } from '../agents/registry';
import { getChatById, getTaskForChatOwner } from '../tasks/registry';
import { getLocalChatBinding } from './index';
import { isLocalFolderArchived } from './folder-archive';
import { publishChatEvent } from '../tasks/bus';
import { getUserBySsoId } from '../auth/users';
import { providerAction } from '../tasks/providers';
import { isLocalControlProvider } from './policy.mjs';

export interface LocalControlResponse {
  status: number;
  body: {
    ok?: boolean;
    supported?: boolean;
    canSend?: boolean;
    canSteer?: boolean;
    active?: boolean;
    runId?: string;
    reason?: string;
    delivery?: { messageId: string; status: 'accepted' | 'pending' | 'rejected' | 'unknown'; reason?: string };
  };
}

async function context(actorSsoId: string, chatId: string, operation: string) {
	const chat = await getChatById(chatId);
	if (!chat || chat.owner_sso_id !== actorSsoId || chat.chat_kind !== 'local-chat'
		|| !isLocalControlProvider(chat.provider)) throw Object.assign(new Error('无权操作此本地对话'), { status: 403 });
	const task = await getTaskForChatOwner(actorSsoId, chat.task_id);
	const binding = await getLocalChatBinding(chatId);
	if (!task || task.workspace_kind !== 'local' || !binding || !binding.folder_id || binding.hidden_at || binding.owner_sso_id !== actorSsoId
		|| binding.task_id !== task.task_id || binding.agent_id !== task.agent_id || binding.provider !== chat.provider
		|| binding.native_session_id !== chat.session_id) throw Object.assign(new Error('本地对话绑定不可用'), { status: 409 });
	if (operation !== 'local-receipt' && await isLocalFolderArchived(actorSsoId, binding.folder_id)) {
		throw Object.assign(new Error('目录已归档，仅支持查看和引用'), { status: 409 });
	}
	const user = await getUserBySsoId(actorSsoId);
	await requireDevboxOwner(task.agent_id, { ssoId: actorSsoId, username: user?.username ?? '', email: user?.email ?? '' });
	return { agentId: task.agent_id, type: providerAction(chat.provider), payload: {
		taskId: task.task_id, chatId, sessionId: binding.native_session_id,
		localSession: { locatorId: binding.locator_id, providerHomeKey: binding.provider_home_key, sessionId: binding.native_session_id },
	} };
}

export async function localChatControl(actorSsoId: string, chatId: string, operation: 'local-control' | 'local-send' | 'local-receipt', extra: Record<string, unknown> = {}): Promise<LocalControlResponse> {
	const target = await context(actorSsoId, chatId, operation);
	const input = Object.fromEntries(['text', 'intent', 'messageId', 'expectedRunId'].filter((key) => key in extra).map((key) => [key, extra[key]]));
	const dispatch = await dispatchAction(target.agentId, { type: target.type, payload: { ...target.payload, operation, ...input } },
		{ localChatControl: true, persist: false, timeoutMs: 15_000, affectsCircuitBreaker: false });
	const body = dispatch.body as { ok?: boolean; result?: LocalControlResponse['body'] } | null;
	if (body?.result?.delivery && body.result.delivery.messageId === extra.messageId
		&& ['accepted', 'pending', 'rejected', 'unknown'].includes(body.result.delivery.status)) {
		const delivery = body.result.delivery;
		if (delivery.status === 'accepted') {
			try { publishChatEvent({ chatId, eventId: randomUUID(), stage: 'local-chat-updated', payload: {} }); }
			catch { /* Native-history polling repairs missed SSE; never discard a receipt. */ }
		}
		return { body: { ok: delivery.status === 'accepted', delivery },
			status: delivery.status === 'accepted' ? 200 : delivery.status === 'rejected' ? 409 : 202 };
	}
	if (operation === 'local-control') return { status: 200, body: { ok: true, ...(body?.ok && body.result ? body.result
		: { supported: false, canSend: false, canSteer: false, active: false, reason: '来源设备暂不可用或 Agent 尚未支持本地续聊' }) } };
	// This dispatch may be a retry or a receipt query. Even notDispatched says
	// nothing about an earlier attempt with this ID; only the Agent receipt can
	// prove that the original message was accepted or rejected.
	return { status: 202, body: { ok: false, delivery: { messageId: String(extra.messageId),
		status: 'unknown', reason: '接收结果待确认，请查询原消息，勿重复发送' } } };
}
