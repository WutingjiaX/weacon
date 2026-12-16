'use client';

import type { ReactNode } from 'react';
import { BorderOutlined, CodeOutlined, ExclamationCircleOutlined, WarningOutlined } from '@ant-design/icons';
import { Flex } from 'antd';
import { getSemantic, space, typography } from '@/theme/tokens';
import { TimestampedBubble } from './ChatTimestamp';
import { chatNoticeDetail, type ChatTurnNotice } from '../lib/chatTurnNotice';
import styles from './ChatTimelineNotice.module.css';

type NoticeKind = ChatTurnNotice['kind'] | 'warning' | 'diagnostic';

const icons = {
  error: ExclamationCircleOutlined,
  warning: WarningOutlined,
  diagnostic: CodeOutlined,
};

function NoticeDetails({ label, text }: { label: string; text: string }) {
  return (
    <details className={styles.details}>
      <summary>{label}</summary>
      <pre className={styles.detail}>{text}</pre>
    </details>
  );
}

export function ChatTimelineNotice({ kind, text, detail, occurredAt, s, action, modelError }: {
  kind: NoticeKind;
  text: string;
  detail?: string;
  occurredAt?: string;
  s: ReturnType<typeof getSemantic>;
  action?: ReactNode;
  modelError?: { title: string; hint?: string };
}) {
  if (kind === 'interrupted') {
    return (
      <Flex align="center" gap={space[3]} className={styles.interruption} style={{ marginInline: 'auto' }} data-chat-notice={kind}>
        <TimestampedBubble collapsible={false} occurredAt={occurredAt} s={s} timestampPlacement="after">
          <Flex
            align="center"
            gap={space[1]}
            className={styles.interruptionLabel}
            style={{ padding: `2px ${space[2]}px`, fontSize: typography.fontSize.xs, lineHeight: typography.lineHeight.tight }}
          >
            <BorderOutlined aria-hidden className={styles.stopIcon} />
            <span>{text}</span>
          </Flex>
        </TimestampedBubble>
      </Flex>
    );
  }

  const Icon = icons[kind];
  const panel = kind === 'error' || kind === 'warning';
  const summary = panel ? text.split(/\r?\n/, 1)[0] : text;
  const longSummary = panel && summary.length > 120;
  const details = panel ? chatNoticeDetail(longSummary ? '' : summary, longSummary ? text : text.slice(summary.length), detail) : undefined;

  return (
    <TimestampedBubble collapsible={false} occurredAt={occurredAt} s={s} timestampPlacement="after" style={{ width: 'fit-content', maxWidth: 'min(100%, 640px)' }}>
      <Flex align="start" gap={space[2]} className={panel ? styles.panel : styles.row} data-chat-notice={kind} data-model-error={modelError ? true : undefined} style={{ fontSize: typography.fontSize.sm }}>
        <Icon aria-hidden className={styles.icon} style={modelError && { fontSize: typography.fontSize.md }} />
        {kind === 'diagnostic' ? <NoticeDetails label="诊断日志" text={text} /> : (
          <div className={styles.body}>
            {panel && (
              <Flex align="center" wrap gap={space[2]} justify="space-between">
                <span className={styles.title} style={modelError && { fontSize: typography.fontSize.base }}>
                  {modelError?.title ?? (kind === 'error' ? '本轮执行失败' : '运行警告')}
                </span>
                {action}
              </Flex>
            )}
            <div className={styles.text}>{longSummary ? `${summary.slice(0, 120).trimEnd()}…` : summary}</div>
            {modelError?.hint && <div className={styles.hint}>{modelError.hint}</div>}
            {details && <NoticeDetails label="查看详情" text={details} />}
          </div>
        )}
      </Flex>
    </TimestampedBubble>
  );
}
