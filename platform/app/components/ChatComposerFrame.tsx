'use client';

import type { CSSProperties, ReactNode } from 'react';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius } from '@/theme/tokens';
import styles from './ChatComposerFrame.module.css';

/** 输入正文和底部工具栏共用边框与焦点状态。 */
export function ChatComposerFrame({ collaboration, children }: { collaboration: boolean; children: ReactNode }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  return (
    <div style={{
      position: 'relative', zIndex: 3, borderRadius: radius.lg,
      padding: collaboration ? 1 : 0,
      background: collaboration ? 'linear-gradient(120deg, var(--bx-color-accent), var(--bx-color-accent-soft))' : undefined,
    }}>
      <div className={styles.surface} style={{
        '--composer-border': collaboration ? 'transparent' : s.border,
        background: s.bgContainer,
        borderRadius: collaboration ? radius.lg - 1 : radius.lg,
      } as CSSProperties}>
        {children}
      </div>
    </div>
  );
}
