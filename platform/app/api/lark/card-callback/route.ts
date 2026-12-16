import { NextResponse } from 'next/server';
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { analyticsEventId, recordAnalyticsBestEffort } from '@/module/analytics/events';
import {
  enqueueLarkCardInteraction,
  getLarkCardInteraction,
  parseCardJson,
  type CardAnswers,
  type LarkCardInteraction,
  type LarkCardInteractionStatus,
} from '@/module/lark/card-interactions';
import {
  ANSWER_FIELDS_MAP_FIELD,
  parseAnswerInteractionFields,
  parsePromptInteractionInput,
  parseQuestionInteractionInput,
} from '@/module/lark/card-interaction-input';
import { requireLarkCallbackConfig } from '@/module/lark/config';
import { startLarkCardInteractionRuntime } from '@/module/lark/card-interaction-runtime';
import { answerOrchestratorApproval } from '@/module/team-digital-employees/orchestrator-approvals';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface CallbackBody {
  challenge?: string;
  token?: string;
  type?: string;
  encrypt?: string;
  header?: { event_id?: string; token?: string; event_type?: string; app_id?: string };
  event?: {
    operator?: { open_id?: string };
    action?: { tag?: string; name?: string; form_value?: Record<string, unknown>; value?: Record<string, unknown> };
    context?: { open_message_id?: string; open_chat_id?: string };
  };
}

function toast(type: 'success' | 'error' | 'warning', content: string) {
  return NextResponse.json({ toast: { type, content } });
}

const EXPIRED_CARD_MESSAGE = '这张回答卡片已失效，请打开 Weacon 继续';

function cardStatusToast(status: Exclude<LarkCardInteractionStatus, 'pending'>, lastError: string | null) {
  switch (status) {
    case 'failed':
      return toast('error', lastError === 'interaction_expired' || lastError === 'interaction_context_invalid'
        ? EXPIRED_CARD_MESSAGE
        : '这张回答卡片已失效，请打开 Weacon 检查会话后继续');
    case 'dispatched':
    case 'card_updating':
    case 'submitted':
      return toast('success', '内容已经发送');
    case 'dispatch_unknown':
    case 'checking_unknown':
      return toast('warning', '正在确认发送结果，请勿重复点击');
    case 'quote_inflight':
    case 'quote_queued':
    case 'quote_sending':
    case 'queued':
    case 'dispatching':
      return toast('warning', '内容正在发送，请勿重复点击');
  }
}

