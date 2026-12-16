'use client';

// Weacon Platform — 应用外壳（左导航 + 中间内容 + 可展开右侧栏）
// ===========================================================================
// 平台统一的页面骨架，后续所有页面都套这层：
//   ┌───────────┬──────────────────────────┐
//   │ 品牌名     │  顶栏（页面标题 + actions）  │
//   │───────────│──────────────────────────│
//   │ 导航菜单   │                          │
//   │  ...      │        内容区 children     │
//   │───────────│                          │
//   │ user 块    │                          │
//   └───────────┴──────────────────────────┘
// Sider 顶部品牌、中部菜单、底部 user 块三段式；可收起。
// 视觉常量全部来自 theme/tokens.ts；反馈用 App.useApp()。
// ===========================================================================

import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  Avatar,
  Button,
  Divider,
  Drawer,
  Flex,
  Layout,
  Menu,
  Popover,
  Space,
  theme as antdTheme,
  Tooltip,
  Typography,
} from 'antd';
import type { MenuProps } from 'antd';
import {
  DesktopOutlined,
  LogoutOutlined,
  LayoutFilled,
  LayoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MoonOutlined,
  SettingOutlined,
  SunOutlined,
  UsergroupAddOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, layout, radius, space, typography } from '@/theme/tokens';
import { BrandLogo } from './BrandLogo';
import { MobileNavigation } from './MobileNavigation';
import { GlobalSearch } from './GlobalSearch';
import { NotificationBell } from './NotificationBell';
import { ChatReadVisibilityProvider } from '../lib/NotificationContext';
import { ResizeHandle } from './ResizeHandle';
import { useIsMobile } from '../lib/useIsMobile';
import {
  OPEN_RIGHT_PANEL_EVENT,
  type RightPanelRequest,
  type RightPanelTab,
} from '../lib/rightPanelPreferences';
import { setAnalyticsSurfaceOpen, trackSurfaceOpened } from '../lib/analytics';

const { Sider, Header, Content } = Layout;
const { Title, Text } = Typography;
type MenuClickInfo = Parameters<NonNullable<MenuProps['onClick']>>[0];

const NAVIGATION_COLLAPSED_STORAGE_KEY = 'weacon.navigation.collapsed';
const RIGHT_PANEL_OPEN_STORAGE_KEY = 'weacon.right-panel.open';
const RIGHT_PANEL_WIDTH_STORAGE_KEY = 'weacon.right-panel.width';
const AGENT_EDITOR_MIN_WIDTH = 440;
const AGENT_EDITOR_MIN_VIEWPORT_PERCENT = 36;
const USER_AVATAR_SIZE = 32;

function clampRightPanelWidth(width: number, maxWidth: number = layout.rightPanelMaxWidth) {
  return Math.min(maxWidth, Math.max(layout.rightPanelMinWidth, Math.round(width)));
}

export interface ShellUser {
  id: string;
  name: string | null;
  email: string | null;
  username: string | null;
  avatar: string | null;
  isSuperAdmin?: boolean;
  integrations?: { bots: boolean; orca: boolean };
}

interface AppShellProps {
  /** 左导航菜单项 */
  navItems: MenuProps['items'];
  /** 左导航收起时的菜单项；未提供时复用 navItems。 */
  collapsedNavItems?: MenuProps['items'];
  /** 当前选中的菜单 key */
  activeKey: string;
  /** 菜单点击 */
  onNavSelect?: (key: string) => void;
  /** 右侧顶栏标题 */
  title: React.ReactNode;
  /** 右侧顶栏右侧操作区 */
  actions?: React.ReactNode;
  /** 顶栏按钮展开后的右侧栏内容。 */
  rightPanel?: React.ReactNode;
  /**
   * 全屏内容：去掉 Content 的 padding 与居中限宽，内容区铺满并占满 header 以下的
   * 整屏高度（内部自行滚动）。默认 false = 常规留白 + 居中限宽。
   */
  fullBleed?: boolean;
  /** 底部 user 块数据；为空则不渲染 */
  user?: ShellUser | null;
  /** Render the team-space switcher in the desktop footer or mobile header. */
  teamSwitcher?: (collapsed: boolean, placement: 'topLeft' | 'bottomLeft') => React.ReactNode;
  onLogout?: () => void;
  loggingOut?: boolean;
  children: React.ReactNode;
}

