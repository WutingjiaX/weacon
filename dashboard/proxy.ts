import { NextResponse, type NextRequest } from 'next/server';

const COOKIE = 'weacon_dashboard_session';
const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

export function proxy(request: NextRequest) {
  const endpoint = new URL(process.env.DASHBOARD_PUBLIC_URL || 'http://127.0.0.1:4610' + BASE_PATH);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  const origin = request.headers.get('origin');
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.pathname.replace(/\/+$/, '') !== BASE_PATH ||
      !(endpoint.protocol === 'https:' || (local && endpoint.protocol === 'http:'))) {
    return new NextResponse(null, { status: 503 });
  }
  if (request.headers.get('host') !== endpoint.host ||
      (origin && request.method !== 'GET' && origin !== endpoint.origin)) {
    return new NextResponse(null, { status: 403 });
  }
  const path = request.nextUrl.pathname;
  const appPath = BASE_PATH && path.startsWith(BASE_PATH)
    ? path.slice(BASE_PATH.length) || '/'
    : path;
  if (appPath.startsWith('/api/auth') || appPath === '/login') return NextResponse.next();
  if (request.cookies.has(COOKIE)) return NextResponse.next();
  if (appPath.startsWith('/api/')) return NextResponse.json({ ok: false }, { status: 401 });
  const url = new URL(BASE_PATH + '/login', endpoint);
  url.searchParams.set('return_to', BASE_PATH + appPath + request.nextUrl.search);
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ['/', '/((?!_next/static|_next/image|favicon.ico).*)'],
};
