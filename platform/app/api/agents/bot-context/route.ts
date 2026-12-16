import { handleBotContextRequest } from '@/module/bot-context/api';
import { BotContextError } from '@/module/bot-context/access';
import { sessionExportError } from '@/module/tasks/session-export-service.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try { return await handleBotContextRequest(request); }
  catch (error) {
    if (error instanceof BotContextError) return Response.json({ ok: false, error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return Response.json({ ok: false, error: 'invalid JSON body' }, { status: 400 });
    return sessionExportError(error);
  }
}
