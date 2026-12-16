'use client';

import { useEffect, useImperativeHandle, useRef, useState, type ForwardedRef } from 'react';
import type { ComposerChatTreeHandle } from './ComposerChatTree';

interface TreeAction {
  key: string;
  activate?: () => void;
  toggle?: () => void;
}

/** Keep the caret in the composer while navigating separately selectable parents and children. */
export function useComposerTreeNavigation(
  ref: ForwardedRef<ComposerChatTreeHandle>, treeId: string, rows: TreeAction[],
  onActiveChange?: (id: string | undefined) => void, defaultKey?: string | null,
) {
  const [active, setActive] = useState('');
  const container = useRef<HTMLDivElement>(null);
  const selectable = rows.filter((row) => row.activate || row.toggle);
  // A null default leaves the tree unselected when only disabled children match.
  const activeRow = selectable.find((row) => row.key === (active || defaultKey))
    ?? (defaultKey === null ? undefined : selectable[0]);
  const activeKey = activeRow?.key;

  useImperativeHandle(ref, () => ({ handleKeyDown: (event) => {
    if (event.isPropagationStopped?.() || event.nativeEvent.isComposing) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (selectable.length) {
        const index = selectable.findIndex((row) => row.key === activeKey);
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        const next = index < 0 ? (offset === 1 ? 0 : selectable.length - 1)
          : (index + offset + selectable.length) % selectable.length;
        setActive(selectable[next].key);
      }
      return true;
    }
    if (event.key !== 'Enter' && event.key !== 'Tab') return false;
    event.preventDefault();
    if (event.key === 'Enter' && event.shiftKey) activeRow?.toggle?.();
    else activeRow?.activate?.();
    return true;
  } }));

  useEffect(() => {
    const id = activeKey ? `${treeId}-${encodeURIComponent(activeKey)}` : undefined;
    onActiveChange?.(id);
    const element = document.activeElement;
    if (id && !container.current?.contains(element)) document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
  }, [activeKey, onActiveChange, treeId]);
  useEffect(() => () => onActiveChange?.(undefined), [onActiveChange]);

  return { activeKey, setActive, container };
}
