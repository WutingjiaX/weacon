import { readBoundedBody } from '@/module/local-chats/http';
import { orcaErrorResponse } from '@/module/orca/errors';
import { receiveOrcaOperation } from '@/module/orca/receiver';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const token = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  const headers = { 'Cache-Control': 'no-store' };
  if (!token) return Response.json({ ok: false, error: '缺少有效凭据' }, { status: 401, headers });
  try {
    const body = await readBoundedBody(request, 208 * 1024).then(text => JSON.parse(text)).catch(() => null);
    const result = await receiveOrcaOperation(token, body);
    return Response.json({ ok: true, ...result }, { headers });
  } catch (error) {
    return orcaErrorResponse(error);
  }
}