export function AppShell({
  navItems,
  collapsedNavItems,
  activeKey,
  onNavSelect,
  title,
  actions,
  rightPanel,
  fullBleed,
  user,
  teamSwitcher,
  onLogout,
  loggingOut,
  children,
}: AppShellProps) {
  const { mode, preference, toggle } = useTheme();
  const { token: antdToken } = antdTheme.useToken();
  const s = getSemantic(mode);
  const [collapsed, setCollapsed] = useState(true);
  const [inlineNavOpenKeys, setInlineNavOpenKeys] = useState(['team-space']);
  const isMobile = useIsMobile();
  const navigationCollapsed = isMobile || collapsed;
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [rightPanelLoaded, setRightPanelLoaded] = useState(false);
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(layout.rightPanelWidth);
  const [resizingRightPanel, setResizingRightPanel] = useState(false);
  const resizeStartRef = useRef<{
    pointerId: number;
    x: number;
    width: number;
    maxWidth: number;
    preferredWidth: number;
    nextWidth: number;
  } | null>(null);
  const contentScrollsInternally = activeKey === 'teams'
    || activeKey === 'team-digital-employees'
    || activeKey === 'super-admin';
  const navigationWidth = navigationCollapsed ? layout.siderCollapsedWidth : layout.siderWidth;
  const dockedPanelWidth = activeKey === 'agent-configs'
    ? `min(${rightPanelWidth}px, calc(100vw - ${navigationWidth}px - min(${AGENT_EDITOR_MIN_WIDTH}px, ${AGENT_EDITOR_MIN_VIEWPORT_PERCENT}vw)))`
    : rightPanelWidth;

  useEffect(() => {
    if (rightPanelOpen) setRightPanelLoaded(true);
  }, [rightPanelOpen]);

  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(NAVIGATION_COLLAPSED_STORAGE_KEY) !== '0');
    } catch {
      // localStorage may be unavailable in restricted browser contexts.
    }
  }, []);

  const toggleNavigation = useCallback(() => {
    setCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(NAVIGATION_COLLAPSED_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Keep the in-memory interaction working when persistence is unavailable.
      }
      return next;
    });
  }, []);

  useEffect(() => {
    try {
      const storedWidth = window.localStorage.getItem(RIGHT_PANEL_WIDTH_STORAGE_KEY);
      const parsedWidth = storedWidth === null ? layout.rightPanelWidth : Number(storedWidth);
      const storedOpen = window.localStorage.getItem(RIGHT_PANEL_OPEN_STORAGE_KEY) === '1';
      setRightPanelOpen(storedOpen);
      setAnalyticsSurfaceOpen('task_right_panel', activeKey === 'tasks' && storedOpen);
      if (storedOpen && activeKey === 'tasks') trackSurfaceOpened('tasks', 'task_right_panel', 'restore');
      setRightPanelWidth(Number.isFinite(parsedWidth) ? clampRightPanelWidth(parsedWidth) : layout.rightPanelWidth);
    } catch {
      // localStorage may be unavailable in restricted browser contexts.
    }
  }, []);

  const persistRightPanel = useCallback((open: boolean, width: number) => {
    try {
      window.localStorage.setItem(RIGHT_PANEL_OPEN_STORAGE_KEY, open ? '1' : '0');
      window.localStorage.setItem(RIGHT_PANEL_WIDTH_STORAGE_KEY, String(clampRightPanelWidth(width)));
    } catch {
      // Keep the in-memory interaction working when persistence is unavailable.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const open = (event: Event) => {
      const request = (event as CustomEvent<RightPanelRequest | RightPanelTab>).detail;
      window.queueMicrotask(() => {
        if (cancelled || (typeof request === 'object' && request?.suppressOpen)) return;
        setRightPanelOpen((current) => {
          if (!current && activeKey === 'tasks') trackSurfaceOpened('tasks', 'task_right_panel', 'deep_link');
          return true;
        });
        if (activeKey === 'tasks') setAnalyticsSurfaceOpen('task_right_panel', true);
        persistRightPanel(true, rightPanelWidth);
      });
    };
    window.addEventListener(OPEN_RIGHT_PANEL_EVENT, open);
    return () => {
      cancelled = true;
      window.removeEventListener(OPEN_RIGHT_PANEL_EVENT, open);
    };
  }, [activeKey, persistRightPanel, rightPanelWidth]);

  const toggleRightPanel = useCallback(() => {
    const nextOpen = !rightPanelOpen;
    setRightPanelOpen(nextOpen);
    if (activeKey === 'tasks') {
      setAnalyticsSurfaceOpen('task_right_panel', nextOpen);
      if (nextOpen) trackSurfaceOpened('tasks', 'task_right_panel', 'user');
    }
    persistRightPanel(nextOpen, rightPanelWidth);
  }, [activeKey, persistRightPanel, rightPanelOpen, rightPanelWidth]);

  useEffect(() => {
    if (activeKey !== 'tasks' || !rightPanel) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat
        || !event.metaKey || event.ctrlKey || event.altKey || event.shiftKey
        || event.key.toLowerCase() !== 'j') return;
      event.preventDefault();
      event.stopPropagation();
      toggleRightPanel();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [activeKey, rightPanel, toggleRightPanel]);

  const closeRightPanel = useCallback(() => {
    setRightPanelOpen(false);
    setAnalyticsSurfaceOpen('task_right_panel', false);
    persistRightPanel(false, rightPanelWidth);
  }, [persistRightPanel, rightPanelWidth]);

  useEffect(() => {
    setAnalyticsSurfaceOpen('task_right_panel', activeKey === 'tasks' && rightPanelOpen);
  }, [activeKey, rightPanelOpen]);

  const getRightPanelMaxWidth = useCallback(() => {
    if (activeKey !== 'agent-configs') return layout.rightPanelMaxWidth;
    const viewportWidth = window.innerWidth;
    const editorWidth = Math.min(AGENT_EDITOR_MIN_WIDTH, viewportWidth * AGENT_EDITOR_MIN_VIEWPORT_PERCENT / 100);
    return clampRightPanelWidth(viewportWidth - navigationWidth - editorWidth);
  }, [activeKey, navigationWidth]);

  const resizeRightPanelByPointer = useCallback((clientX: number) => {
    const start = resizeStartRef.current;
    if (!start) return;
    const width = clampRightPanelWidth(start.width + start.x - clientX, start.maxWidth);
    // An Agent panel constrained by the viewport may still have a wider saved preference.
    start.nextWidth = width === start.width ? start.preferredWidth : width;
    setRightPanelWidth(start.nextWidth);
  }, []);

  const handleResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!rightPanelOpen) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const maxWidth = getRightPanelMaxWidth();
      resizeStartRef.current = {
        pointerId: event.pointerId, x: event.clientX, width: Math.min(rightPanelWidth, maxWidth),
        maxWidth, preferredWidth: rightPanelWidth, nextWidth: rightPanelWidth,
      };
      setResizingRightPanel(true);
    },
    [getRightPanelMaxWidth, rightPanelOpen, rightPanelWidth],
  );

  const handleResizeMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (resizeStartRef.current?.pointerId !== event.pointerId) return;
      event.preventDefault();
      resizeRightPanelByPointer(event.clientX);
    },
    [resizeRightPanelByPointer],
  );

  const handleResizeEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const start = resizeStartRef.current;
      if (start?.pointerId !== event.pointerId) return;
      resizeRightPanelByPointer(event.clientX);
      resizeStartRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      setResizingRightPanel(false);
      if (start.nextWidth !== start.preferredWidth) persistRightPanel(true, start.nextWidth);
    },
    [persistRightPanel, resizeRightPanelByPointer],
  );

  const handleResizeCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const start = resizeStartRef.current;
      if (start?.pointerId !== event.pointerId) return;
      resizeStartRef.current = null;
      setResizingRightPanel(false);
      if (start.nextWidth !== start.preferredWidth) persistRightPanel(true, start.nextWidth);
    },
    [persistRightPanel],
  );

  const handleResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      let nextWidth: number | null = null;
      const maxWidth = getRightPanelMaxWidth();
      const width = Math.min(rightPanelWidth, maxWidth);
      if (event.key === 'ArrowLeft') nextWidth = width + space[4];
      if (event.key === 'ArrowRight') nextWidth = width - space[4];
      if (event.key === 'Home') nextWidth = layout.rightPanelMinWidth;
      if (event.key === 'End') nextWidth = maxWidth;
      if (nextWidth === null) return;
      event.preventDefault();
      const clampedWidth = clampRightPanelWidth(nextWidth, maxWidth);
      if (clampedWidth === width) return;
      setRightPanelWidth(clampedWidth);
      persistRightPanel(true, clampedWidth);
    },
    [getRightPanelMaxWidth, persistRightPanel, rightPanelWidth],
  );

  const shellHeaderOffset = layout.headerHeight;
  const mainContent = <ChatReadVisibilityProvider visible={!isMobile || !rightPanel || !rightPanelOpen}>
    {children}
  </ChatReadVisibilityProvider>;
  const rightPanelContent = <ChatReadVisibilityProvider visible={rightPanelOpen}>
    {rightPanel}
  </ChatReadVisibilityProvider>;

  return (
    <Layout style={{ minHeight: 'var(--weacon-viewport-height, 100vh)', flexDirection: isMobile ? 'column' : undefined }}>
      {!isMobile ? <Sider
        width={layout.siderWidth}
        collapsedWidth={layout.siderCollapsedWidth}
        collapsed={navigationCollapsed}
        style={{
          background: s.bgSider,
          borderInlineEnd: `1px solid ${s.borderSecondary}`,
          position: 'sticky',
          top: 0,
          height: '100vh',
        }}
      >
        <Flex vertical style={{ height: '100%' }}>
          {/* 顶部：品牌名 */}
          <Flex
            align="center"
            justify={navigationCollapsed ? 'center' : 'flex-start'}
            gap={space[2] + 2}
            style={{
              height: layout.headerHeight,
              padding: navigationCollapsed ? 0 : `0 ${space[4]}px`,
              flexShrink: 0,
            }}
          >
            <BrandLogo size={26} />
            {!navigationCollapsed && (
              <Flex vertical style={{ minWidth: 0, lineHeight: 1.15 }}>
                <Title
                  level={5}
                  style={{
                    margin: 0,
                    whiteSpace: 'nowrap',
                    fontSize: typography.fontSize.md,
                    fontWeight: typography.fontWeight.semibold,
                    letterSpacing: '-0.015em',
                    lineHeight: 1.2,
                  }}
                >
                  Weacon
                </Title>
                <Text type="secondary" style={{ fontSize: typography.fontSize.xs, whiteSpace: 'nowrap', lineHeight: 1.3 }}>
                  DevBox 调度平台
                </Text>
              </Flex>
            )}
          </Flex>

          {/* 中部：导航菜单（占满剩余高度） */}
          <nav
            aria-label="主导航"
            className="weacon-nav"
            style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: `0 ${space[2] + 2}px` }}
          >
            {/* 收起时由 Menu 管理浮层，每次切换到图标导航都从关闭状态开始。 */}
            <Menu
              key={navigationCollapsed ? 'collapsed' : 'inline'}
              mode="inline"
              openKeys={navigationCollapsed ? undefined : inlineNavOpenKeys}
              onOpenChange={navigationCollapsed ? undefined : setInlineNavOpenKeys}
              selectedKeys={[activeKey]}
              items={collapsed ? (collapsedNavItems ?? navItems) : navItems}
              onClick={({ key }: MenuClickInfo) => onNavSelect?.(String(key))}
              style={{ background: 'transparent', borderInlineEnd: 'none' }}
            />
          </nav>

          {/* 底部：平台级能力、空间切换和账户块 */}
          <div
            style={{
              flexShrink: 0,
              borderTop: `1px solid ${s.borderSecondary}`,
              padding: space[2],
            }}
          >
            {/* 平台级能力：通知铃铛 + 主题模式切换。
                展开时横排靠左；收起时竖排居中（窄 Sider 放不下横排两个 icon）。 */}
            <Flex
              align="center"
              justify={navigationCollapsed ? 'center' : 'flex-start'}
              gap={space[1]}
              vertical={navigationCollapsed}
              style={{ marginBottom: space[1] }}
            >
              {user && <NotificationBell />}
              <Tooltip
                title={
                  preference === 'light'
                    ? '浅色模式'
                    : preference === 'dark'
                      ? '深色模式'
                      : '跟随系统'
                }
                placement="right"
              >
                <Button
                  type="text"
                  aria-label={`当前为${
                    preference === 'light'
                      ? '浅色模式'
                      : preference === 'dark'
                        ? '深色模式'
                        : '跟随系统模式'
                  }，点击切换`}
                  icon={
                    preference === 'light' ? (
                      <SunOutlined />
                    ) : preference === 'dark' ? (
                      <MoonOutlined />
                    ) : (
                      <DesktopOutlined />
                    )
                  }
                  onClick={toggle}
                />
              </Tooltip>
              <Tooltip title="反馈问题" placement="right">
                <Button
                  type="text"
                  aria-label="反馈问题（新标签页打开）"
                  icon={<UsergroupAddOutlined />}
                  href="https://github.com/WutingjiaX/weacon/issues"
                  target="_blank"
                  rel="noopener noreferrer"
                />
              </Tooltip>
            </Flex>

            {user || teamSwitcher ? <Divider style={{ margin: `${space[1]}px 0` }} /> : null}
            {teamSwitcher ? (
              <Flex justify={navigationCollapsed ? 'center' : undefined} style={{ marginBottom: space[1] }}>
                {teamSwitcher(navigationCollapsed, 'topLeft')}
              </Flex>
            ) : null}
            {user || teamSwitcher ? (
              // 预留头像和两行账户信息的空间，恢复身份时保持切换器位置稳定。
              <div style={{ minHeight: USER_AVATAR_SIZE + (navigationCollapsed ? space[2] : space[6]) }}>
                {user ? <UserBlock
                  user={user}
                  collapsed={navigationCollapsed}
                  onLogout={onLogout}
                  loggingOut={loggingOut}
                /> : null}
              </div>
            ) : null}
          </div>
        </Flex>
      </Sider> : (
        <Header
          aria-label="主导航"
          style={{
            width: '100%',
            padding: `0 ${space[2]}px`,
            background: s.bgContainer,
            borderBottom: `1px solid ${s.borderSecondary}`,
            position: 'sticky',
            top: 0,
            zIndex: 20,
          }}
        >
          <Flex align="center" gap={0} style={{ height: '100%', minWidth: 0 }}>
            <BrandLogo size={28} />
            <MobileNavigation
              activeKey={activeKey}
              items={collapsedNavItems ?? navItems}
              onSelect={onNavSelect}
            />
            <GlobalSearch mobile />
            {teamSwitcher?.(true, 'bottomLeft')}
            {user ? <NotificationBell /> : null}
            <Tooltip
              title={
                preference === 'light'
                  ? '浅色模式'
                  : preference === 'dark'
                    ? '深色模式'
                    : '跟随系统'
              }
              placement="bottom"
            >
              <Button
                type="text"
                aria-label="切换主题模式"
                icon={
                  preference === 'light' ? (
                    <SunOutlined />
                  ) : preference === 'dark' ? (
                    <MoonOutlined />
                  ) : (
                    <DesktopOutlined />
                  )
                }
                onClick={toggle}
              />
            </Tooltip>
            {user ? (
              <UserBlock
                user={user}
                collapsed
                mobile
                onLogout={onLogout}
                loggingOut={loggingOut}
              />
            ) : null}
          </Flex>
        </Header>
      )}

      <Layout style={{ minWidth: 0 }}>
        {/* 右侧顶栏：折叠按钮 + 标题 + 操作区 */}
        {!isMobile ? <Header
          style={{
            background: s.bgContainer,
            borderBottom: `1px solid ${s.borderSecondary}`,
            padding: `0 ${layout.pagePaddingX}px`,
            position: 'sticky',
            top: 0,
            zIndex: 10,
          }}
        >
          <Flex align="center" gap={space[4]} style={{ height: '100%', minWidth: 0 }}>
            <Flex gap={space[2]} align="center" style={{ flex: '1 1 0', minWidth: 104, overflow: 'hidden' }}>
              <Button
                type="text"
                aria-label={collapsed ? '展开导航' : '收起导航'}
                icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                onClick={toggleNavigation}
                style={{ flexShrink: 0 }}
              />
              {typeof title === 'string' ? (
                <Title
                  level={1}
                  style={{
                    margin: 0,
                    fontSize: typography.fontSize.md + 1,
                    fontWeight: typography.fontWeight.semibold,
                    letterSpacing: '-0.01em',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {title}
                </Title>
              ) : (
                title
              )}
            </Flex>
            <div style={{ flex: '0 1 360px', minWidth: 104 }}><GlobalSearch /></div>
            {/* 两侧等宽时搜索框居中；窄窗口优先保留业务操作。 */}
            <Space size={space[2]} align="center" style={{ flex: '1 0 0', minWidth: 'max-content', justifyContent: 'flex-end' }}>
              {actions}
              {rightPanel ? (
                <Tooltip title={`${rightPanelOpen ? '收起右侧栏' : '展开右侧栏'}${activeKey === 'tasks' ? ' (⌘J)' : ''}`}>
                  <Button
                    type="text"
                    aria-label={rightPanelOpen ? '收起右侧栏' : '展开右侧栏'}
                    aria-pressed={rightPanelOpen}
                    aria-keyshortcuts={activeKey === 'tasks' ? 'Meta+J' : undefined}
                    icon={rightPanelOpen ? <LayoutFilled /> : <LayoutOutlined />}
                    onClick={toggleRightPanel}
                    style={{
                      background: rightPanelOpen ? s.bgActive : undefined,
                      color: rightPanelOpen ? s.textPrimary : s.textSecondary,
                    }}
                  />
                </Tooltip>
              ) : null}
            </Space>
          </Flex>
        </Header> : null}

        <Layout style={{ minWidth: 0 }}>
          {fullBleed ? (
            <Content
              style={{
                minWidth: rightPanel ? 150 : 0,
                height: `calc(var(--weacon-viewport-height, 100vh) - ${shellHeaderOffset}px)`,
                overflow: 'hidden',
              }}
            >
              {mainContent}
            </Content>
          ) : (
            <Content
              style={{
                minWidth: rightPanel ? 150 : 0,
                height: contentScrollsInternally
                  ? `calc(var(--weacon-viewport-height, 100vh) - ${shellHeaderOffset}px)`
                  : undefined,
                overflowX: contentScrollsInternally ? 'hidden' : undefined,
                overflowY: contentScrollsInternally ? 'auto' : undefined,
                padding: `${layout.pagePaddingY}px ${layout.pagePaddingX}px`,
              }}
            >
              <div style={{ maxWidth: layout.pageMaxWidth, margin: '0 auto' }}>{mainContent}</div>
            </Content>
          )}

          {!isMobile && rightPanel ? (
            <Sider
              width={rightPanelOpen ? dockedPanelWidth : 0}
              aria-label="右侧栏"
              aria-hidden={!rightPanelOpen}
              style={{
                position: 'relative',
                background: s.bgContainer,
                borderInlineStart: rightPanelOpen ? `1px solid ${s.borderSecondary}` : '0 solid transparent',
                height: `calc(100vh - ${layout.headerHeight}px)`,
                flexShrink: 0,
                overflow: 'visible',
                opacity: rightPanelOpen ? 1 : 0,
                pointerEvents: rightPanelOpen ? 'auto' : 'none',
                transition: resizingRightPanel
                  ? 'none'
                  : [
                      `width ${antdToken.motionDurationMid} ${antdToken.motionEaseInOut}`,
                      `min-width ${antdToken.motionDurationMid} ${antdToken.motionEaseInOut}`,
                      `max-width ${antdToken.motionDurationMid} ${antdToken.motionEaseInOut}`,
                      `flex-basis ${antdToken.motionDurationMid} ${antdToken.motionEaseInOut}`,
                      `opacity ${antdToken.motionDurationFast} ${antdToken.motionEaseInOut}`,
                      `border-color ${antdToken.motionDurationMid} ${antdToken.motionEaseInOut}`,
                    ].join(', '),
              }}
            >
            <ResizeHandle
              label="调整右侧栏宽度"
              orientation="vertical"
              edge="start"
              min={layout.rightPanelMinWidth}
              max={layout.rightPanelMaxWidth}
              value={rightPanelWidth}
              active={resizingRightPanel}
              tabIndex={rightPanelOpen ? 0 : -1}
              onPointerDown={handleResizeStart}
              onPointerMove={handleResizeMove}
              onPointerUp={handleResizeEnd}
              onPointerCancel={handleResizeCancel}
              onKeyDown={handleResizeKeyDown}
              zIndex={1}
            />
            {rightPanelOpen || rightPanelLoaded ? (
              <div style={{ display: rightPanelOpen ? undefined : 'none', height: '100%', minHeight: 0, overflow: 'hidden' }}>{rightPanelContent}</div>
            ) : null}
            </Sider>
          ) : null}
        </Layout>
      </Layout>

      {isMobile && rightPanel ? (
        <Drawer
          title={activeKey === 'agent-configs' ? 'Agent 对话' : activeKey === 'requirements' ? '需求详情' : '任务详情'}
          placement="right"
          width="min(420px, calc(100vw - 16px))"
          open={rightPanelOpen}
          onClose={closeRightPanel}
          destroyOnHidden={false}
          styles={{ body: { padding: 0, overflow: 'hidden' } }}
        >
          <div style={{ height: '100%', minHeight: 0, overflow: 'hidden' }}>{rightPanelContent}</div>
        </Drawer>
      ) : null}
    </Layout>
  );
}

