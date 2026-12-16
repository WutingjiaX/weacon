'use client';

import type { CSSProperties } from 'react';
import { CaretUpOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius } from '@/theme/tokens';
import styles from './TreeExpandButton.module.css';

export const TREE_EXPAND_BUTTON_SIZE = 22;

export function TreeExpandIcon({ expanded, vertical = false }: { expanded: boolean; vertical?: boolean }) {
  const rotation = vertical ? (expanded ? 0 : 180) : (expanded ? 180 : 90);
  return <CaretUpOutlined aria-hidden="true" style={{
    color: 'var(--bx-text-primary)',
    fontSize: 10,
    transform: `rotate(${rotation}deg)`,
  }} />;
}

export function TreeExpandButton({ expanded, label, onToggle }: {
  expanded: boolean;
  label: string;
  onToggle: () => void;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  return <button type="button" className={styles.button} title={label} aria-label={label} aria-expanded={expanded}
    onClick={(event) => { event.stopPropagation(); onToggle(); }}
    style={{ color: s.textPrimary, borderRadius: radius.sm,
      '--tree-toggle-size': `${TREE_EXPAND_BUTTON_SIZE}px`,
      '--tree-toggle-hover': s.bgHover, '--tree-toggle-active': s.bgActive, '--tree-toggle-focus': s.colorPrimary,
    } as CSSProperties}>
    <TreeExpandIcon expanded={expanded} />
  </button>;
}
