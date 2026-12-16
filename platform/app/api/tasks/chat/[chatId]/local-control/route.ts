import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { localChatControl } from '@/module/local-chats/control';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Params = { params: Promise<{ chatId: string }> };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function forward(chatId: string, operation: 'local-control' | 'local-send' | 'local-receipt', extra: Record<string, unknown> = {}) {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  const { body, status } = await localChatControl(identity.ssoId, chatId, operation, extra);
  return NextResponse.json(body, { status });
}

function failure(error: unknown) {
	const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 503;
	return NextResponse.json({ ok: false, error: status === 403 || status === 404 ? '无权操作此设备' : '本地续聊暂不可用，请稍后查询接收结果' }, { status });
}

export async function GET(req: Request, { params: routeParams }: Params) {
  const params = await routeParams;
	try {
		const id = new URL(req.url).searchParams.get('messageId');
		if (id && !uuid.test(id)) return NextResponse.json({ ok: false, error: '无效的消息 ID' }, { status: 400 });
		return await forward(params.chatId, id ? 'local-receipt' : 'local-control', id ? { messageId: id } : {});
	} catch (error) { return failure(error); }
}

export async function POST(req: Request, { params: routeParams }: Params) {
  const params = await routeParams;
	try {
		const body = await req.json() as Record<string, unknown>;
		if (!body || !uuid.test(String(body.messageId ?? '')) || typeof body.text !== 'string' || !body.text.trim()
			|| body.text.length > 32_000 || /^\s*\//.test(body.text) || !['send', 'steer'].includes(String(body.intent))
			|| typeof body.expectedRunId !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedRunId)) return NextResponse.json({ ok: false, error: '消息格式无效，首版仅支持普通文本' }, { status: 400 });
		return await forward(params.chatId, 'local-send', { text: body.text, intent: body.intent, messageId: body.messageId, expectedRunId: body.expectedRunId });
	} catch (error) { return failure(error); }
}
