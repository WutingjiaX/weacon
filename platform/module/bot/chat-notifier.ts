import 'server-only';
import { createHash } from 'node:crypto';
import { createTrackedBotLink, recordBotPushSent } from '../analytics/bot-links';
import { getUserBySsoId } from '../auth/users';
import { buildChatCompletionCard, buildChatFailureCard, buildChatNotificationFallbackCard, withBotReplyForm } from '../lark/cards';
import { createLarkPromptInteraction } from '../lark/card-interactions';
import { LarkApiError } from '../lark/client';
import { sendCardMessage } from '../lark/messages';
import { resolveOpenIdByEmail } from '../lark/users';
import { withLocalCompletionDelivery, type LocalCompletionClaim } from '../local-chats/completion-delivery';
import { createChatCompletionNotification, createChatFailureNotification } from '../notifications/registry';
import { waitForFinalChatAnswer } from '../tasks/chat-callback-runtime';
import { getChatById } from '../tasks/registry';
import type { ChatProvider } from '../tasks/providers';
import { getScheduledRunFollowers } from '../scheduled-tasks/registry';
import { prepareChatResponseImages } from './chat-response-images';

interface ChatCardDelivery {
	updatedAt: number;
	card: Record<string, unknown>;
	fallback: boolean;
	messageId?: string;
	settled: boolean;
	replyEnabled: boolean;
}

const deliveries = new Map<string, ChatCardDelivery>();
const pendingCards = new Map<string, ReturnType<typeof deliverChatCard>>();

function sendChatCard(input: Parameters<typeof deliverChatCard>[0]) {
	const current = pendingCards.get(input.key);
	if (current) return current;
	const pending = deliverChatCard(input).finally(() => pendingCards.delete(input.key));
	pendingCards.set(input.key, pending);
	return pending;
}

function cachedDelivery(key: string): ChatCardDelivery | undefined {
	const now = Date.now();
	for (const [id, delivery] of deliveries) {
		if (now - delivery.updatedAt > 60 * 60 * 1000) deliveries.delete(id);
	}
	return deliveries.get(key);
}

/** Catch only definite message rejection; transport and persistence errors still retry. */
async function deliverChatCard(input: {
	key: string;
	actionId: string;
	openId: string;
	idempotencyKey: string;
	card: Record<string, unknown>;
	fallbackCard: () => Record<string, unknown>;
	replyEnabled: boolean;
}): Promise<(ChatCardDelivery & { messageId: string }) | null> {
	const delivery: ChatCardDelivery = cachedDelivery(input.key) ?? {
		updatedAt: Date.now(), card: input.card, fallback: false, settled: false, replyEnabled: input.replyEnabled,
	};
	deliveries.set(input.key, delivery);
	if (delivery.settled) return null;
	while (!delivery.messageId) {
		try {
			// A replay must never receive a fallback message id for the original card.
			const idempotencyKey = delivery.fallback
				? createHash('sha256').update(`weacon-chat-fallback:${input.idempotencyKey}`).digest('hex').slice(0, 40)
				: input.idempotencyKey;
			const messageId = await sendCardMessage(input.openId, delivery.card, idempotencyKey);
			if (!messageId) throw new Error('Lark did not return a message id for the chat card');
			delivery.messageId = messageId;
		} catch (error) {
			if (!(error instanceof LarkApiError) || error.httpStatus >= 500
				|| [408, 409, 425, 429].includes(error.httpStatus)) throw error;
			const contentRejected = error.code === 230028 || error.code === 230099;
			if (!contentRejected && error.code !== 230053) throw error;
			const skip = !contentRejected || delivery.fallback;
			console.warn(`[weacon-chat-notification] card ${skip ? 'skipped' : 'degraded'}:`, {
				actionId: input.actionId, code: error.code, httpStatus: error.httpStatus,
			});
			delivery.updatedAt = Date.now();
			if (skip) {
				delivery.settled = true;
				delivery.card = {};
				return null;
			}
			delivery.card = input.fallbackCard();
			delivery.fallback = true;
		}
	}
	return Object.assign(delivery, { messageId: delivery.messageId });
}

