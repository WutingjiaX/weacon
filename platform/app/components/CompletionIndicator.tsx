'use client';

import type { ReactNode } from 'react';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space } from '@/theme/tokens';

/** Inline with existing metadata; a read item reserves no space for the dot. */
export function CompletionIndicator({ unread, children }: { unread: boolean; children: ReactNode }) {
  const { mode } = useTheme();
  return <span style={{ display: 'inline-flex', alignItems: 'center', gap: space[1], flexShrink: 0 }}>
    {unread ? <span role="img" aria-label="有未读的对话回复" title="有未读的对话回复"
      style={{ width: 6, height: 6, borderRadius: '50%', background: getSemantic(mode).colorError, flexShrink: 0 }} /> : null}
    {children}
  </span>;
}
