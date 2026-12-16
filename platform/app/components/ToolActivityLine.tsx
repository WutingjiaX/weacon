'use client';

import { CaretUpOutlined, CheckCircleOutlined, ExclamationCircleOutlined, LoadingOutlined, ToolOutlined } from '@ant-design/icons';
import { Typography } from 'antd';
import type { ReactNode } from 'react';
import { useChatSearchDisclosure } from './ChatSearchContext';
import { getSemantic, radius, space, typography } from '@/theme/tokens';

const { Paragraph, Text } = Typography;

export function ToolActivityLine({
  title,
  summary,
  detail,
  result,
  status = 'success',
  icon,
  s,
  children,
}: {
  title: string;
  summary?: string;
  detail?: string;
  result?: string;
  status?: 'running' | 'success' | 'error';
  icon?: ReactNode;
  s: ReturnType<typeof getSemantic>;
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = useChatSearchDisclosure('tool');
  const hasDetails = Boolean(detail || result || children);
  const statusIcon = status === 'running'
    ? <LoadingOutlined spin />
    : status === 'error'
      ? <ExclamationCircleOutlined />
      : <CheckCircleOutlined />;
  const line = (
    <>
      <span style={{ color: s.textTertiary, display: 'inline-flex', flex: '0 0 auto' }}>
        {icon ?? <ToolOutlined />}
      </span>
      <span style={{ color: status === 'error' ? s.colorError : status === 'running' ? s.colorRunning : s.textTertiary, display: 'inline-flex', flex: '0 0 auto' }}>
        {statusIcon}
      </span>
      <Text
        data-chat-search-text
        ellipsis={expanded ? false : { tooltip: title }}
        style={{ minWidth: 0, maxWidth: '100%', fontSize: typography.fontSize.xs, flex: '0 1 auto', whiteSpace: expanded ? 'pre-wrap' : undefined, wordBreak: expanded ? 'break-word' : undefined }}
      >
        {title}
      </Text>
      {hasDetails && (
        <CaretUpOutlined
          aria-hidden
          style={{
            color: s.textTertiary,
            flex: '0 0 auto',
            fontSize: 10,
            transform: expanded ? 'rotate(180deg)' : 'rotate(90deg)',
            transition: 'transform var(--bx-dur-base) var(--bx-ease-standard)',
          }}
        />
      )}
      {summary && (
        <Text data-chat-search-text type="secondary" ellipsis style={{ minWidth: 0, fontSize: typography.fontSize.xs }}>
          {summary}
        </Text>
      )}
    </>
  );

  if (!hasDetails) {
    return <div style={{ minHeight: 24, display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 }}>{line}</div>;
  }

  return (
    <details className="tool-activity-line" open={expanded} onToggle={(event) => { if (event.currentTarget.open !== expanded) setExpanded(event.currentTarget.open); }} style={{ minWidth: 0 }}>
      <summary style={{ minHeight: 24, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0, listStyle: 'none' }}>
        {line}
      </summary>
      <div style={{ margin: `${space[1]}px 0 ${space[1]}px ${space[4]}px`, paddingLeft: space[2], borderLeft: `1px solid ${s.borderSecondary}` }}>
        {detail && (
          <Paragraph data-chat-search-text copyable style={{ margin: 0, padding: space[2], background: s.bgHover, borderRadius: radius.sm, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.xs }}>
            {detail}
          </Paragraph>
        )}
        {result && (
          <Paragraph data-chat-search-text copyable style={{ margin: `${detail ? space[2] : 0}px 0 0`, padding: space[2], color: status === 'error' ? s.colorError : s.textSecondary, background: s.bgHover, borderRadius: radius.sm, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.xs }}>
            {result}
          </Paragraph>
        )}
        {children}
      </div>
    </details>
  );
}