// user 块 popover 的作用域 class + 局部样式：把 antd 6 的 .ant-popover-container
// padding 归零，仅命中挂了本 class 的 popover 根节点，全局其他 popover 不受影响。
const USER_POPOVER_CLASS = 'weacon-user-popover';
const USER_POPOVER_STYLE = `.${USER_POPOVER_CLASS} .ant-popover-container{padding:0;}`;

// 底部 user 块：展开时头像 + 名 + 登出下拉；收起时只头像下拉。
function UserBlock({
  user,
  collapsed,
  mobile,
  onLogout,
  loggingOut,
}: {
  user: ShellUser;
  collapsed: boolean;
  mobile?: boolean;
  onLogout?: () => void;
  loggingOut?: boolean;
}) {
  const label = user.email || user.username || user.name || user.id;
  const initial = (user.name || user.email || user.username || '?').trim().charAt(0).toUpperCase();
  const router = useRouter();

  const avatar = user.avatar ? (
    <Avatar src={user.avatar} size={USER_AVATAR_SIZE} />
  ) : (
    <Avatar size={USER_AVATAR_SIZE} icon={!initial ? <UserOutlined /> : undefined}>
      {initial || undefined}
    </Avatar>
  );

  // 登出放进右侧 popover：从 user 块右侧弹出，不遮挡头像/名称本身。
  const popoverContent = (
    <div style={{ width: 180 }}>
      <Button
        type="text"
        icon={<SettingOutlined />}
        onClick={() => router.push('/settings')}
        style={{ width: '100%', justifyContent: 'flex-start' }}
      >
        个人设置
      </Button>
      <Button
        type="text"
        danger
        icon={<LogoutOutlined />}
        loading={loggingOut}
        onClick={onLogout}
        style={{ width: '100%', justifyContent: 'flex-start' }}
      >
        {loggingOut ? '登出中…' : '登出'}
      </Button>
    </div>
  );

  if (collapsed) {
    return (
      <Popover
        trigger="click"
        placement={mobile ? 'bottomRight' : 'rightBottom'}
        content={popoverContent}
        classNames={{ root: USER_POPOVER_CLASS }}
        styles={{ content: { padding: space[1] } }}
      >
        {/* 仅本 user 块 popover 的 container 去 padding，不影响全局其他 popover */}
        <style>{USER_POPOVER_STYLE}</style>
        <Flex justify="center" style={{ cursor: 'pointer', padding: mobile ? 0 : space[1] }} title={label}>
          {avatar}
        </Flex>
      </Popover>
    );
  }

  return (
    <Popover
      trigger="click"
      placement="rightBottom"
      content={popoverContent}
      classNames={{ root: USER_POPOVER_CLASS }}
      styles={{ content: { padding: space[1] } }}
    >
      {/* 仅本 user 块 popover 的 container 去 padding，不影响全局其他 popover */}
      <style>{USER_POPOVER_STYLE}</style>
      <Flex
        align="center"
        gap={space[2]}
        className="weacon-user-block"
        role="button"
        tabIndex={0}
        aria-label={`账户菜单：${label}`}
        style={{ cursor: 'pointer', padding: `${space[2]}px ${space[2]}px`, borderRadius: radius.sm }}
      >
        {avatar}
        <Flex vertical style={{ minWidth: 0, flex: 1 }}>
          <Text strong ellipsis style={{ fontSize: typography.fontSize.sm }} title={label}>
            {user.name || user.username || 'User'}
          </Text>
          <Text type="secondary" ellipsis style={{ fontSize: typography.fontSize.xs }} title={label}>
            {user.email || user.username || user.id}
          </Text>
        </Flex>
      </Flex>
    </Popover>
  );
}
