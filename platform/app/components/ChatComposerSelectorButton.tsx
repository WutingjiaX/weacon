'use client';

import { forwardRef, useState } from 'react';
import { Button } from 'antd';
import type { ButtonProps, GetRef } from 'antd';
import { DownOutlined, LoadingOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { BusinessTag } from './BusinessTag';

interface Props extends Omit<ButtonProps, 'children' | 'type' | 'size' | 'icon'> {
  label: string;
  expanded: boolean;
  saving?: boolean;
  showArrow?: boolean;
}

/** Shared appearance only; each provider owns its options and persistence. */
export const ChatComposerSelectorButton = forwardRef<GetRef<typeof Button>, Props>(function ChatComposerSelectorButton({
  label, expanded, saving = false, showArrow = true, disabled, style, ...props
}, ref) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const highlighted = !disabled && (hovered || focused || expanded);

  return (
    <Button
      {...props}
      ref={ref}
      type="text"
      size="small"
      disabled={disabled}
      aria-expanded={expanded}
      onMouseEnter={(event) => { setHovered(true); props.onMouseEnter?.(event); }}
      onMouseLeave={(event) => { setHovered(false); props.onMouseLeave?.(event); }}
      onFocus={(event) => { setFocused(true); props.onFocus?.(event); }}
      onBlur={(event) => { setFocused(false); props.onBlur?.(event); }}
      style={{
        ...style,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        height: 24, minHeight: 24, minWidth: 0, maxWidth: '100%', padding: 0, margin: 0,
        verticalAlign: 'middle', borderRadius: radius.xs,
        border: `1px solid ${!disabled && (expanded || focused) ? s.controlFocusBorder : 'transparent'}`,
        background: !disabled && expanded ? s.controlSelectedBg : highlighted ? s.bgActive : 'transparent',
        color: disabled ? s.textDisabled : s.textPrimary,
        boxShadow: !disabled && focused ? `0 0 0 2px ${s.controlFocusOutline}` : 'none',
        transition: 'background var(--bx-dur-fast), border-color var(--bx-dur-fast), box-shadow var(--bx-dur-fast)',
      }}
    >
      <BusinessTag type="neutral" compact bordered icon={saving ? <LoadingOutlined /> : undefined}
        style={{ background: 'transparent', borderColor: 'transparent', color: 'inherit' }}>
        <span className="weacon-chat-model-label" title={label}
          style={{ display: 'block', maxWidth: 'min(220px, 30vw)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {label}
        </span>
        {showArrow && <DownOutlined aria-hidden style={{ marginLeft: space[1], flexShrink: 0,
          fontSize: typography.fontSize.xs, color: disabled ? s.textDisabled : s.textSecondary,
          transform: expanded ? 'rotate(180deg)' : undefined, transition: 'transform var(--bx-dur-base) var(--bx-ease-standard)' }} />}
      </BusinessTag>
    </Button>
  );
});
