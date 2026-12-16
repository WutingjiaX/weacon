'use client';

import type { CSSProperties } from 'react';
import { getSemantic, space, typography } from '@/theme/tokens';

export const COMPOSER_CATEGORIES = ['skill', 'agent', 'user', 'chat', 'devbox'] as const;
export type ComposerCategory = (typeof COMPOSER_CATEGORIES)[number];

export function composerMentionGroup(item: { kind: string; requirementName?: string }): string | null {
  return item.kind === 'chat' ? item.requirementName?.trim() || '未关联需求' : null;
}

export function compareComposerMentionGroups(
  left: { kind: string; requirementName?: string; mentionOrder?: number },
  right: { kind: string; requirementName?: string; mentionOrder?: number },
): number {
  if (left.kind === 'chat' && right.kind === 'chat'
    && left.mentionOrder != null && right.mentionOrder != null) {
    return left.mentionOrder - right.mentionOrder;
  }
  return (composerMentionGroup(left) ?? '').localeCompare(composerMentionGroup(right) ?? '', 'zh-CN');
}

const LABELS: Record<ComposerCategory, string> = {
  skill: 'Skill',
  agent: 'Agent',
  user: 'User',
  chat: 'Chat',
  devbox: 'Task',
};

function composerCategories(devboxAvailable: boolean): readonly ComposerCategory[] {
  return devboxAvailable ? COMPOSER_CATEGORIES : COMPOSER_CATEGORIES.filter((category) => category !== 'devbox');
}

export function nextComposerCategory(current: ComposerCategory, direction: 1 | -1, devboxAvailable = true): ComposerCategory {
  const categories = composerCategories(devboxAvailable);
  const index = categories.indexOf(current);
  return categories[(index + direction + categories.length) % categories.length];
}

export function ComposerCategoryTabs({
  value,
  onChange,
  mode,
  style,
  devboxAvailable = true,
}: {
  value: ComposerCategory;
  onChange: (value: ComposerCategory) => void;
  mode: 'light' | 'dark';
  style?: CSSProperties;
  devboxAvailable?: boolean;
}) {
  const s = getSemantic(mode);
  const categories = composerCategories(devboxAvailable);
  return (
    <div
      role="tablist"
      aria-label="引用类型"
      style={{
        flexShrink: 0,
        display: 'grid',
        gridTemplateColumns: `repeat(${categories.length}, minmax(0, 1fr))`,
        gap: space[1],
        padding: space[2],
        borderBottom: `1px solid ${s.borderSecondary}`,
        background: s.bgElevated,
        ...style,
      }}
    >
      {categories.map((category) => {
        const selected = category === value;
        return (
          <button
            key={category}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={-1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChange(category)}
            style={{
              border: 0,
              borderRadius: 'var(--bx-radius-sm)',
              padding: `${space[1]}px ${space[2]}px`,
              color: selected ? s.colorPrimary : s.textSecondary,
              background: selected ? s.controlSelectedBg : 'transparent',
              fontSize: typography.fontSize.xs,
              fontWeight: selected ? 600 : 400,
              cursor: 'pointer',
            }}
          >
            {LABELS[category]}
          </button>
        );
      })}
    </div>
  );
}
