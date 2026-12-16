'use client';

import type { CSSProperties, KeyboardEventHandler, PointerEventHandler } from 'react';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic } from '@/theme/tokens';

interface ResizeHandleProps {
  label: string;
  orientation: 'horizontal' | 'vertical';
  min: number;
  max: number;
  value: number;
  active?: boolean;
  edge?: 'start' | 'end';
  tabIndex?: number;
  zIndex?: number;
  onPointerDown: PointerEventHandler<HTMLDivElement>;
  onPointerMove: PointerEventHandler<HTMLDivElement>;
  onPointerUp: PointerEventHandler<HTMLDivElement>;
  onPointerCancel: PointerEventHandler<HTMLDivElement>;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
  onReset?: () => void;
}

export function ResizeHandle({
  label,
  orientation,
  min,
  max,
  value,
  active = false,
  edge = 'end',
  tabIndex = 0,
  zIndex = 2,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onKeyDown,
  onReset,
}: ResizeHandleProps) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const vertical = orientation === 'vertical';
  const edgePosition: CSSProperties = vertical
    ? { [edge === 'start' ? 'insetInlineStart' : 'insetInlineEnd']: edge === 'start' ? -4 : 0 }
    : { [edge === 'start' ? 'top' : 'bottom']: -4 };

  return (
    <div
      role="separator"
      aria-label={label}
      title={onReset ? `拖拽${label}，双击恢复默认值` : undefined}
      onDoubleClick={onReset}
      aria-orientation={orientation}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={tabIndex}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onKeyDown={onKeyDown}
      style={{
        position: 'absolute',
        ...(vertical
          ? { insetBlock: 0, width: 8, cursor: 'col-resize' }
          : { insetInline: 0, height: 8, cursor: 'row-resize' }),
        ...edgePosition,
        touchAction: 'none',
        zIndex,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          position: 'absolute',
          top: '50%',
          left: '50%',
          width: vertical ? 2 : 40,
          height: vertical ? 40 : 2,
          borderRadius: 'var(--bx-radius-full)',
          background: active ? s.textTertiary : s.border,
          transform: 'translate(-50%, -50%)',
          transition: 'background-color var(--bx-dur-fast) var(--bx-ease-standard)',
        }}
      />
    </div>
  );
}
