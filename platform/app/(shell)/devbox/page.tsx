import HomeView from '../../home-view';

// 开发机页 server wrapper（挂在 {basePath}/devbox）。
// ---------------------------------------------------------------------------
// 真正的 UI 是 client 组件 HomeView（见 app/home-view.tsx）。这里只包一层 server
// 页面导出 route segment config。force-dynamic 关掉全路由缓存，保证每次请求都命中
// server / middleware 链路（登录门控由 middleware 的通配 matcher 覆盖 /devbox）。
//
// 注：根路由 `/`（app/page.tsx）只做重定向到本页，开发机 UI 的唯一落点在这里。
// ---------------------------------------------------------------------------

export const dynamic = 'force-dynamic';

export default function DevboxPage() {
  return <HomeView />;
}
