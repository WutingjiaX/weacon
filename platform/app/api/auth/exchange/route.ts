import { authenticate, loginBody } from '../../../../../shared/accounts.mjs';
import { login } from '@/module/auth/login';
import { configuredSessionSecret } from '@/module/auth/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (!configuredSessionSecret() || !process.env.WEACON_ACCOUNTS) {
    return Response.json({ ok: false }, { status: 503 });
  }
  if (req.headers.get('content-type')?.split(';')[0] !== 'application/json') return new Response(null, { status: 415 });
  try {
    const identity = await authenticate(process.env.WEACON_ACCOUNTS, await loginBody(req));
    if (!identity) return Response.json({ ok: false }, { status: 401 });
    await login(identity);
    return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
}
