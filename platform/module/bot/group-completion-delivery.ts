import 'server-only';

import { createHash } from 'node:crypto';
import { Client, Domain, LoggerLevel } from '@larksuiteoapi/node-sdk';
import { createTrackedBotLink, recordBotPushSent } from '../analytics/bot-links';
import { getUserBySsoId } from '../auth/users';
import { LarkApiError } from '../lark/client';
import { getLarkConfig } from '../lark/config';
import { buildGroupCompletionCard } from '../lark/group-completion-card';
import { buildGroupMessageLink, type GroupMessageDetail } from '../lark/group-message-link';
import { sendCardMessage } from '../lark/messages';
import { resolveOpenIdsByEmails, UnresolvedLarkRecipientsError } from '../lark/users';
import { queryOneWeaconRow } from '../rds';
import { getChatForViewer, getTaskForViewer } from '../tasks/registry';
import { decryptBotSecret } from '../user-bots/credentials';
import { markGroupCompletionFallback, type GroupCompletionDeliveryResult, type GroupCompletionJob } from './group-completion-outbox';

interface GroupCompletionSource {
  feishu_chat_id: string;
  feishu_message_id: string;
  feishu_chat_mode: string | null;
  feishu_thread_id: string | null;
  feishu_create_time: string | number | null;
  sender_open_id: string;
  app_id: string | null;
  app_secret_encrypted: string | null;
}

const SOURCE_LOOKUP_TIMEOUT_MS = 5_000;
const LARK_RETRYABLE_HTTP = new Set([408, 409, 425, 429]);
const LARK_CONTENT_REJECTIONS = new Set([230028, 230099]);

function deliveryKey(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40);
}

function loadSource(job: GroupCompletionJob): Promise<GroupCompletionSource | null> {
  return queryOneWeaconRow<GroupCompletionSource>(
    `SELECT message.feishu_chat_id, message.feishu_message_id, message.feishu_chat_mode,
            message.feishu_thread_id, message.feishu_create_time, message.sender_open_id,
            bot.app_id, bot.app_secret_encrypted
       FROM weacon_user_bot_messages message
       LEFT JOIN weacon_user_bots bot ON bot.id = message.bot_id
        AND bot.conversation_enabled = 1 AND bot.owner_open_id IS NOT NULL
      WHERE message.id = ? AND message.action_id = ? AND message.sender_sso_id = ?
        AND message.target_task_id = ? AND message.target_chat_id = ? AND message.target_provider = ?
        AND message.status = 'succeeded' AND message.ingress_result = 'accepted'
        AND message.chat_type = 'group' AND message.trigger_source = 'mention'
        AND message.mentioned_bot = 1 AND message.sender_kind = 'user'
        AND message.command IS NULL AND message.card_action_conversation_kind IS NULL`,
    [job.source_message_id, job.action_id, job.recipient_sso_id, job.task_id, job.chat_id, job.provider],
  );
}

