'use client';

import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Tooltip } from 'antd';

export function ChatHistoryPreviewRefresh({ loading, onRefresh }: { loading: boolean; onRefresh: () => void }) {
  return <Tooltip title="刷新历史">
    <Button type="text" size="small" aria-label="刷新历史" icon={<ReloadOutlined />} loading={loading} onClick={onRefresh} />
  </Tooltip>;
}

export function ChatHistoryPreviewError({ error, loading, onRetry }: { error: string; loading: boolean; onRetry: () => void }) {
  return <Alert type="error" showIcon title={error} action={<Button size="small" loading={loading} onClick={onRetry}>重试</Button>} />;
}
