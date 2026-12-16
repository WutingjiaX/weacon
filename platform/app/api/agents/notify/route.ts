import { NextResponse } from 'next/server';
import { authorizeTargetNotify, submitTargetNotify } from '@/module/bot/target-notify-service';
import { getTargetNotifyReceipt } from '@/module/bot/target-notify-store';
import { TargetNotifyError, validateNotifyEventId } from '@/module/bot/notify-target';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
function failure(error: unknown) {
  if (error instanceof SyntaxError) return NextResponse.json({ ok: false, code: 'INVALID_JSON', error: '无效 JSON' }, { status: 400 });
  if (error instanceof TargetNotifyError) return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status });
  console.warn('[weacon-target-notify] request deferred');
  return NextResponse.json({ ok: false, code: 'NOTIFY_UNAVAILABLE', error: '通知服务暂不可用，请稍后重试' }, { status: 503 });
}
export async function POST(req: Request) {
  try {
    const raw = await req.text();
    if (Buffer.byteLength(raw) > 64 * 1024) throw new TargetNotifyError(413, 'NOTIFY_TOO_LARGE', '通知请求过大');
    const body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TargetNotifyError(400, 'INVALID_NOTIFY', '通知请求无效');
    const { agentId, ...input } = body;
    const context = await authorizeTargetNotify(req, agentId);
    return NextResponse.json(await submitTargetNotify(context, input), { status: 202 });
  } catch (error) { return failure(error); }
}
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const context = await authorizeTargetNotify(req, params.get('agentId'));
    return NextResponse.json(await getTargetNotifyReceipt(context.owner, context.agent.agent_id, validateNotifyEventId(params.get('eventId'))));
  } catch (error) { return failure(error); }
}