function feishuCreatedAt(value: GroupCompletionSource['feishu_create_time']): string | null {
  if (!value) return null;
  const date = new Date(Number(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

async function originalMessage(client: Client, source: GroupCompletionSource): Promise<(GroupMessageDetail & { create_time?: string }) | null> {
  const response = await client.im.v1.message.get({ path: { message_id: source.feishu_message_id } });
  const item = response.data?.items?.find((message) => message.message_id === source.feishu_message_id);
  if (response.code !== 0 || !item || item.deleted || item.chat_id !== source.feishu_chat_id) return null;
  if (source.feishu_thread_id && item.thread_id !== source.feishu_thread_id) return null;
  const sender = item.sender;
  if (sender?.sender_type && sender.sender_type !== 'user') return null;
  if (sender?.id && (sender.id_type === 'open_id' || sender.id.startsWith('ou_')) && sender.id !== source.sender_open_id) return null;
  return item;
}

/** Check membership using the same application that observed the sender's open_id. */
async function hasCurrentMembership(client: Client, source: GroupCompletionSource, signal: AbortSignal): Promise<boolean> {
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  do {
    signal.throwIfAborted();
    const response = await client.im.v1.chatMembers.get({
      path: { chat_id: source.feishu_chat_id },
      params: { member_id_type: 'open_id', page_size: 100, page_token: pageToken },
    });
    const data = response.data;
    if (response.code !== 0 || !data?.items || data.trigger_security_conf_limit) return false;
    if (data.items.some((item) => item.member_id === source.sender_open_id)) return true;
    if (!data.has_more) return false;
    pageToken = data.page_token;
    if (!pageToken || seenTokens.has(pageToken)) return false;
    seenTokens.add(pageToken);
  } while (true);
}

/** Optional source metadata and membership checks must leave time to send a status-only card. */
async function sourceLookup<T>(read: (signal: AbortSignal) => Promise<T>, fallback: T, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOURCE_LOOKUP_TIMEOUT_MS);
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  let onAbort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    return await Promise.race([
      read(signal),
      new Promise<T>((resolve) => {
        onAbort = () => resolve(fallback);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function isPermanentRejection(error: unknown): boolean {
  if (!(error instanceof LarkApiError) || error.httpStatus >= 500 || LARK_RETRYABLE_HTTP.has(error.httpStatus)) return false;
  return error.code === 230053 || LARK_CONTENT_REJECTIONS.has(error.code ?? 0) || error.httpStatus >= 400;
}

async function recipientOpenId(ssoId: string): Promise<string | null> {
  const user = await getUserBySsoId(ssoId);
  if (user?.sso_id !== ssoId || !user.email?.trim()) return null;
  try {
    const [openId] = await resolveOpenIdsByEmails([user.email]);
    return openId && /^ou_[A-Za-z0-9_-]+$/.test(openId) ? openId : null;
  } catch (error) {
    if (error instanceof UnresolvedLarkRecipientsError || isPermanentRejection(error)) return null;
    throw error;
  }
}

async function weaconLink(job: GroupCompletionJob, idempotencyKey: string) {
  const chat = await getChatForViewer(job.recipient_sso_id, job.chat_id);
  // Knowing a Chat link is sufficient for observer access. Only share a link with someone who already has access.
  if (!chat || chat.task_id !== job.task_id || chat.provider !== job.provider
    || (chat.viewer_access !== 'owner' && chat.viewer_access !== 'collaborator')) return null;
  if (!await getTaskForViewer(job.recipient_sso_id, job.task_id)) return null;
  return createTrackedBotLink({ idempotencyKey, cardType: 'chat_completed', buttonKey: 'open_chat', taskId: job.task_id, chatId: job.chat_id });
}

export async function deliverGroupCompletion(job: GroupCompletionJob, signal?: AbortSignal): Promise<GroupCompletionDeliveryResult> {
  signal?.throwIfAborted();
  const source = await loadSource(job);
  if (!source || !/^om_[A-Za-z0-9_-]+$/.test(source.feishu_message_id) || !/^oc_[A-Za-z0-9_-]+$/.test(source.feishu_chat_id)
    || !/^ou_[A-Za-z0-9_-]+$/.test(source.sender_open_id)) {
    return { status: 'skipped', reason: 'invalid_source' };
  }
  if (!source.app_id || !source.app_secret_encrypted) return { status: 'skipped', reason: 'source_bot_unavailable' };
  const openId = await recipientOpenId(job.recipient_sso_id);
  if (!openId) return { status: 'skipped', reason: 'recipient_unavailable' };

  const larkPartition = new URL(getLarkConfig().apiBase).hostname === 'open.larksuite.com';
  const client = new Client({ appId: source.app_id, appSecret: decryptBotSecret(source.app_secret_encrypted),
    domain: larkPartition ? Domain.Lark : Domain.Feishu, loggerLevel: LoggerLevel.fatal, source: 'weacon-group-completion' });
  const idempotencyKey = deliveryKey('group-user-bot-completion', job.action_id, job.recipient_sso_id);
  const fallbackKey = deliveryKey('group-user-bot-completion-fallback', idempotencyKey);
  const answer = job.content_fallback ? null : job.answer_encrypted;
  const [message, isMember, link] = await Promise.all([
    sourceLookup(() => originalMessage(client, source), null, signal),
    answer ? sourceLookup((lookupSignal) => hasCurrentMembership(client, source, lookupSignal), false, signal) : false,
    weaconLink(job, idempotencyKey),
  ]);
  const sourceLink = buildGroupMessageLink({ chatId: source.feishu_chat_id, messageId: source.feishu_message_id, message,
    chatMode: source.feishu_chat_mode, expectedThreadId: source.feishu_thread_id,
    appLinkHost: larkPartition ? 'applink.larksuite.com' : 'applink.feishu.cn' });
  const sourceCreatedAt = feishuCreatedAt(source.feishu_create_time) ?? feishuCreatedAt(message?.create_time ?? null);
  const cardInput = { sourceCreatedAt, sourceLink, weaconUrl: link?.url };
  const reply = message && isMember && answer ? decryptBotSecret(answer) : null;

  let messageId: string | undefined;
  try {
    signal?.throwIfAborted();
    messageId = await sendCardMessage(openId, buildGroupCompletionCard({ ...cardInput, reply }), job.content_fallback ? fallbackKey : idempotencyKey);
  } catch (error) {
    if (!isPermanentRejection(error)) throw error;
    if (!(error instanceof LarkApiError) || !reply || !LARK_CONTENT_REJECTIONS.has(error.code ?? 0)) {
      return { status: 'skipped', reason: 'delivery_rejected' };
    }
    // Record a definite rejection before sending a replacement so retries cannot switch back to the original UUID.
    signal?.throwIfAborted();
    if (!await markGroupCompletionFallback(job)) throw new Error('Group completion delivery lease expired');
    try {
      signal?.throwIfAborted();
      messageId = await sendCardMessage(openId, buildGroupCompletionCard(cardInput), fallbackKey);
    } catch (fallbackError) {
      if (!isPermanentRejection(fallbackError)) throw fallbackError;
      return { status: 'skipped', reason: 'delivery_rejected' };
    }
  }
  if (!messageId) throw new Error('Platform Bot delivery response omitted message_id');
  if (link && !signal?.aborted) {
    await recordBotPushSent({ link, actorSsoId: job.recipient_sso_id, provider: job.provider, messageId, replyEnabled: false });
  }
  return { status: 'sent', messageId };
}
