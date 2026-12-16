'use client';

import { LoadingOutlined } from '@ant-design/icons';
import type { ChatRunState } from '../tasks-chat-run-state';
import { BusinessTag } from './BusinessTag';

export function ChatRunStateIndicator({ state, label = '运行中' }: { state?: ChatRunState; label?: string }) {
  if (state === 'stale') return <BusinessTag type="warning" compact>状态失联</BusinessTag>;
  if (state !== 'running') return null;
  return <LoadingOutlined spin title={label} aria-label={label} style={{ color: 'var(--bx-color-running)', flexShrink: 0 }} />;
}
