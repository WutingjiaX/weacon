'use client';

import { Button } from 'antd';
import type { MouseEvent } from 'react';
import { typography } from '@/theme/tokens';
import { TreeExpandIcon } from './TreeExpandButton';
import styles from './TaskTreeRow.module.css';

export function TaskTreeToggle({ expanded, label, ariaLabel, vertical, onToggle }: {
  expanded: boolean;
  label: string;
  ariaLabel?: string;
  vertical?: boolean;
  onToggle: (event: MouseEvent<HTMLElement>) => void;
}) {
  return (
    <Button type="text" size="small" className={styles.secondaryToggle}
      aria-expanded={expanded} aria-label={ariaLabel} onClick={onToggle}>
      <span className={styles.leafInset} aria-hidden="true">
        <TreeExpandIcon expanded={expanded} vertical={vertical} />
      </span>
      <span className={styles.toggleLabel} style={{ fontSize: typography.fontSize.sm }}>{label}</span>
    </Button>
  );
}
