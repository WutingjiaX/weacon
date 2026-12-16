import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { REAUTH_PARAM, sanitizePostLoginPath } from './app/lib/loginReturn';
import { isPublicSessionExportPath } from './module/tasks/session-export-path.mjs';
import { pluginForPath, plugins } from './module/integrations/plugins.mjs';

// 页面登录门控。
// ---------------------------------------------------------------------------
// 无有效 session cookie 的页面请求 → 重定向到 /login；已登录访问 /login → 回首页。
//
// 只查 cookie 是否存在，不验签：proxy 负责页面路由，各接口独立校验会话和授权。
//
// 豁免（机器对机器上报 / 回调 / 鉴权接口本身，都没有浏览器 cookie）：
//   /api/agents/*   agent 自注册 + 平台下发 action
//   /api/callback   agent 异步回调
//   /api/lark/card-callback   飞书卡片交互回调
//   /api/auth/*     登录 / 换发 / me / logout
//   /login          登录页
// _next / favicon / logo 等静态资源由 matcher 排除，不进这里。
// ---------------------------------------------------------------------------

const SESSION_COOKIE_NAME = 'weacon_session';

// basePath（如 '/weacon'）。middleware 收到的 req.nextUrl.pathname 已被 Next 剥掉
// basePath，但 NextResponse.redirect(new URL('/login', req.url)) 生成的地址 **不会**
// 自动补回 basePath，直接跳会 404。所以这里手动给重定向目标拼上前缀。
// 与 next.config.mjs 的 NEXT_PUBLIC_BASE_PATH 同源。
const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

function publicUrl(req: NextRequest, pathname: string): URL {
  const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const requestHost = req.headers.get('host')?.trim();
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const requestUrl = new URL(req.url);
  // req.url 在 standalone server 中可能是内部 release 地址（127.0.0.1:60001+）。
  // 反向代理即使没有传 X-Forwarded-Host，也通常会保留 Host；优先用请求头，避免
  // 把内部候选端口写进浏览器可见的 Location。
  const publicHost = forwardedHost || requestHost || requestUrl.host;
  const publicHostname = new URL(`http://${publicHost}`).hostname;
  const isLocalHost = publicHostname === 'localhost' || publicHostname === '127.0.0.1' || publicHostname === '[::1]';
  // 生产入口只对外提供 HTTPS；内层 nginx 的 $scheme 是 http，不能让它把
  // 外层 TLS 终止后的公网重定向降级。localhost 调试仍尊重真实协议。
  const publicProtocol = isLocalHost
    ? forwardedProto === 'http' || forwardedProto === 'https'
      ? `${forwardedProto}:`
      : requestUrl.protocol
    : 'https:';
  // 从公网 origin 新建 URL，不能修改 req.url 的副本：Next standalone 会把监听端口
  // 合并进 req.url，变异式改 host 时可能仍把内部 60001+ 端口序列化到 Location。
  const url = new URL(`${publicProtocol}//${publicHost}`);
  const destination = new URL(pathname, 'http://return.local');
  url.pathname = destination.pathname;
  url.search = destination.search;
  url.hash = destination.hash;
  return url;
}

function isExempt(pathname: string): boolean {
  return (
    isPublicSessionExportPath(pathname) ||
    pathname.startsWith('/api/agents') ||
    pathname.startsWith('/api/callback') ||
    pathname.startsWith('/api/subagent') ||
    pathname.startsWith('/api/webhook/') ||
    pathname.startsWith('/api/auth') ||
    pathname === '/api/orca/connection' ||
    pathname === '/api/orca/jobs' ||
    pathname === '/api/analytics/bot-click' ||
    pathname === '/api/lark/card-callback' ||
    pathname === '/meego-webhook' ||
    pathname === '/login'
  );
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const plugin = pluginForPath(pathname);
  if (plugin && !plugins()[plugin]) return new NextResponse(null, { status: 404 });
  const hasSession = Boolean(req.cookies.get(SESSION_COOKIE_NAME)?.value);

  // 已登录访问 /login → 优先回到登录前的站内地址。
  // 恢复入口来自服务端验签 401。旧 Cookie 可能仍在浏览器中。
  if (pathname === '/login' && hasSession && req.nextUrl.searchParams.get(REAUTH_PARAM) !== '1') {
    const returnTo = sanitizePostLoginPath(
      req.nextUrl.searchParams.get('return_to'),
      BASE_PATH,
      `${BASE_PATH}/devbox`,
    );
    return NextResponse.redirect(publicUrl(req, returnTo));
  }

  if (isExempt(pathname)) return NextResponse.next();

  // 其余页面：无 session → 去登录页。
  if (!hasSession) {
    if (pathname.startsWith('/api/')) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    const originalPath = `${BASE_PATH}${pathname}${req.nextUrl.search}`;
    const loginUrl = publicUrl(req, `${BASE_PATH}/login`);
    loginUrl.searchParams.set('return_to', originalPath);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  // 两条 matcher：
  //   '/'                             —— basePath 根。根路由只重定向到 /devbox，但仍需
  //                                      进 middleware 先过登录门控。下面那条通配正则要求
  //                                      前缀后必须还有一段路径，匹配不到 basePath 根，
  //                                      不显式加这条根路径就不进 middleware、门控失效。
  //   '/((?!_next/static|...).*)'     —— 其余所有路径（含 /devbox、/repos），排除静态资源。
  // matcher 必须是静态字面量数组（Next 编译期分析），不能用变量拼。
  matcher: [
    '/',
    '/((?!_next/static|_next/image|favicon.ico|favicon-16x16.png|favicon-32x32.png|favicon-48x48.png|favicon-512x512.png|apple-touch-icon.png|weacon-logo-mark.png|logo.svg).*)',
  ],
};
