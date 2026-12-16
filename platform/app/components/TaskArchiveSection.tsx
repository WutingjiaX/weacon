'use client';

import type { ReactNode } from 'react';
import { TaskTreeToggle } from './TaskTreeToggle';
import styles from './TaskTreeRow.module.css';

/** One branch contains archived Tasks and local folders. */
export function TaskArchiveSection({ expanded, archivedTaskCount, onToggle, children }: {
  expanded: boolean;
  archivedTaskCount: number;
  onToggle: () => void;
  children?: ReactNode;
}) {
  const label = `归档任务${archivedTaskCount > 0 ? ` (${archivedTaskCount})` : ''}`;
  return <div>
    <TaskTreeToggle expanded={expanded} label={label} ariaLabel={expanded ? `收起${label}` : '展开归档任务'} onToggle={onToggle} />
    {expanded ? <div className={styles.children}>{children}</div> : null}
  </div>;
}
