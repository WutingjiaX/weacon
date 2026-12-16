'use client';

// Weacon Platform — 主题 Provider
// ===========================================================================
// 包 antd ConfigProvider，持有 light|dark|system 偏好并暴露 useTheme() 供页面切换。
//   · 随首屏 HTML 输出两套主题的 --bx-* CSS 变量表（tokens.buildCssVariables），
//     切换主题只改 <html data-theme>。
//   · 默认浅色；localStorage 记忆上次选择（key: weacon-theme）。
//   · system 模式实时跟随 prefers-color-scheme，mode 始终表示实际生效主题。
//   · 主题切换时同步写 <html data-theme> 与 body 底色/文字，保证 antd 之外的
//     原生元素（如 <pre>、滚动条）也吃到主题。
//   · theme 值来自单一事实来源 theme/tokens.ts。
// ===========================================================================

import { ConfigProvider, App as AntdApp } from 'antd';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from 'react';
import { buildCssVariables, getSemantic, getTheme, type ThemeMode, type ThemePreference } from './tokens';
import styles from './ThemeProvider.module.css';

const STORAGE_KEY = 'weacon-theme';
const CSS_VARIABLES = buildCssVariables();

interface ThemeCtx {
  /** 实际生效的主题，供页面取色。 */
  mode: ThemeMode;
  /** 用户选择的主题模式，system 表示跟随操作系统。 */
  preference: ThemePreference;
  toggle: () => void;
  setMode: (m: ThemePreference) => void;
}

const Ctx = createContext<ThemeCtx | null>(null);

/** 读取页面里的当前主题模式与切换方法。 */
export function useTheme(): ThemeCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useTheme must be used within <ThemeProvider>');
  return ctx;
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // SSR 首帧固定浅色，避免 hydration 不一致；挂载后再从 localStorage 校正。
  const [preference, setPreference] = useState<ThemePreference>('light');
  const [systemMode, setSystemMode] = useState<ThemeMode>('light');
  // 是否已完成首帧从 localStorage 的读取。读到之前不回写，避免用初始 'light'
  // 覆盖掉用户上次选择的 'dark'（两个 effect 同帧执行的竞态）。
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') setPreference(saved);
    setHydrated(true);
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const syncSystemMode = () => setSystemMode(media.matches ? 'dark' : 'light');
    syncSystemMode();
    media.addEventListener('change', syncSystemMode);
    return () => media.removeEventListener('change', syncSystemMode);
  }, []);

  const mode: ThemeMode = preference === 'system' ? systemMode : preference;

  // 主题变化 → 落 localStorage + 同步 html/body，让非 antd 元素也吃主题。
  useEffect(() => {
    const s = getSemantic(mode);
    const root = document.documentElement;
    root.setAttribute('data-theme', mode);
    root.style.colorScheme = mode;
    document.body.style.background = s.bgBase;
    document.body.style.color = s.textPrimary;
    // 首帧读取完成前不回写，避免覆盖用户持久化的选择。
    if (hydrated) window.localStorage.setItem(STORAGE_KEY, preference);
  }, [mode, preference, hydrated]);

  const setMode = useCallback((m: ThemePreference) => setPreference(m), []);
  const toggle = useCallback(
    () =>
      setPreference((current) =>
        current === 'light' ? 'dark' : current === 'dark' ? 'system' : 'light',
      ),
    [],
  );

  const value = useMemo<ThemeCtx>(
    () => ({ mode, preference, toggle, setMode }),
    [mode, preference, toggle, setMode],
  );

  // Shared by individual images and PreviewGroup, including previews portaled to body.
  const imageConfig = useMemo(() => {
    const s = getSemantic(mode);
    return {
      classNames: { popup: { close: styles.previewClose } },
      styles: { popup: { close: {
        '--preview-close-bg': s.bgElevated,
        '--preview-close-color': s.textPrimary,
        '--preview-close-border': s.border,
        '--preview-close-shadow': s.shadowLg,
      } as CSSProperties } },
      preview: {
        closeIcon: <span title="关闭预览 (Esc)">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
          </svg>
        </span>,
      },
    };
  }, [mode]);

  return (
    <Ctx.Provider value={value}>
      {/* 内容全部来自 tokens.ts 常量；用 innerHTML 避免引号被转义。 */}
      <style id="weacon-theme-vars" dangerouslySetInnerHTML={{ __html: CSS_VARIABLES }} />
      <ConfigProvider theme={getTheme(mode)} image={imageConfig}>
        {/* AntdApp 提供 message/notification/modal 的静态方法上下文（吃主题） */}
        <AntdApp>{children}</AntdApp>
      </ConfigProvider>
    </Ctx.Provider>
  );
}
