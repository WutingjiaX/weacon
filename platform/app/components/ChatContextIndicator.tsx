'use client';

import { Button, Tooltip, Typography } from 'antd';
import { CompressOutlined } from '@ant-design/icons';
import { useMemo } from 'react';
import { space, typography } from '@/theme/tokens';

const { Text } = Typography;

interface ChatContextIndicatorProps {
  events: Array<{ payload?: Record<string, unknown> }>;
  onCompact?: () => void;
  compacting?: boolean;
  busy?: boolean;
}

interface ContextUsage {
  used?: number;
  window: number;
  percent?: number;
  estimated: boolean;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function appServerUsage(event: Record<string, unknown>): ContextUsage | undefined {
  if (event.method !== 'thread/tokenUsage/updated') return undefined;
  const params = record(event.params);
  const usage = record(params?.tokenUsage);
  const last = record(usage?.last);
  const used = finite(last?.totalTokens);
  const window = finite(usage?.modelContextWindow);
  if (!window) return undefined;
  return { used, window, percent: used == null ? undefined : used / window * 100, estimated: false };
}

function claudeUsage(event: Record<string, unknown>): ContextUsage | undefined {
  if (event.type !== 'weacon_context') return undefined;
  const context = record(event.context_window);
  const percent = finite(context?.used_percentage);
  const window = finite(context?.context_window_size);
  if (percent == null || !window) return undefined;
  const used = finite(context?.total_input_tokens) ?? window * percent / 100;
  return { used, window, percent, estimated: false };
}

function latestUsage(events: ChatContextIndicatorProps['events']): ContextUsage | undefined {
  let latest: ContextUsage | undefined;
  for (const row of events) {
    const payload = row.payload ?? {};
    const rawEvents = Array.isArray(payload.events) ? payload.events : payload.event ? [payload.event] : [];
    for (const value of rawEvents) {
      const event = record(value);
      if (!event) continue;
      if (event.type === 'weacon_context') {
        latest = claudeUsage(event) ?? latest;
      } else {
        latest = appServerUsage(event) ?? latest;
      }
    }
  }
  return latest;
}

function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(Math.round(value));
}

export function ChatContextIndicator({ events, onCompact, compacting, busy }: ChatContextIndicatorProps) {
  const usage = useMemo(() => latestUsage(events), [events]);
  if (!usage) return null;
  const percent = usage.percent == null ? undefined : Math.max(0, Math.min(100, usage.percent));
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: space[1],
        padding: `0 ${space[4]}px ${space[4]}px`,
      }}
    >
      <Text
        type="secondary"
        style={{ fontSize: typography.fontSize.xs, lineHeight: 1 }}
      >
        {compacting
          ? '正在压缩上下文…'
          : percent == null || usage.used == null
            ? `上下文占用待更新 · ? / ${compactTokens(usage.window)}`
            : `上下文 ${usage.estimated ? '约 ' : ''}${Math.round(percent)}% · ${compactTokens(usage.used)} / ${compactTokens(usage.window)}`}
      </Text>
      {onCompact ? (
        <Tooltip title="手动压缩上下文">
          <Button
            type="text"
            size="small"
            icon={<CompressOutlined />}
            loading={compacting}
            disabled={busy}
            onClick={onCompact}
            style={{ opacity: compacting ? 1 : 0.5, height: 18, width: 18, minWidth: 18, padding: 0, fontSize: typography.fontSize.xs }}
          />
        </Tooltip>
      ) : null}
    </div>
  );
}
