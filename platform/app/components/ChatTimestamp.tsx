'use client';

import { CopyOutlined, LinkOutlined } from '@ant-design/icons';
import { App, Button, Tooltip, type TooltipProps } from 'antd';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { useChatSearchDisclosure } from './ChatSearchContext';
import { fmtLocalTime } from '../lib/datetime';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import styles from './ChatTimestamp.module.css';

interface TimestampedBubbleProps {
  actions?: ReactNode;
  children: ReactNode;
  collapsible?: boolean;
  collapseTone?: 'default' | 'user';
  highlighted?: boolean;
  occurredAt?: string;
  pending?: boolean;
  timestampPlacement?: 'corner' | 'after';
  s: ReturnType<typeof getSemantic>;
  style?: CSSProperties;
}

const COLLAPSED_MAX_HEIGHT = 350;
const DEFAULT_CONTROLS_LAYOUT = { clampRight: false, shiftX: 0 };
const ACTION_TOOLTIP = {
  placement: 'bottom',
  trigger: ['hover', 'focus'],
  styles: { root: { pointerEvents: 'none' } },
} satisfies TooltipProps;

export function ChatMessageActions({ text, kind, getReplyLink }: {
  text: string;
  kind: 'prompt' | 'reply' | 'error';
  getReplyLink?: () => string;
}) {
  const { message } = App.useApp();
  const copyLabel = kind === 'prompt' ? '复制用户消息' : kind === 'error' ? '复制错误信息' : '复制回复内容';
  async function copy(getValue: () => string, success: string) {
    try {
      await navigator.clipboard.writeText(getValue());
      message.success(success);
    } catch {
      message.error('复制失败，请检查浏览器剪贴板权限');
    }
  }

  return <>
    <Tooltip {...ACTION_TOOLTIP} title={copyLabel}>
      <Button
        className={styles.action}
        type="text"
        size="small"
        aria-label={copyLabel}
        icon={<CopyOutlined />}
        onClick={() => void copy(() => text, `已${copyLabel}`)}
      />
    </Tooltip>
    {getReplyLink && (
      <Tooltip {...ACTION_TOOLTIP} title="复制回复链接">
        <Button
          className={styles.action}
          type="text"
          size="small"
          aria-label="复制回复链接"
          icon={<LinkOutlined />}
          onClick={() => void copy(getReplyLink, '已复制回复链接')}
        />
      </Tooltip>
    )}
  </>;
}

