import { readBoundedBody } from '@/module/local-chats/http';
import { OrcaError, orcaErrorResponse } from '@/module/orca/errors';
import { disconnect, heartbeat, registerConnector } from '@/module/orca/service';

export const dynamic = 'force-dynamic';

async function handle(request: Request) {
  const token = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  const headers = { 'Cache-Control': 'no-store' };
  if (!token) return Response.json({ ok: false, error: '缺少有效凭据' }, { status: 401, headers });
  try {
    if (request.method === 'POST') {
      const body = await readBoundedBody(request).then(text => JSON.parse(text)).catch(() => null);
      if (!body) throw new OrcaError('无效的注册信息', 400);
      const connection = await registerConnector(token, body);
      return Response.json({ ok: true, ...connection }, { headers });
    }
    if (request.method === 'DELETE') await disconnect(token);
    else await heartbeat(token);
    return Response.json({ ok: true }, { headers });
  } catch (error) {
    return orcaErrorResponse(error);
  }
}

export { handle as POST, handle as PUT, handle as DELETE };
