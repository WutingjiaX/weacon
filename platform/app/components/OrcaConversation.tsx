'use client';

import { useEffect, useState } from 'react';
import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Flex, Skeleton, Tooltip, Typography } from 'antd';
import { orcaStatusLabels, type OrcaTurn } from '@/module/orca/types';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import { BusinessTag } from './BusinessTag';
import { ChatMarkdown } from './ChatMarkdown';

const { Text } = Typography;

export function OrcaConversation({ teamId, requirementId, chatId, title, revision }: {
  teamId: number; requirementId: number; chatId: string; title: string; revision: string;
}) {
  const colors = getSemantic(useTheme().mode);
  const [turns, setTurns] = useState<OrcaTurn[]>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const refresh = () => setAttempt(n => n + 1);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError(false);
    const url = withBase(`/api/teams/${teamId}/requirements/${requirementId}/orca/${encodeURIComponent(chatId)}`);
    void fetch(url, { cache: 'no-store', signal }).then(async response => {
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!data.ok || !Array.isArray(data.turns)) throw new Error();
      if (!signal.aborted) setTurns(data.turns);
    }).catch(() => {
      if (!signal.aborted) { setTurns(undefined); setError(true); }
    });
    return () => controller.abort();
  }, [teamId, requirementId, chatId, revision, attempt]);

  return <Flex vertical style={{ height: '100%', minHeight: 0 }}>
    <Flex align="center" gap={space[2]} style={{ padding: space[3], borderBottom: `1px solid ${colors.borderSecondary}` }}>
      <Text strong ellipsis={{ tooltip: title }} style={{ flex: 1 }}>{title}</Text>
      <Text type="secondary">只读</Text>
      <Tooltip title="刷新"><Button type="text" aria-label="刷新 Orca 对话" icon={<ReloadOutlined />} onClick={refresh} /></Tooltip>
    </Flex>
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: space[4], overflowWrap: 'anywhere' }}>
      {error ? <Alert type="error" title="无法读取 Orca 对话" action={<Button onClick={refresh}>重试</Button>} />
        : !turns ? <Skeleton active /> : turns.map(turn => (
          <Flex key={turn.id} vertical gap={space[3]} style={{ marginBottom: space[6] }}>
            <Flex vertical gap={space[1]} style={{ alignSelf: 'flex-end', maxWidth: '94%', background: colors.bgUserBubble,
              borderRadius: radius.lg, padding: space[3] }}>
              <Text type="secondary">{turn.actor} · {new Date(turn.createdAt).toLocaleString('zh-CN')}</Text>
              <Text style={{ whiteSpace: 'pre-wrap' }}>{turn.instruction}</Text>
            </Flex>
            <Flex gap={space[2]} align="center" wrap>
              <Text strong>Orca Bot</Text>
              <BusinessTag type={turn.status === 'replied' ? 'success' : turn.status === 'failed' ? 'error'
                : turn.status === 'unknown' || turn.status === 'no_reply' ? 'warning' : 'neutral'}>
                {orcaStatusLabels[turn.status]}
              </BusinessTag>
            </Flex>
            {turn.reply && <ChatMarkdown content={turn.reply} semantic={colors} />}
            {turn.code === 'reply_truncated' && <Text type="secondary">回复过长，完整内容请在 Orca 查看。</Text>}
            {(turn.status === 'unknown' || turn.status === 'no_reply') && <Text type="secondary">任务可能仍在执行，请先在 Orca 核对，避免重复提交。</Text>}
          </Flex>
        ))}
    </div>
  </Flex>;
}
