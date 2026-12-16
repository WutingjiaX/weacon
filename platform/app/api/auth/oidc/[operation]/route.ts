import * as oidc from 'openid-client';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { sanitizePostLoginPath } from '@/app/lib/loginReturn';
import { login } from '@/module/auth/login';
import { oidcEnabled } from '@/module/auth/providers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ operation: string }> }) {
  const params = await routeParams;
  if (!oidcEnabled()) return new Response(null, { status: 404 });
  const base = process.env.WEACON_PUBLIC_URL!.replace(/\/+$/, '');
  const prefix = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
  const url = new URL(req.url);
  const target = (raw: string | null) => sanitizePostLoginPath(raw, prefix, prefix + '/devbox');
  const key = 'weacon_oidc';
  const options = { httpOnly: true, secure: true, sameSite: 'lax' as const, path: prefix + '/api/auth/oidc' };
  try {
    if (new URL(base).protocol !== 'https:') throw new Error('OIDC requires HTTPS');
    const client = await oidc.discovery(new URL(process.env.WEACON_OIDC_ISSUER!),
      process.env.WEACON_OIDC_CLIENT_ID!, process.env.WEACON_OIDC_CLIENT_SECRET!);
    const callback = new URL(base + '/api/auth/oidc/callback');
    if (params.operation === 'start') {
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const destination = target(url.searchParams.get('return_to'));
      const next = oidc.buildAuthorizationUrl(client, {
        response_type: 'code', redirect_uri: callback.href, state, nonce, scope: 'openid email profile',
        code_challenge_method: 'S256', code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      });
      (await cookies()).set(key, JSON.stringify({ verifier, state, nonce, destination }), { ...options, maxAge: 300 });
      return NextResponse.redirect(next);
    }
    if (params.operation !== 'callback') return new Response(null, { status: 404 });
    const flow = JSON.parse((await cookies()).get(key)?.value || 'null');
    (await cookies()).set(key, '', { ...options, maxAge: 0 });
    if (!flow?.state || !flow.nonce || !flow.verifier) throw new Error('Missing OIDC flow');
    callback.search = url.search;
    const result = await oidc.authorizationCodeGrant(client, callback, {
      expectedState: flow.state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier, idTokenExpected: true,
    });
    const claims = result.claims();
    const email = typeof claims?.email === 'string' ? claims.email.trim().toLowerCase() : '';
    const allowed = process.env.WEACON_OIDC_EMAILS!.split(',').map(s => s.trim().toLowerCase());
    if (!email || email.length > 128 || claims?.email_verified !== true || !allowed.includes(email)) {
      throw new Error('Account is not authorized');
    }
    await login({ email, username: email.split('@')[0], display_name: typeof claims.name === 'string' ? claims.name : undefined });
    return NextResponse.redirect(new URL(target(flow.destination), base));
  } catch {
    return NextResponse.redirect(base + '/login?failed=1&reauth=1');
  }
}
