'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeftOutlined, CodeOutlined, MessageOutlined, RobotOutlined, UserOutlined } from '@ant-design/icons';
import { App, Avatar, Button, Empty, Skeleton, Space, Typography } from 'antd';
import type { RequirementSummary, RequirementTaskSummary } from '@/module/teams/types';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import ClaudeChatPanel from '../tasks-claude-chat-panel';
import AppServerChatPanel from '../tasks-app-server-chat-panel';
import { teamApi } from '../lib/teamApi';

const { Paragraph, Text, Title } = Typography;

function developerLabel(task: RequirementTaskSummary): string {
  return task.owner_name || task.owner_username || task.owner_email || task.owner_sso_id;
}

export function RequirementContent({
  teamId,
  requirement,
  onBack,
}: {
  teamId: number;
  requirement: RequirementSummary;
  onBack?: () => void;
}) {
  const { message } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [tasks, setTasks] = useState<RequirementTaskSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await teamApi.listRequirementTasks(teamId, requirement.id);
      setTasks(rows);
      setSelectedChatId((current) => current && rows.some((task) => task.chats.some((chat) => chat.chat_id === current)) ? current : null);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [message, requirement.id, teamId]);

  useEffect(() => void load(), [load]);

  const selected = useMemo(() => {
    for (const task of tasks) {
      const chat = task.chats.find((item) => item.chat_id === selectedChatId);
      if (chat) return { task, chat };
    }
    return null;
  }, [selectedChatId, tasks]);

  if (selected) {
    const common = {
      chatId: selected.chat.chat_id,
      sessionId: selected.chat.session_id,
      taskId: selected.task.task_id,
      devboxName: developerLabel(selected.task),
      taskName: selected.task.name,
      repos: selected.task.repos.map((repo) => repo.name),
      readOnly: true,
      taskPickerAction: (
        <Button type="text" icon={<ArrowLeftOutlined />} onClick={() => setSelectedChatId(null)}>
          返回需求
        </Button>
      ),
    };
    return selected.chat.provider !== 'claude-code'
      ? <AppServerChatPanel key={selected.chat.chat_id} {...common} providerName={selected.chat.provider === 'antigravity' ? 'Antigravity' : selected.chat.provider === 'dsh' ? 'DeepSeek Harness' : selected.chat.provider === 'traex' ? 'TraeX' : selected.chat.provider === 'pi' ? 'Pi' : 'Codex'} />
      : <ClaudeChatPanel key={selected.chat.chat_id} {...common} />;
  }

  return (
    <div style={{ height: '100%', overflowY: 'auto', padding: space[5], background: s.bgContainer }}>
      <div style={{ maxWidth: 1040, margin: '0 auto' }}>
        <Space align="start" size={space[2]} style={{ marginBottom: space[2] }}>
          {onBack ? <Button type="text" icon={<ArrowLeftOutlined />} onClick={onBack} aria-label="返回需求列表" /> : null}
          <div>
            <Title level={4} style={{ margin: 0 }}>{requirement.name}</Title>
            {requirement.description ? (
              <Paragraph type="secondary" style={{ margin: `${space[2]}px 0 0`, whiteSpace: 'pre-wrap' }}>
                {requirement.description}
              </Paragraph>
            ) : null}
          </div>
        </Space>
        <Text type="secondary" style={{ display: 'block', marginBottom: space[4], fontSize: typography.fontSize.xs }}>
          这里展示关联任务的对话历史；空间成员均为只读旁观者
        </Text>

        {loading ? <Skeleton active paragraph={{ rows: 6 }} /> : tasks.length === 0 ? (
          <Empty description={<Text type="secondary">还没有任务关联到这个需求</Text>} style={{ paddingBlock: space[8] }} />
        ) : (
          <Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
            {tasks.map((task) => (
              <section key={task.task_id} style={{ border: `1px solid ${s.borderSecondary}`, borderRadius: radius.md, overflow: 'hidden' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: space[2], padding: space[3], background: s.bgBase }}>
                  <Avatar size={28} src={task.owner_avatar || undefined} icon={<UserOutlined />} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Text strong ellipsis style={{ display: 'block' }}>{task.name}</Text>
                    <Text type="secondary" ellipsis style={{ display: 'block', fontSize: typography.fontSize.xs }}>
                      开发者：{developerLabel(task)}
                    </Text>
                  </div>
                  <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>{task.chats.length} 条对话</Text>
                </div>
                {task.chats.length === 0 ? (
                  <div style={{ padding: space[3] }}><Text type="secondary">暂无对话</Text></div>
                ) : task.chats.map((chat) => (
                  <button
                    key={chat.chat_id}
                    type="button"
                    onClick={() => setSelectedChatId(chat.chat_id)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: space[2], width: '100%', padding: `${space[2]}px ${space[3]}px`,
                      border: 0, borderTop: `1px solid ${s.borderSecondary}`, background: s.bgContainer,
                      color: s.textPrimary, cursor: 'pointer', textAlign: 'left',
                    }}
                  >
                    {chat.provider !== 'claude-code' ? <CodeOutlined /> : <RobotOutlined />}
                    <MessageOutlined style={{ color: s.textTertiary }} />
                    <Text ellipsis style={{ flex: 1 }}>{chat.title || '未命名对话'}</Text>
                    <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                      {chat.provider === 'codex' ? 'Codex' : chat.provider === 'traex' ? 'TraeX' : chat.provider === 'pi' ? 'Pi' : 'Claude'}
                    </Text>
                  </button>
                ))}
              </section>
            ))}
          </Space>
        )}
      </div>
    </div>
  );
}