/** 在消息气泡下方显示浏览器本地时间和可用的操作。 */
export function TimestampedBubble({
  actions,
  children,
  collapsible = true,
  collapseTone = 'default',
  highlighted = false,
  occurredAt,
  pending = false,
  timestampPlacement = 'corner',
  s,
  style,
}: TimestampedBubbleProps) {
  const [hovered, setHovered] = useState(false);
  const [focusedWithin, setFocusedWithin] = useState(false);
  const [expanded, setExpanded] = useChatSearchDisclosure();
  const [overflowing, setOverflowing] = useState(false);
  const [controlsLayout, setControlsLayout] = useState(DEFAULT_CONTROLS_LAYOUT);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const timestampRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const time = fmtLocalTime(occurredAt);
  const label = time ? `${time}${pending ? ' · 发送中' : ''}` : pending ? '发送中' : '';
  const userTone = collapseTone === 'user';
  // 用户气泡折叠区沿用浅灰底；AI 内容无底色，用底部渐隐提示还有下文。
  const collapseBackground = userTone ? s.bgUserBubble : undefined;
  const fade = !userTone && collapsible && overflowing && !expanded
    ? 'linear-gradient(to bottom, black calc(100% - 48px), transparent)'
    : undefined;
  const controlsVisible = hovered || focusedWithin;

  useEffect(() => {
    if (!collapsible) {
      setOverflowing(false);
      return;
    }
    const content = contentRef.current;
    if (!content) return;

    const updateOverflow = () => {
      setOverflowing(content.scrollHeight > COLLAPSED_MAX_HEIGHT + 1);
    };
    updateOverflow();

    const observer = new ResizeObserver(updateOverflow);
    observer.observe(content);
    for (const child of content.children) observer.observe(child);
    return () => observer.disconnect();
  }, [children, collapsible]);

  useLayoutEffect(() => {
    if (!controlsVisible) {
      setControlsLayout(DEFAULT_CONTROLS_LAYOUT);
      return;
    }

    const controls = timestampRef.current;
    const bubble = bubbleRef.current;
    const boundary = bubble?.parentElement;
    if (!controls || !bubble || !boundary) return;

    const updateControlsLayout = () => {
      const bubbleRect = bubble.getBoundingClientRect();
      const controlsRect = controls.getBoundingClientRect();
      const boundaryRect = boundary.getBoundingClientRect();

      const clampRight = timestampPlacement === 'after'
        && bubbleRect.right + space[2] + controlsRect.width > boundaryRect.right;
      const unshiftedLeft = timestampPlacement === 'after' && !clampRight
        ? bubbleRect.right + space[2]
        : bubbleRect.right - controlsRect.width;
      const shiftX = Math.max(0, boundaryRect.left - unshiftedLeft);
      setControlsLayout((current) => (
        current.clampRight === clampRight && current.shiftX === shiftX
          ? current
          : { clampRight, shiftX }
      ));
    };

    updateControlsLayout();
    const observer = new ResizeObserver(updateControlsLayout);
    observer.observe(controls);
    observer.observe(bubble);
    observer.observe(boundary);
    window.addEventListener('resize', updateControlsLayout);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateControlsLayout);
    };
  }, [controlsVisible, timestampPlacement]);

  return (
    <div
      className={actions ? styles.actionBubble : undefined}
      data-tone={collapseTone}
      ref={bubbleRef}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocusedWithin(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedWithin(false);
      }}
      style={{ position: 'relative', minWidth: 0, ...style }}
    >
      <div className={styles.body} data-highlighted={highlighted || undefined}>
        <div
          ref={contentRef}
          style={{
            maxHeight: !collapsible || expanded ? 'none' : COLLAPSED_MAX_HEIGHT,
            overflow: 'hidden',
            background: collapsible && overflowing ? collapseBackground : undefined,
            borderRadius: collapsible && overflowing ? `${radius.lg}px ${radius.lg}px 0 0` : undefined,
            maskImage: fade,
            WebkitMaskImage: fade,
          }}
        >
          {children}
        </div>
        {collapsible && overflowing && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            style={{
              display: 'block',
              width: '100%',
              padding: `${space[1]}px ${space[2]}px`,
              border: 0,
              borderTop: `1px solid ${s.borderSecondary}`,
              borderRadius: `0 0 ${radius.lg}px ${radius.lg}px`,
              color: userTone ? s.textSecondary : s.colorPrimary,
              background: collapseBackground ?? 'transparent',
              cursor: 'pointer',
              font: 'inherit',
              fontSize: typography.fontSize.xs,
              lineHeight: '20px',
              textAlign: 'center',
            }}
          >
            {expanded ? '收起' : '展开全文'}
          </button>
        )}
        {actions && pending && (
          <div className={styles.pending} role="status" style={{ fontSize: typography.fontSize.xs }}>发送中</div>
        )}
      </div>
      {actions ? (
        <div className={styles.actionStrip}>
          {time && (
            <time
              className={`${styles.actionTime} weacon-tabular`}
              dateTime={occurredAt}
              title={time}
              style={{ fontSize: typography.fontSize.xs }}
            >
              {time}
            </time>
          )}
          {actions}
        </div>
      ) : label && (
        <div
          ref={timestampRef}
          aria-hidden={!controlsVisible}
          style={{
            position: 'absolute',
            top: '100%',
            right: !controlsVisible || timestampPlacement === 'corner' || controlsLayout.clampRight ? 0 : undefined,
            left: controlsVisible && timestampPlacement === 'after' && !controlsLayout.clampRight ? `calc(100% + ${space[2]}px)` : undefined,
            zIndex: 10,
            pointerEvents: controlsVisible ? 'auto' : 'none',
            whiteSpace: 'nowrap',
            display: 'flex',
            alignItems: 'center',
            gap: space[1],
            opacity: controlsVisible ? 1 : 0,
            transform: controlsVisible
              ? `translate(${controlsLayout.shiftX}px, -50%)`
              : 'translate(0, calc(-50% - 2px))',
            transition: 'opacity var(--bx-dur-fast) var(--bx-ease-standard), transform var(--bx-dur-fast) var(--bx-ease-standard)',
          }}
        >
          <span style={{
            padding: `1px ${space[1]}px`,
            color: s.textSecondary,
            background: s.bgElevated,
            border: `1px solid ${s.borderSecondary}`,
            borderRadius: radius.sm,
            boxShadow: s.shadowSm,
            fontSize: typography.fontSize.xs,
            lineHeight: '16px',
          }}>{label}</span>
        </div>
      )}
    </div>
  );
}