function decryptCallback(encrypt: string, encryptKey: string): CallbackBody {
  const payload = Buffer.from(encrypt, 'base64');
  if (payload.length <= 16) throw new Error('invalid encrypted callback');
  const key = createHash('sha256').update(encryptKey).digest();
  const decipher = createDecipheriv('aes-256-cbc', key, payload.subarray(0, 16));
  const plaintext = Buffer.concat([decipher.update(payload.subarray(16)), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext) as CallbackBody;
}

function validSignature(req: Request, rawBody: string, encryptKey: string): boolean {
  const timestamp = req.headers.get('x-lark-request-timestamp') ?? '';
  const nonce = req.headers.get('x-lark-request-nonce') ?? '';
  const signature = req.headers.get('x-lark-signature') ?? '';
  if (!timestamp || !nonce || !signature || !encryptKey) return false;
  const timestampMs = Number(timestamp) * 1000;
  if (!Number.isFinite(timestampMs) || Math.abs(Date.now() - timestampMs) > 5 * 60_000) return false;
  const expected = createHash('sha256').update(`${timestamp}${nonce}${encryptKey}${rawBody}`).digest('hex');
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function recordFailure(row: LarkCardInteraction | null, eventId: string, errorCode: string): Promise<void> {
  if (!row) return;
  await recordAnalyticsBestEffort({
    eventId: analyticsEventId('bot_answer_failed', eventId || `${row.message_id}:${errorCode}`),
    eventName: 'bot_answer_failed',
    eventSource: 'server',
    actorSsoId: row.actor_sso_id,
    entityType: 'chat',
    entityId: row.chat_id,
    correlationId: row.push_id,
    result: 'failure',
    errorCode,
    properties: { channel: 'lark', provider: row.provider, question_count: row.question_count,
      interaction_type: row.interaction_type },
  });
}

export async function POST(req: Request) {
  let config;
  try {
    config = requireLarkCallbackConfig();
  } catch {
    return NextResponse.json({ error: 'Lark callback is not configured' }, { status: 503 });
  }
  let envelope: CallbackBody;
  let rawBody = '';
  try {
    rawBody = await req.text();
    envelope = JSON.parse(rawBody) as CallbackBody;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  let body = envelope;
  if (envelope.encrypt) {
    if (!validSignature(req, rawBody, config.encryptKey)) {
      return NextResponse.json({ error: 'Invalid Lark signature' }, { status: 403 });
    }
    try {
      body = decryptCallback(envelope.encrypt, config.encryptKey);
    } catch {
      return NextResponse.json({ error: 'Invalid encrypted callback' }, { status: 400 });
    }
  }
  const token = body.header?.token ?? body.token ?? '';
  if (token !== config.verificationToken) {
    return NextResponse.json({ error: 'Invalid Lark verification token' }, { status: 403 });
  }
  startLarkCardInteractionRuntime();
  if (body.type === 'url_verification' && body.challenge) {
    return NextResponse.json({ challenge: body.challenge });
  }
  if (body.header?.event_type === 'im.message.receive_v1') {
    if (body.header.app_id !== config.appId || (config.encryptKey && !envelope.encrypt)) {
      return NextResponse.json({ error: 'Invalid Lark message source' }, { status: 403 });
    }
    const { receiveQuotedReply } = await import('@/module/lark/quoted-reply-inbox');
    await receiveQuotedReply(body.event);
    return NextResponse.json({ code: 0 });
  }
  if (body.header?.event_type !== 'card.action.trigger') return NextResponse.json({ code: 200 });

  const eventId = body.header.event_id ?? '';
  const messageId = body.event?.context?.open_message_id ?? '';
  const operatorOpenId = body.event?.operator?.open_id ?? '';
  const action = body.event?.action;
  if (action?.tag === 'button' && action.value?.orchestratorApprovalId !== undefined) {
    if (body.header.app_id && body.header.app_id !== config.appId) return toast('error', '卡片应用身份不匹配');
    const result = await answerOrchestratorApproval(action.value, operatorOpenId, messageId);
    return NextResponse.json({
      toast: { type: result.type, content: result.content },
      ...(result.card ? { card: { type: 'raw', data: result.card } } : {}),
    });
  }
  const initial = messageId ? await getLarkCardInteraction(messageId) : null;
  if (!initial) return toast('error', EXPIRED_CARD_MESSAGE);
  const expectedAction = initial.interaction_type === 'answer' ? 'submit_answers' : 'submit_prompt';
  if (body.event?.action?.tag !== 'button' || body.event.action.name !== expectedAction) {
    await recordFailure(initial, eventId, 'unsupported_card_action');
    return toast('error', '不支持的卡片操作');
  }
  if (!operatorOpenId || operatorOpenId !== initial.operator_open_id) {
    await recordFailure(initial, eventId, 'operator_mismatch');
    return toast('error', '只有该会话的创建者可以提交回答');
  }
  if (initial.status !== 'pending') return cardStatusToast(initial.status, initial.last_error);

  let answers: CardAnswers | null;
  if (initial.interaction_type === 'answer') {
    let storedCard: Record<string, unknown>;
    try {
      storedCard = parseCardJson(initial.card_json);
    } catch {
      return toast('error', EXPIRED_CARD_MESSAGE);
    }
    const fields = parseAnswerInteractionFields(storedCard?.[ANSWER_FIELDS_MAP_FIELD], initial.question_count);
    if (!fields) return toast('error', EXPIRED_CARD_MESSAGE);
    answers = parseQuestionInteractionInput(body.event.action.form_value, fields);
  } else {
    answers = parsePromptInteractionInput(body.event.action.form_value);
  }
  if (!answers) {
    await recordFailure(initial, eventId, 'invalid_answers');
    return toast('error', initial.interaction_type === 'answer' ? '请填写所有必填问题并检查答案格式' : '请完整填写所有问题');
  }
  const queued = await enqueueLarkCardInteraction(messageId, answers);
  if (!queued) return toast('error', EXPIRED_CARD_MESSAGE);
  if (!queued.enqueued) return cardStatusToast(queued.status, queued.lastError);
  return toast('success', '已收到，正在发送给 Agent');
}
