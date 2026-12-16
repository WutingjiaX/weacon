import 'server-only';

import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { sessionSecret } from '../auth';
import { recordAnalyticsBestEffort } from './events';
import type { BotAnalyticsCardType } from './types';

const DEFAULT_PUBLIC_BASE_URL = 'http://127.0.0.1:4600/weacon';
const TOKEN_AUDIENCE = 'weacon-bot-link';

export type BotCardType = BotAnalyticsCardType;

interface BotLinkClaims {
  pushId: string;
  destination: string;
  cardType: BotCardType;
  buttonKey: string;
  taskId: string;
  chatId: string;
}

interface CreateBotLinkInput extends Omit<BotLinkClaims, 'pushId' | 'destination'> {
  idempotencyKey: string;
}

export interface TrackedBotLink extends BotLinkClaims {
  url: string;
}

function publicBaseUrl(): string {
  return (process.env.WEACON_PUBLIC_URL?.trim() || DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/, '');
}

/** Existing public Platform task entrance used by every Bot delivery path. */
export function publicBotTasksUrl(): string {
  return `${publicBaseUrl()}/tasks`;
}

/** The approval destination verifies the logged-in owner. This is not a Chat tracking link. */
export function publicApprovalUrl(id: string): string | undefined {
  try {
    const destination = new URL(`${publicBaseUrl()}/approvals`);
    if (destination.protocol !== 'https:' || destination.username || destination.password) return;
    destination.search = new URLSearchParams({ approval: id }).toString();
    destination.hash = '';
    return destination.href.replaceAll('(', '%28').replaceAll(')', '%29');
  } catch {
    return;
  }
}

/** Requirement boards use the normal team ACL and have no target Chat for click attribution. */
export function publicBotRequirementUrl(requirementId: number): string | undefined {
  try {
    const destination = new URL(`${publicBaseUrl()}/requirements`);
    if (destination.protocol !== 'https:' || destination.username || destination.password) return;
    destination.search = new URLSearchParams({ requirement: String(requirementId), view: 'work' }).toString();
    destination.hash = '';
    return destination.href.replaceAll('(', '%28').replaceAll(')', '%29');
  } catch {
    return;
  }
}

/** Owner-scoped Bot configuration entrance used by pre-dispatch failures. */
export function publicBotConfigUrl(botId: number): string {
  const destination = new URL(`${publicBaseUrl()}/bot-config`);
  destination.searchParams.set('bot', String(botId));
  return destination.toString();
}

export function stablePushId(input: Pick<CreateBotLinkInput, 'cardType' | 'idempotencyKey'>): string {
  const hex = createHash('sha256')
    .update(`weacon-bot-push:${input.cardType}:${input.idempotencyKey}`)
    .digest('hex')
    .slice(0, 32)
    .split('');
  // RFC 4122 variant/version bits keep the deterministic identifier compatible
  // with UUID validators while preserving retry stability.
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

export function createTrackedBotLink(input: CreateBotLinkInput): TrackedBotLink {
  const pushId = stablePushId(input);
  const destination = `/tasks?${new URLSearchParams({ task: input.taskId, chat: input.chatId }).toString()}`;
  const claims: BotLinkClaims = {
    pushId,
    destination,
    cardType: input.cardType,
    buttonKey: input.buttonKey,
    taskId: input.taskId,
    chatId: input.chatId,
  };
  const token = jwt.sign(claims, sessionSecret(), {
    algorithm: 'HS256',
    audience: TOKEN_AUDIENCE,
    issuer: 'weacon',
    // Keep the complete card payload byte-stable when Lark retries the same
    // idempotency key. Access to the destination remains protected by Weacon's
    // normal session and owner checks.
    noTimestamp: true,
  });
  return {
    ...claims,
    url: `${publicBaseUrl()}/api/analytics/bot-click?t=${encodeURIComponent(token)}`,
  };
}

export function parseTrackedBotLink(token: string): BotLinkClaims | null {
  try {
    const decoded = jwt.verify(token, sessionSecret(), {
      algorithms: ['HS256'],
      audience: TOKEN_AUDIENCE,
      issuer: 'weacon',
    });
    if (typeof decoded === 'string') return null;
    const pushId = typeof decoded.pushId === 'string' ? decoded.pushId : '';
    const destination = typeof decoded.destination === 'string' ? decoded.destination : '';
    const cardType = typeof decoded.cardType === 'string' ? decoded.cardType as BotCardType : null;
    const buttonKey = typeof decoded.buttonKey === 'string' ? decoded.buttonKey : '';
    const taskId = typeof decoded.taskId === 'string' ? decoded.taskId : '';
    const chatId = typeof decoded.chatId === 'string' ? decoded.chatId : '';
    if (!pushId || !destination.startsWith('/tasks?') || !cardType || !buttonKey || !taskId || !chatId) return null;
    return { pushId, destination, cardType, buttonKey, taskId, chatId };
  } catch {
    return null;
  }
}

export function botLandingUrl(link: BotLinkClaims): string {
  const destination = new URL(`${publicBaseUrl()}${link.destination}`);
  destination.searchParams.set('bot_push', link.pushId);
  return destination.toString();
}

export async function recordBotPushSent(input: {
  link: TrackedBotLink;
  actorSsoId: string;
  provider?: string;
  messageId?: string;
  replyEnabled?: boolean;
}): Promise<void> {
  await recordAnalyticsBestEffort({
    eventId: input.link.pushId,
    eventName: 'bot_push_sent',
    eventSource: 'server',
    actorSsoId: input.actorSsoId,
    entityType: 'chat',
    entityId: input.link.chatId,
    correlationId: input.link.pushId,
    result: 'success',
    properties: {
      channel: 'lark',
      card_type: input.link.cardType,
      button_key: input.link.buttonKey,
      target_type: 'task_chat',
      reply_enabled: input.replyEnabled ?? true,
      interaction_version: 1,
      task_id: input.link.taskId,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.messageId ? { message_id: input.messageId } : {}),
    },
  });
}
