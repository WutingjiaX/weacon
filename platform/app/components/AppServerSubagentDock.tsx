'use client';

import { BranchesOutlined, DownOutlined, LoadingOutlined } from '@ant-design/icons';
import { Typography } from 'antd';
import { BusinessTag } from './BusinessTag';
import { ChatMarkdown } from './ChatMarkdown';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { ToolActivityLine } from './ToolActivityLine';

const { Text } = Typography;

export type AppServerSubagentStatus = 'running' | 'completed' | 'failed';

export interface AppServerSubagent {
  key: string;
  name: string;
  status: AppServerSubagentStatus;
  summary?: string;
  detail?: string;
  threadId?: string;
  activities: Array<
    | { key: string; kind: 'message' | 'tool'; title?: string; text: string }
    | { key: string; kind: 'subagent'; subagent: AppServerSubagent }
  >;
}

export function AppServerSubagentDisclosure({
  subagent,
  s,
  open,
  onToggle,
  className,
  chatId,
}: {
  subagent: AppServerSubagent;
  s: ReturnType<typeof getSemantic>;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  className?: string;
  chatId: string;
}) {
  return (
    <details
      className={['weacon-disclosure', className].filter(Boolean).join(' ')}
      open={open}
      onToggle={(event) => onToggle?.(event.currentTarget.open)}
      style={{
        border: `1px solid ${s.borderSecondary}`,
        borderRadius: radius.md,
        overflow: 'hidden',
      }}
    >
      <summary style={{
        height: 36,
        boxSizing: 'border-box',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        gap: space[2],
        padding: `0 ${space[3]}px`,
        listStyle: 'none',
      }}>
        <BranchesOutlined style={{ color: s.colorPrimary, flex: '0 0 auto' }} />
        {subagent.status === 'running' && <LoadingOutlined spin />}
        <Text strong ellipsis={{ tooltip: subagent.name }} style={{ minWidth: 0, flex: 1 }}>
          {subagent.name}
        </Text>
        <BusinessTag type={subagent.status === 'running' ? 'running' : subagent.status === 'completed' ? 'success' : 'warning'}>
          {subagent.status}
        </BusinessTag>
        <DownOutlined style={{ color: s.textTertiary, fontSize: typography.fontSize.xs }} />
      </summary>
      <div style={{
        maxHeight: 'min(52vh, 520px)',
        overflowY: 'auto',
        borderTop: `1px solid ${s.borderSecondary}`,
        padding: space[3],
        display: 'flex',
        flexDirection: 'column',
        gap: space[3],
      }}>
        {subagent.activities.map((activity) => activity.kind === 'subagent' ? (
          <AppServerSubagentDisclosure key={activity.key} subagent={activity.subagent} s={s} chatId={chatId} />
        ) : activity.kind === 'message' ? (
          <ChatMarkdown key={activity.key} content={activity.text} semantic={s} chatId={chatId} />
        ) : (
          <ToolActivityLine key={activity.key} title={activity.title ?? '工具'} detail={activity.text} s={s} />
        ))}
        {subagent.activities.length === 0 && (
          <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
            {subagent.status === 'running' ? '等待 subagent 输出…' : subagent.detail || '执行记录暂未恢复'}
          </Text>
        )}
      </div>
    </details>
  );
}