async function notifyChatTurnComplete(
	chatId: string,
	actionId: string,
	provider: ChatProvider,
	answerHint?: string,
	deliverLark = true,
	localPromptRelayReady = false,
	desktopOnly = false,
): Promise<boolean> {
	const chat = await getChatById(chatId);
	if (!chat || chat.provider !== provider) return false;
	const answer = answerHint?.trim() || await waitForFinalChatAnswer(actionId);
	if (!answer) {
		console.warn(`[weacon] skip stale ${provider} completion without final answer: actionId=${actionId}`);
		return false;
	}
	const local = chat.chat_kind === 'local-chat';
	const followers = local ? [] : await getScheduledRunFollowers(actionId);
	await createChatCompletionNotification({ chatId, actionId, provider, answer });
	if (!deliverLark) return true;

	const recipients = [
		{ id: chat.owner_sso_id, follower: false },
		...(followers ?? []).filter((id) => id !== chat.owner_sso_id).map((id) => ({ id, follower: true })),
	];
	// Keep the card shape stable across outbox replay and process restart.
	// Live native capability/ownership is checked by the worker on every submit.
	const quote = local ? 'text' : provider === 'pi' || provider === 'dsh' ? 'image' : 'file';
	const localReplyEnabled = local && !desktopOnly && (['codex', 'traex'].includes(provider)
		|| (localPromptRelayReady && ['dsh', 'antigravity'].includes(provider)));
	for (const { id: recipient, follower } of recipients) {
		const key = JSON.stringify([actionId, recipient]);
		const cached = cachedDelivery(key);
		if (cached?.settled) continue;
		const link = createTrackedBotLink({
			idempotencyKey: follower ? `${actionId}-${recipient}` : actionId,
			cardType: 'chat_completed',
			buttonKey: 'open_chat',
			taskId: chat.task_id,
			chatId: chat.chat_id,
		});
		const deliver = async (claim?: LocalCompletionClaim) => {
			const sent = claim?.sent;
			const replyEnabled = sent ? Boolean(sent.operatorOpenId)
				: cached?.replyEnabled ?? (!follower && (local ? localReplyEnabled : provider !== 'antigravity'));
			const fallbackCard = () => buildChatNotificationFallbackCard({ url: link.url, failed: false, replyEnabled, quote });
			const prepareCard = async () => {
				if (cached && (!sent || cached.messageId === sent.messageId)) return cached.card;
				if (sent?.fallback) return fallbackCard();
				const imageContent = await prepareChatResponseImages({
					actionId, ownerSsoId: chat.owner_sso_id, chatId: chat.chat_id, response: answer,
				});
				const content = buildChatCompletionCard({ title: chat.title?.trim() || '未命名会话', answer, url: link.url, ...imageContent });
				const card = replyEnabled ? withBotReplyForm(content, quote) : content;
				return card;
			};

			let messageId: string;
			let openId = sent?.operatorOpenId;
			let card: Record<string, unknown> | undefined;
			if (sent) {
				// Repair registration after restart using the original message and operator.
				messageId = sent.messageId;
			} else {
				const user = await getUserBySsoId(recipient);
				const email = user?.email || (recipient.includes('@') ? recipient : null);
				if (!email) return;
				openId = await resolveOpenIdByEmail(email);
				card = await prepareCard();
				await claim?.beforeSend();
				const delivery = await sendChatCard({
					key, actionId, openId, card, replyEnabled, idempotencyKey: follower ? `${actionId}-${recipient}` : actionId, fallbackCard,
				});
				if (!delivery) return;
				messageId = delivery.messageId;
				card = delivery.card;
				await claim?.recordSent({ messageId, operatorOpenId: replyEnabled ? openId : null, fallback: delivery.fallback });
			}
			if (replyEnabled) {
				if (!openId) throw new Error('Missing completion card operator');
				await createLarkPromptInteraction({ messageId, pushId: link.pushId, actionId, taskId: chat.task_id,
					chatId: chat.chat_id, actorSsoId: recipient, provider, openId, card: card ?? await prepareCard() });
			}
			await recordBotPushSent({ link, actorSsoId: recipient, provider, messageId, replyEnabled });
		};
		if (local) await withLocalCompletionDelivery(link, recipient, deliver);
		else await deliver();
		const delivery = deliveries.get(key);
		if (delivery) {
			delivery.settled = true;
			delivery.card = {};
			delivery.updatedAt = Date.now();
		}
	}
	return true;
}

