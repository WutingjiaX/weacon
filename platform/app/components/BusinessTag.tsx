'use client';

import type { CSSProperties, ReactNode } from 'react';
import { Tag } from 'antd';
import type { TagProps } from 'antd';
import { space, typography } from '@/theme/tokens';

export type BusinessTagType = 'running' | 'success' | 'warning' | 'error' | 'neutral';

interface BusinessTagProps {
  type?: BusinessTagType;
  children: ReactNode;
  icon?: ReactNode;
  compact?: boolean;
  bordered?: TagProps['bordered'];
  className?: string;
  style?: CSSProperties;
}

// 运行中与完成 / 在线共用 antd 柔和绿色预设。
const PRESET_COLORS: Record<Exclude<BusinessTagType, 'neutral'>, TagProps['color']> = {
  running: 'success',
  success: 'success',
  warning: 'warning',
  error: 'error',
};

/** 平台统一业务标签：业务状态只传语义 type，不在调用处拼颜色和内部布局。 */
export function BusinessTag({
  type = 'neutral',
  children,
  icon,
  compact = false,
  bordered,
  className,
  style,
}: BusinessTagProps) {
  const color = type === 'neutral' ? undefined : PRESET_COLORS[type];

  return (
    <Tag
      color={color}
      bordered={bordered}
      className={className}
      style={{
        margin: 0,
        display: 'inline-flex',
        alignItems: 'center',
        gap: icon ? space[1] : undefined,
        ...(compact ? { fontSize: typography.fontSize.xs, lineHeight: '16px' } : null),
        ...style,
      }}
    >
      {icon}
      <span style={{ display: 'inline-flex', alignItems: 'center' }}>{children}</span>
    </Tag>
  );
}
