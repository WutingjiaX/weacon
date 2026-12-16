'use client';

import { useState } from 'react';
import {
  CheckOutlined,
  SwapOutlined,
  PlusOutlined,
  TeamOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { App, Button, Divider, Dropdown, Form, Input, Modal, Tooltip, Typography } from 'antd';
import type { DropdownProps, MenuProps } from 'antd';
import type { TeamSummary } from '@/module/teams/types';
import { teamApi } from '../lib/teamApi';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import type { TeamScope } from '../(shell)/TeamSpaceContext';

const { Text } = Typography;

export function TeamSpaceSwitcher({
  teams,
  scope,
  collapsed,
  placement = 'bottomLeft',
  ready,
  onChange,
  onCreated,
}: {
  teams: TeamSummary[];
  scope: TeamScope;
  collapsed: boolean;
  placement?: DropdownProps['placement'];
  ready: boolean;
  onChange: (scope: TeamScope) => void;
  onCreated: (team: TeamSummary) => void;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const { message } = App.useApp();
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form] = Form.useForm<{ name: string; description?: string }>();
  const activeTeams = teams.filter((team) => !team.archived_at);
  const selectedTeam = scope.kind === 'team' ? activeTeams.find((team) => team.id === scope.teamId) : null;

  const items: MenuProps['items'] = [
    {
      key: 'personal',
      icon: scope.kind === 'personal' ? <CheckOutlined /> : <UserOutlined />,
      label: '个人空间',
      onClick: () => onChange({ kind: 'personal' }),
    },
    { type: 'divider' },
    ...(activeTeams.length
      ? activeTeams.map((team) => ({
          key: `team:${team.id}`,
          icon: scope.kind === 'team' && scope.teamId === team.id ? <CheckOutlined /> : <TeamOutlined />,
          label: team.name,
          onClick: () => onChange({ kind: 'team' as const, teamId: team.id }),
        }))
      : [{ key: 'empty', disabled: true, label: '还没有团队' }]),
    { type: 'divider' },
    { key: 'create', icon: <PlusOutlined />, label: '新建团队', onClick: () => setCreateOpen(true) },
  ];

  const submit = async () => {
    try {
      const values = await form.validateFields();
      setCreating(true);
      const team = await teamApi.create(values);
      onCreated(team);
      setCreateOpen(false);
      form.resetFields();
      message.success('团队已创建');
    } catch (error) {
      if (error instanceof Error) message.error(error.message);
    } finally {
      setCreating(false);
    }
  };

  const isTeam = ready && scope.kind === 'team';
  const label = !ready ? '正在恢复…' : isTeam ? selectedTeam?.name ?? '团队名称暂不可用' : '个人空间';
  const triggerLabel = ready ? `切换空间，当前：${label}` : '正在恢复空间';
  const spaceIcon = isTeam ? <TeamOutlined /> : <UserOutlined />;
  // 下拉菜单以按钮尺寸计算位置，按下时保持锚点尺寸稳定。
  const trigger = collapsed ? (
    <Button type="text" icon={spaceIcon} aria-label={triggerLabel} aria-busy={!ready} aria-haspopup="menu"
      style={{ width: 40, scale: 'none' }} />
  ) : (
    <Button
      type="text"
      aria-label={triggerLabel}
      aria-busy={!ready}
      aria-haspopup="menu"
      style={{
        width: '100%',
        height: 44,
        scale: 'none',
        padding: `0 ${space[2]}px`,
        justifyContent: 'flex-start',
        gap: space[2],
        background: s.bgContainer,
        border: `1px solid ${s.borderSecondary}`,
        borderRadius: radius.sm,
      }}
    >
      <span
        aria-hidden
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 24,
          height: 24,
          flexShrink: 0,
          borderRadius: radius.xs + 2,
          background: isTeam ? s.colorAccentSoft : s.bgActive,
          color: isTeam ? s.colorAccent : s.textSecondary,
          fontSize: typography.fontSize.sm,
        }}
      >
        {spaceIcon}
      </span>
      <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, flex: 1, gap: 1, lineHeight: 1.25 }}>
        <Text type="secondary" style={{ fontSize: typography.fontSize.xs, lineHeight: 1.2 }}>
          {isTeam ? '团队空间' : '当前空间'}
        </Text>
        <Text ellipsis strong style={{ maxWidth: '100%', fontSize: typography.fontSize.sm, lineHeight: 1.3 }}>
          {label}
        </Text>
      </span>
      <SwapOutlined rotate={90} style={{ fontSize: 11, color: s.textTertiary }} />
    </Button>
  );

  return (
    <>
      <Dropdown menu={{ items }} trigger={['click']} placement={placement} disabled={!ready} transitionName="">
        {collapsed && ready ? <Tooltip title={`当前空间：${label}`} placement="right">{trigger}</Tooltip> : trigger}
      </Dropdown>
      <Modal
        title="新建团队"
        open={createOpen}
        confirmLoading={creating}
        okText="创建"
        cancelText="取消"
        onOk={() => void submit()}
        onCancel={() => !creating && setCreateOpen(false)}
        destroyOnHidden
      >
        <Divider style={{ marginTop: 8 }} />
        <Form form={form} layout="vertical" requiredMark={false}>
          <Form.Item
            name="name"
            label="团队名称"
            rules={[{ required: true, message: '请输入团队名称' }, { max: 128, message: '不能超过 128 字符' }]}
          >
            <Input autoFocus placeholder="例如：研发效能" />
          </Form.Item>
          <Form.Item name="description" label="描述" rules={[{ max: 512, message: '不能超过 512 字符' }]}>
            <Input.TextArea rows={3} placeholder="一句话说明这个团队空间" />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