export function notifyCodexTurnComplete(chatId: string, actionId: string, answer?: string, deliverLark = true, desktopOnly = false): Promise<boolean> {
	return notifyChatTurnComplete(chatId, actionId, 'codex', answer, deliverLark, false, desktopOnly);
}

export function notifyClaudeTurnComplete(chatId: string, actionId: string, answer?: string, deliverLark = true): Promise<boolean> {
	return notifyChatTurnComplete(chatId, actionId, 'claude-code', answer, deliverLark);
}

export function notifyTraexTurnComplete(chatId: string, actionId: string, answer?: string, deliverLark = true): Promise<boolean> {
	return notifyChatTurnComplete(chatId, actionId, 'traex', answer, deliverLark);
}

export function notifyDshTurnComplete(chatId: string, actionId: string, answer?: string, deliverLark = true, localPromptRelayReady = false): Promise<boolean> {
	return notifyChatTurnComplete(chatId, actionId, 'dsh', answer, deliverLark, localPromptRelayReady);
}

export function notifyAntigravityTurnComplete(chatId: string, actionId: string, answer?: string, deliverLark = true, localPromptRelayReady = false): Promise<boolean> {
	return notifyChatTurnComplete(chatId, actionId, 'antigravity', answer, deliverLark, localPromptRelayReady);
}

export function notifyPiTurnComplete(chatId: string, actionId: string, answer?: string, deliverLark = true): Promise<boolean> {
	return notifyChatTurnComplete(chatId, actionId, 'pi', answer, deliverLark);
}

export async function notifyChatTurnFailed(
	chatId: string,
	actionId: string,
	provider: ChatProvider,
	error: string,
	deliverLark = true,
): Promise<void> {
	const chat = await getChatById(chatId);
	if (!chat || chat.provider !== provider) return;
	const detail = error.trim() || '未知错误';
	await createChatFailureNotification({ chatId, actionId, provider, error: detail });
	if (!deliverLark) return;

	const key = JSON.stringify([actionId, chat.owner_sso_id]);
	if (cachedDelivery(key)?.settled) return;
	const user = await getUserBySsoId(chat.owner_sso_id);
	if (!user?.email) throw new Error('The current Weacon user has no email');
	const openId = await resolveOpenIdByEmail(user.email);
	const link = createTrackedBotLink({
		idempotencyKey: actionId,
		cardType: 'chat_failed',
		buttonKey: 'open_chat',
		taskId: chat.task_id,
		chatId: chat.chat_id,
	});
	const replyEnabled = provider !== 'antigravity';
	const content = buildChatFailureCard({
		title: chat.title?.trim() || '未命名会话',
		error: detail,
		provider,
		url: link.url,
	});
	const card = replyEnabled ? withBotReplyForm(content) : content;
	const delivery = await sendChatCard({
		key, actionId, openId, card, replyEnabled, idempotencyKey: actionId,
		fallbackCard: () => buildChatNotificationFallbackCard({ url: link.url, failed: true, replyEnabled }),
	});
	if (!delivery) return;
	const { messageId } = delivery;
	if (replyEnabled) {
		await createLarkPromptInteraction({ messageId, pushId: link.pushId, actionId, taskId: chat.task_id,
			chatId: chat.chat_id, actorSsoId: chat.owner_sso_id, provider, openId, card: delivery.card });
	}
	await recordBotPushSent({ link, actorSsoId: chat.owner_sso_id, provider, messageId, replyEnabled });
	delivery.settled = true;
	delivery.card = {};
	delivery.updatedAt = Date.now();
}
