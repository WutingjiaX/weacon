import { NextRequest, NextResponse } from 'next/server';
import { parseSession, SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, sessionCookiePath, signSession } from '@/module/auth';
import { configuredSessionSecret } from '@/module/auth/config';
import { activeDesktopBrowser, beginDesktopLogin, issueDesktopCode, redeemDesktopCode } from '@/module/desktop/login';
import { readBoundedBody } from '@/module/local-chats/http';
import { desktopCallback, desktopEnvironment, loginToken, validLoginToken } from '@/module/desktop/login-policy.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
const desktopPath = basePath + '/api/auth/desktop';
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};
const scriptString = (value: string) => JSON.stringify(value).replaceAll('<', '\\u003c');
const browserCookie = (state: string) => 'weacon_desktop_' + state;
const error = (message: string, status: number) => NextResponse.json({ ok: false, error: message }, { status, headers });

function environment() {
  if (!configuredSessionSecret()) return null;
  return desktopEnvironment(process.env.WEACON_DESKTOP_URL, basePath);
}

function browserPage(state: string) {
  const nonce = loginToken();
  const script = `
    const status = document.getElementById('status');
    const back = document.getElementById('back');
    const endpoint = ${scriptString(desktopPath + '/authorize')};
    const state = ${scriptString(state)};
    async function complete() {
      const result = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state })
      });
      if (!result.ok) throw new Error();
      const { callback } = await result.json();
      back.href = callback;
      back.hidden = false;
      status.textContent = '登录成功。如果 Weacon 没有打开，请点击下方按钮。';
      window.location.assign(callback);
    }
    complete().catch(() => { status.textContent = '登录未完成。请回到 Weacon 重新登录。'; });
  `;
  return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>返回 Weacon</title>
    <style nonce="${nonce}">:root{color-scheme:light dark;font:16px -apple-system,BlinkMacSystemFont,sans-serif}
    main{max-width:32rem;margin:15vh auto;padding:1.5rem}
    #back{color:inherit;border:1px solid currentColor;border-radius:.4rem;padding:.5rem .75rem}</style>
    <main><h1>Weacon</h1><p id="status" role="status">正在完成登录…</p>
    <a id="back" hidden>返回 Weacon</a></main><script nonce="${nonce}">${script}</script></html>`, {
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  });
}

export async function GET(req: NextRequest, { params: routeParams }: { params: Promise<{ operation: string }> }) {
  const params = await routeParams;
  const env = environment();
  if (!env) return error('桌面登录未启用', 404);
  if (params.operation === 'session') {
    const identity = parseSession(req.cookies.get(SESSION_COOKIE_NAME)?.value ?? '', true);
    return identity ? NextResponse.json({ ok: true, user: { id: identity.ssoId } }, { headers }) : error('未登录', 401);
  }
  const state = req.nextUrl.searchParams.get('state');
  if (!validLoginToken(state)) return error('无效的登录请求', 400);
  const requestState = state as string;
  if (params.operation === 'complete') {
    if (!req.cookies.has(browserCookie(requestState))) return error('请从 Weacon 重新登录', 400);
    return browserPage(requestState);
  }
  if (params.operation !== 'start') return error('未知的登录操作', 404);
  const challenge = req.nextUrl.searchParams.get('challenge');
  if (!validLoginToken(challenge)) return error('无效的 PKCE challenge', 400);
  try {
    const { browser, maxAge } = await beginDesktopLogin(env, requestState, challenge as string);
    const next = new URL(env + '/api/auth/desktop/complete');
    next.searchParams.set('state', requestState);
    const login = new URL(env + '/login');
    login.searchParams.set('return_to', next.pathname + next.search);
    const response = NextResponse.redirect(login, { status: 302, headers });
    response.cookies.set(browserCookie(requestState), browser, {
      httpOnly: true, secure: true, sameSite: 'lax', path: desktopPath, maxAge,
    });
    return response;
  } catch {
    return error('桌面登录暂不可用', 503);
  }
}

export async function POST(req: NextRequest, { params: routeParams }: { params: Promise<{ operation: string }> }) {
  const params = await routeParams;
  const env = environment();
  if (!env) return error('桌面登录未启用', 404);
  const body = await readBoundedBody(req).then(text => JSON.parse(text)).catch(() => null);
  if (!validLoginToken(body?.state)) return error('无效的登录请求', 400);
  const { state } = body;
  try {
    switch (params.operation) {
      case 'authorize': {
        if (req.headers.get('origin') !== new URL(env).origin) return error('无效的浏览器来源', 403);
        const browser = req.cookies.get(browserCookie(state))?.value;
        if (!validLoginToken(browser)) return error('浏览器登录请求无效或已过期', 403);
        if (!await activeDesktopBrowser(env, state, browser!)) return error('登录请求已结束，请重新登录', 409);
        const identity = parseSession(req.cookies.get(SESSION_COOKIE_NAME)?.value ?? '');
        if (!identity) return error('需要有效的网页登录', 401);
        const code = await issueDesktopCode(env, state, browser!, identity);
        if (!code) return error('登录请求已结束，请重新登录', 409);
        return NextResponse.json({ ok: true, callback: desktopCallback(code, state) }, { headers });
      }
      case 'exchange': {
        if (!validLoginToken(body.code) || !validLoginToken(body.verifier)) return error('无效的兑换请求', 400);
        const identity = await redeemDesktopCode(env, state, body.code, body.verifier);
        if (!identity) return error('授权无效或已过期', 401);
        const response = NextResponse.json({ ok: true }, { headers });
        response.cookies.set(SESSION_COOKIE_NAME, signSession(identity, loginToken()), {
          httpOnly: true, secure: true, sameSite: 'lax', path: sessionCookiePath(), maxAge: SESSION_TTL_SECONDS,
        });
        return response;
      }
      default: return error('未知的登录操作', 404);
    }
  } catch {
    return error('桌面登录暂不可用', 503);
  }
}
