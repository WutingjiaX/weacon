'use client';
import { useState } from 'react';
import { App, Button, Space, Typography } from 'antd';
import { withBase } from '../lib/basePath';
import type { AskUserInteraction, AskUserStatus, AskUserAnswers } from './AskUserQuestionCard';

export function DshApprovalCard({ chatId, interaction, status, readOnly, onAnswered }: {
  chatId: string; interaction: AskUserInteraction; status: AskUserStatus; readOnly?: boolean;
  onAnswered?: (id: string, answers: AskUserAnswers) => void;
}) {
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  return <Space orientation="vertical" className="weacon-ask" data-pending={status === 'pending'} style={{ width: '100%' }}>
    <Typography.Text strong style={{ overflowWrap: 'anywhere' }}>请求单次执行授权：{interaction.toolName || '工具调用'}</Typography.Text>
    <Typography.Text style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{interaction.reason || '请确认是否允许本次操作。'}</Typography.Text>
    {status !== 'pending' ? <Typography.Text type="secondary">{status === 'stale' ? '授权请求已失效' : '已处理'}</Typography.Text> : <Space>
      {([{ decision: 'allowed-once', label: '仅允许本次' }, { decision: 'rejected', label: '拒绝' }] as const).map(item => <Button key={item.decision}
        type={item.decision === 'allowed-once' ? 'primary' : 'default'}
        disabled={readOnly || busy} loading={busy} onClick={async () => {
          setBusy(true);
          try {
            const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/interaction`), { method: 'POST',
              headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: interaction.requestId, decision: item.decision }) });
            const result = await response.json();
            if (!response.ok || !result.ok) throw new Error(result.error || '授权请求处理失败');
            onAnswered?.(interaction.requestId, {});
          } catch (error) { void message.error(error instanceof Error ? error.message : '授权请求处理失败'); }
          finally { setBusy(false); }
        }}>{item.label}</Button>)}
    </Space>}
  </Space>;
}
