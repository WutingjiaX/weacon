import { redirect } from 'next/navigation';

// 根路由 `/`（= {basePath}/）server wrapper。
// ---------------------------------------------------------------------------
// 开发机 UI 已迁到 {basePath}/devbox（见 app/devbox/page.tsx）。根路由不再承载页面，
// 只做重定向到 /devbox。
//
// 注：这里用 next/navigation 的 redirect()（server component 内），传**应用内相对
// 路径** '/devbox'，Next 会自动补上 basePath（与 middleware 里 NextResponse.redirect
// 需手动拼 basePath 不同——那是 Edge 层、不过 Next 路由，故规则不一样，见 proxy.ts）。
//
// force-dynamic 关缓存，保证每次都命中 server / middleware 链路（登录门控优先于本重定向）。
// ---------------------------------------------------------------------------

export const dynamic = 'force-dynamic';

export default function RootPage() {
  redirect('/devbox');
}
