import { NextResponse } from 'next/server';
import { botLandingUrl, parseTrackedBotLink } from '@/module/analytics/bot-links';
import { recordAnalyticsBestEffort } from '@/module/analytics/events';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get('t') ?? '';
  const link = parseTrackedBotLink(token);
  if (!link) return NextResponse.json({ ok: false, error: 'invalid bot link' }, { status: 400 });

  // The tracking store must never sit on the user's navigation path. This
  // self-hosted Node process can finish the best-effort write after the 302.
  void recordAnalyticsBestEffort({
    eventName: 'bot_link_clicked',
    eventSource: 'server',
    entityType: 'chat',
    entityId: link.chatId,
    correlationId: link.pushId,
    result: 'success',
    properties: {
      channel: 'lark',
      card_type: link.cardType,
      button_key: link.buttonKey,
      target_type: 'task_chat',
      task_id: link.taskId,
    },
  });
  return NextResponse.redirect(botLandingUrl(link), 302);
}
