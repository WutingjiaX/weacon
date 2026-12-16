'use client';

import { Image } from 'antd';
import { BranchesOutlined, ThunderboltOutlined, ToolOutlined } from '@ant-design/icons';
import { getSemantic, radius, space } from '@/theme/tokens';
import { TimestampedBubble } from './ChatTimestamp';
import { withBase } from '../lib/basePath';
import { ToolActivityLine } from './ToolActivityLine';

export type ClaudeActivityCategory = 'skill' | 'subagent' | 'tool';
export type ClaudeActivityStatus = 'running' | 'success' | 'error';

export interface ClaudeActivity {
  key: string;
  kind: 'activity';
  actionId?: string;
  toolUseId?: string;
  category: ClaudeActivityCategory;
  title: string;
  summary?: string;
  detail?: string;
  result?: string;
  resourcePath?: string;
  status: ClaudeActivityStatus;
  occurredAt?: string;
}

export function ClaudeActivityCard({
  activity,
  chatId,
  s,
}: {
  activity: ClaudeActivity;
  chatId: string;
  s: ReturnType<typeof getSemantic>;
}) {
  const imageUrl = activity.resourcePath
    ? withBase(`/api/resources/preview?${new URLSearchParams({ chatId, path: activity.resourcePath, format: 'image' })}`)
    : undefined;
  const icon = activity.category === 'skill'
    ? <ThunderboltOutlined />
    : activity.category === 'subagent'
      ? <BranchesOutlined />
      : <ToolOutlined />;

  return (
    <TimestampedBubble
      occurredAt={activity.occurredAt}
      timestampPlacement="after"
      s={s}
      style={{ width: 'fit-content', maxWidth: '100%' }}
    >
      <ToolActivityLine title={activity.title} summary={activity.summary} detail={activity.detail} result={activity.result} status={activity.status} icon={icon} s={s}>
        {imageUrl && activity.status === 'success' && (
          <div style={{ marginTop: activity.detail || activity.result ? space[2] : 0 }}>
            <Image
              src={imageUrl}
              alt={activity.summary || '工具查看的图片'}
              style={{
                display: 'block',
                maxWidth: 480,
                maxHeight: 360,
                objectFit: 'contain',
                borderRadius: radius.sm,
                background: s.bgHover,
              }}
            />
          </div>
        )}
      </ToolActivityLine>
    </TimestampedBubble>
  );
}
