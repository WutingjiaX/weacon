'use client';

import { useCallback, useEffect, useState } from 'react';
import { ApiOutlined, BarChartOutlined, BugOutlined, MessageOutlined, RocketOutlined, SafetyCertificateOutlined, TeamOutlined, UserOutlined } from '@ant-design/icons';
import { Alert, Card, Skeleton, Space, Tabs, Tag, Typography } from 'antd';
import type { AdminOverview } from '@/module/super-admin/types';
import { useShellHeader } from './(shell)/ShellContext';
import { superAdminApi } from './lib/superAdminApi';
import { SuperAdminTeams } from './super-admin-teams';
import { SuperAdminMainBotNotify } from './super-admin-main-bot-notify';
import { SuperAdminUsers } from './super-admin-users';
import { SuperAdminAgentRelease } from './super-admin-agent-release';
import { SuperAdminAnalytics } from './super-admin-analytics';
import { SuperAdminUserBotPrompt } from './super-admin-user-bot-prompt';
import { SuperAdminWebhookLogs } from './super-admin-webhook-logs';
import { SuperAdminUserBotLogs } from './super-admin-user-bot-logs';

const { Paragraph, Text, Title } = Typography;

export default function SuperAdminView() {
  useShellHeader({ title: '超级管理员' }, []);
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [error, setError] = useState('');

  const reload = useCallback(async () => {
    setError('');
    try {
      setOverview(await superAdminApi.overview());
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    }
  }, []);

  useEffect(() => void reload(), [reload]);

  if (error) return <Alert type="error" showIcon message="管理数据加载失败" description={error} />;
  if (!overview) return <Skeleton active paragraph={{ rows: 8 }} />;

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card>
        <Space align="start" size={14}>
          <SafetyCertificateOutlined style={{ fontSize: 28 }} />
          <div>
            <Space>
              <Title level={4} style={{ margin: 0 }}>平台全局管理</Title>
              <Tag>Super Admin</Tag>
            </Space>
            <Paragraph type="secondary" style={{ margin: '6px 0 0' }}>
              管理所有已注册成员、团队空间及空间成员关系。所有写操作都会在服务端校验超级管理员身份。
            </Paragraph>
          </div>
        </Space>
      </Card>
      <Card>
        <Tabs
          items={[
            {
              key: 'main-bot-notify-permissions',
              label: <Space><SafetyCertificateOutlined /><Text>主 Bot 通知权限</Text></Space>,
              children: <SuperAdminMainBotNotify users={overview.users} />,
            },
            {
              key: 'user-bot-logs',
              label: <Space><BugOutlined /><Text>User Bot 日志</Text></Space>,
              children: <SuperAdminUserBotLogs />,
            },
            {
              key: 'webhook-logs',
              label: <Space><ApiOutlined /><Text>Webhook 日志</Text></Space>,
              children: <SuperAdminWebhookLogs />,
            },
            {
              key: 'user-bot-system-prompt',
              label: <Space><MessageOutlined /><Text>User Bot Prompt</Text></Space>,
              children: <SuperAdminUserBotPrompt />,
            },
            {
              key: 'agent-release',
              label: <Space><RocketOutlined /><Text>Agent 发版</Text></Space>,
              children: <SuperAdminAgentRelease />,
            },
            {
              key: 'analytics',
              label: <Space><BarChartOutlined /><Text>数据指标</Text></Space>,
              children: <SuperAdminAnalytics />,
            },
            {
              key: 'users',
              label: <Space><UserOutlined /><Text>注册成员（{overview.users.length}）</Text></Space>,
              children: <SuperAdminUsers users={overview.users} reload={reload} />,
            },
            {
              key: 'teams',
              label: <Space><TeamOutlined /><Text>团队空间（{overview.teams.length}）</Text></Space>,
              children: <SuperAdminTeams teams={overview.teams} users={overview.users} reload={reload} />,
            },
          ]}
        />
      </Card>
    </Space>
  );
}
