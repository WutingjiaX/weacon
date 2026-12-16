import { AntdRegistry } from '@ant-design/nextjs-registry';
import { ThemeProvider } from '@/theme/ThemeProvider';
import { typography, lightSemantic } from '@/theme/tokens';
import '@/theme/global.css';
import './chat-mobile.css';
import { PageRealtimeProvider } from './lib/PageRealtimeContext';

// favicon / touch icon 的 URL。
// ---------------------------------------------------------------------------
// ⚠️ Next 的 metadata.icons 不会自动补 basePath（只有 <Link>/next-image/导入资源才会），
// 而 favicon 是浏览器直接按字面 URL 请求的，所以这里必须手动拼 basePath——否则整站挂在
// /weacon 前缀下时浏览器会去根路径 /favicon.ico 拿图标，404。basePath 由 next.config.mjs
// 从 URL_PREFIX 读出并经 NEXT_PUBLIC_BASE_PATH 暴露（server/client 同源）。
const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
const asset = (p: string) => `${BASE_PATH}${p}`;
const favicon = (p: string) => `${asset(p)}`;

// Android Chrome 会在地址栏展开/收起、软键盘弹出时改变 visual viewport，
// 但传统 100vh 仍可能保留较大的 layout viewport。脚本必须在 hydration 前运行，
// 避免 Task 对话框先按错误高度绘制后再跳动。iOS 只写平台标记，不改现有高度。
const MOBILE_VIEWPORT_BOOTSTRAP = `(() => {
  const root = document.documentElement;
  const ua = navigator.userAgent || '';
  const uaPlatform = navigator.userAgentData && navigator.userAgentData.platform;
  const android = uaPlatform === 'Android' || /Android/i.test(ua);
  const ios = /iPhone|iPad|iPod/i.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  root.dataset.mobileOs = android ? 'android' : ios ? 'ios' : 'other';
  if (!android) return;

  const mobileViewport = window.matchMedia('(max-width: 767px)');
  const syncViewportHeight = () => {
    if (!mobileViewport.matches) {
      root.style.removeProperty('--weacon-viewport-height');
      return;
    }
    const viewport = window.visualViewport;
    // Pinch zoom 也会触发 visualViewport.resize；此时保持缩放前的布局高度，
    // 避免页面视觉缩放之外再发生一次 AppShell 高度压缩。
    if (viewport && Math.abs(viewport.scale - 1) > 0.01) return;
    const height = viewport?.height || window.innerHeight;
    root.style.setProperty('--weacon-viewport-height', Math.round(height) + 'px');
  };
  syncViewportHeight();
  window.addEventListener('resize', syncViewportHeight, { passive: true });
  window.visualViewport?.addEventListener('resize', syncViewportHeight, { passive: true });
  mobileViewport.addEventListener('change', syncViewportHeight);
})();`;

export const metadata = {
  title: 'Weacon',
  description: 'Weacon dev-machine scheduler platform',
  icons: {
    icon: [{ url: favicon('/logo.svg'), type: 'image/svg+xml', sizes: 'any' }],
    apple: [{ url: favicon('/apple-touch-icon.png'), sizes: '180x180' }],
  },
};

// 根布局
// ---------------------------------------------------------------------------
// AntdRegistry：把 antd 的样式在 SSR 阶段抽取内联，消除首屏无样式闪烁（FOUC）。
// ThemeProvider：挂 ConfigProvider + 双主题状态（见 theme/ThemeProvider.tsx）。
// body 的初始底色/文字取浅色语义 token；主题切换后由 ThemeProvider 接管同步。
// 所有视觉常量来自单一事实来源 theme/tokens.ts —— 页面禁止再硬编码色值。
// ---------------------------------------------------------------------------

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" data-theme="light" suppressHydrationWarning style={{ colorScheme: 'light', overflow: 'hidden' }}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: MOBILE_VIEWPORT_BOOTSTRAP }} />
      </head>
      <body
        style={{
          margin: 0,
          fontFamily: typography.fontFamily,
          background: lightSemantic.bgBase,
          color: lightSemantic.textPrimary,
        }}
      >
        <AntdRegistry>
          <ThemeProvider><PageRealtimeProvider>{children}</PageRealtimeProvider></ThemeProvider>
        </AntdRegistry>
      </body>
    </html>
  );
}
