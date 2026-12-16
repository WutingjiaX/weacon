'use client';

// Weacon Platform — Shell 上下文
// ===========================================================================
// AppShell 被提升到 (shell)/layout.tsx 常驻（跨站内跳转不重挂载，左下 user/图标块
// 因此不再闪烁）。但每个页面仍需把「本页标题」和「本页业务按钮(actions)」投递到常驻
// 的顶栏里——这就靠这个 context：
//   - layout 提供 setHeader，读出 { title, actions } 渲染进 AppShell 顶栏。
//   - page 用 useShellHeader({ title, actions }) 在挂载时上递、卸载时清空。
// activeKey 不走 context：layout 直接按 usePathname() 推导（更简单、无需页面参与）。
// ===========================================================================

import { createContext, useContext, useEffect } from 'react';

export interface ShellHeader {
  title: React.ReactNode;
  actions?: React.ReactNode;
  rightPanel?: React.ReactNode;
  /**
   * 全屏内容：去掉 Content 的 padding 与居中 maxWidth，让内容区铺满整块并自撑高
   * （用于开发机页的左右分栏全屏布局）。默认 false = 常规留白 + 居中限宽。
   */
  fullBleed?: boolean;
}

interface ShellContextValue {
  setHeader: (h: ShellHeader) => void;
}

export const ShellContext = createContext<ShellContextValue | null>(null);

/**
 * 页面调用：把本页标题 + actions 投递到常驻顶栏。deps 变化时刷新（如 actions 里的
 * loading/disabled 随页面状态变），卸载时不主动清（下一页会立即覆盖，避免跳转空窗）。
 */
export function useShellHeader(header: ShellHeader, deps: React.DependencyList): void {
  const ctx = useContext(ShellContext);
  useEffect(() => {
    ctx?.setHeader(header);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
