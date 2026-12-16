import { NextResponse } from 'next/server';
import { getBotAnalyticsReport } from '@/module/analytics/report';
import {
  BOT_ANALYTICS_DAYS,
  BOT_CARD_TYPES,
  BOT_PROVIDERS,
  type BotAnalyticsCardType,
  type BotAnalyticsDays,
  type BotAnalyticsProvider,
} from '@/module/analytics/types';
import { requireSuperAdmin, superAdminErrorResponse } from '@/module/super-admin/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function optionalEnum<T extends string>(value: string | null, allowed: readonly T[]): T | undefined {
  return value && allowed.includes(value as T) ? value as T : undefined;
}

export async function GET(request: Request) {
  try {
    await requireSuperAdmin();
    const params = new URL(request.url).searchParams;
    const requestedDays = Number(params.get('days'));
    const days = BOT_ANALYTICS_DAYS.includes(requestedDays as BotAnalyticsDays)
      ? requestedDays as BotAnalyticsDays
      : 7;
    const cardType = optionalEnum(params.get('cardType'), BOT_CARD_TYPES);
    const provider = optionalEnum(params.get('provider'), BOT_PROVIDERS);
    const report = await getBotAnalyticsReport({
      days,
      ...(cardType ? { cardType: cardType as BotAnalyticsCardType } : {}),
      ...(provider ? { provider: provider as BotAnalyticsProvider } : {}),
    });
    return NextResponse.json({ ok: true, report });
  } catch (error) {
    return superAdminErrorResponse(error);
  }
}
