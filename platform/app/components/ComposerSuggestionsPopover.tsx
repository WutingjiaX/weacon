'use client';

import { forwardRef, type ReactNode } from 'react';
import { getSemantic, radius, space } from '@/theme/tokens';

export const ComposerSuggestionsPopover = forwardRef<HTMLDivElement, {
  mode: 'light' | 'dark';
  tabs?: ReactNode;
  id?: string;
  role?: 'listbox';
  'aria-label'?: string;
  children: ReactNode;
}>(function ComposerSuggestionsPopover({ mode, tabs, children, ...listProps }, ref) {
  const s = getSemantic(mode);
  return (
    <div style={{
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: `calc(100% + ${space[2]}px)`,
      display: 'flex',
      flexDirection: 'column',
      boxSizing: 'border-box',
      maxHeight: tabs ? 'min(360px, calc(var(--weacon-viewport-height, 100dvh) * 0.6))' : 280,
      overflow: 'clip',
      background: s.bgElevated,
      border: `1px solid ${s.border}`,
      borderRadius: radius.md,
      boxShadow: s.shadow,
      zIndex: 20,
    }}>
      {tabs}
      <div {...listProps} ref={ref} style={{
        minHeight: 0,
        overflowY: 'auto',
        overscrollBehaviorY: tabs ? 'contain' : undefined,
        padding: tabs ? `0 ${space[1]}px ${space[1]}px` : space[1],
      }}>
        {children}
      </div>
    </div>
  );
});
